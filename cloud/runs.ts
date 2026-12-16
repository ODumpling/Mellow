import {
  failedStates,
  runStatus,
  type CloudAttempt,
  type CloudRun,
  type CloudRunItem,
  type CloudRunSource,
  type CloudRunSummary,
  type RunPreview,
  type RunScope,
  type RunState,
} from '../src/cloud.ts'
import { redactTest } from '../server/redact.ts'
import { expandCases } from '../src/cases.ts'
import {
  describeStepTarget,
  parseDefinition,
  variablesIn,
  type Definition,
  type Step,
} from '../src/definition.ts'
import type { BodyExcerpts } from '../src/model.ts'
import type { Queryable } from './db.ts'
import { effectiveHosts, loadRevision, resolveDestination } from './environments.ts'
import { HttpError, notFound } from './errors.ts'
import { environmentKey, type EnqueueItem, type Queue, type RunTarget } from './queue.ts'
import { annotateReruns, currentRunner, diffInputs, sourceInputs } from './reruns.ts'

// Runs as the API sees them. A run groups items (one per test execution, in order); each item has
// attempts (dispatch retries). A run's status derives from its items' latest attempts (runStatus).
//
//   runs ─< run_items ─< attempts ─ jobs (while queued or running)
//     └ source_run_id    └ source_item_id: the item of an earlier run this one re-runs
//                        └ source_attempt_id: its attempt re-run (reruns and failures, #24)
//
// Everything here is filtered by project.

/** A scope request, already validated (see routes/runs.ts). */
export type ScopeInput = {
  testId?: string
  caseIds?: string[]
  version?: number
  suiteId?: string
  failures?: { runId: string; itemIds?: string[] }
  rerun?: { runId: string; itemIds?: string[]; version?: 'original' | 'latest'; today?: boolean }
  environment?: { id: string; revision?: number }
  target?: RunTarget
  concurrency?: number
  /** Null approves none; absent keeps an earlier run's approval (failures and reruns). */
  bodyExcerpts?: BodyExcerpts | null
}

type ResolvedItem = EnqueueItem & { name: string; latest: number; pinned: boolean }

/** What a scope request runs: its items at their versions, and where. */
export type ResolvedScope = {
  scope: RunScope
  items: ResolvedItem[]
  sourceRun: string | null
  target: RunTarget
  environmentId: string | null
  environmentRevision: number | null
  /** The environment revision's worker pool; null (hosted workers) for an ad-hoc target. */
  workerPool: string | null
  /** Response body excerpts approved for the run: as requested, else the earlier run's. */
  bodyExcerpts: BodyExcerpts | null
}

type Latest = { test: string; name: string; latest: number }
async function latestVersions(db: Queryable, project: string, tests: string[]) {
  const rows = await db.query<Latest>(
    `SELECT t.id AS test, t.name, max(v.number)::int AS latest FROM tests t
 JOIN versions v ON v.project_id = t.project_id AND v.test_id = t.id
 WHERE t.project_id = $1 AND t.id = ANY($2::text[]) AND t.deleted_at IS NULL
 GROUP BY t.id, t.name`,
    [project, tests],
  )
  return new Map(rows.map((r) => [r.test, r]))
}

/** Tests deleted since an earlier run (latestVersions leaves them out) never run again. */
function refuseDeleted(items: { testId: string; name: string }[], latest: Map<string, Latest>) {
  const gone = items.find((i) => !latest.has(i.testId))
  if (gone) throw new HttpError(400, '“' + gone.name + '” was deleted and cannot run again')
}

/**
 * Resolve a scope request to the items it runs, at start time: a test at its given or latest
 * version; each suite member at its pinned or latest version; the selected failed items of an
 * earlier run at the versions they ran; a rerun's tests at their original (or latest) versions.
 * The destination is the given environment revision (default: current) or target; selected
 * failures and reruns default to the earlier run's destination.
 */
export async function resolveScope(
  db: Queryable,
  project: string,
  body: ScopeInput,
): Promise<ResolvedScope> {
  let scope: RunScope
  let items: ResolvedItem[]
  let sourceRun: string | null = null
  let inherited: BodyExcerpts | null = null
  let destination: Pick<ScopeInput, 'environment' | 'target'> = body
  if (body.testId) {
    const latest = (await latestVersions(db, project, [body.testId])).get(body.testId)
    if (!latest) throw notFound('Published test ' + body.testId)
    const version = body.version ?? latest.latest
    if (version > latest.latest)
      throw new HttpError(400, 'Version ' + version + ' of ' + latest.name + ' is not published')
    scope = { kind: 'test' }
    items = [{ ...latest, version, pinned: body.version !== undefined }]
  } else if (body.suiteId) {
    const [suite] = await db.query<{ name: string }>(
      'SELECT name FROM suites WHERE project_id = $1 AND id = $2',
      [project, body.suiteId],
    )
    if (!suite) throw notFound('Suite')
    const members = await db.query<{ test: string; version: number | null }>(
      `SELECT test_id AS test, version FROM suite_tests WHERE project_id = $1 AND suite_id = $2
 ORDER BY position`,
      [project, body.suiteId],
    )
    if (!members.length) throw new HttpError(400, 'The suite “' + suite.name + '” has no tests')
    const latest = await latestVersions(
      db,
      project,
      members.map((m) => m.test),
    )
    items = members.map((m) => {
      const l = latest.get(m.test)
      if (!l) throw new HttpError(400, 'Suite test ' + m.test + ' has no published version')
      if (m.version && m.version > l.latest)
        throw new HttpError(400, 'Suite pins v' + m.version + ' of ' + l.name + ', not published')
      return { ...l, version: m.version ?? l.latest, pinned: !!m.version }
    })
    scope = { kind: 'suite', suiteId: body.suiteId, name: suite.name }
  } else if (body.failures) {
    const source = await loadRun(db, project, body.failures.runId)
    if (!source) throw notFound('Run')
    const wanted = body.failures.itemIds && new Set(body.failures.itemIds)
    const failed = source.items.filter(
      (i) => failedStates.includes(i.status) && (!wanted || wanted.has(i.id)),
    )
    if (wanted && failed.length !== wanted.size)
      throw new HttpError(
        400,
        'Choose failed, infrastructure-error or interrupted tests of the run',
      )
    if (!failed.length) throw new HttpError(400, 'That run has no failed tests to run again')
    const latest = await latestVersions(
      db,
      project,
      failed.map((i) => i.testId),
    )
    refuseDeleted(failed, latest)
    items = failed.map((i) => ({
      test: i.testId,
      version: i.version,
      caseInfo: i.caseInfo,
      sourceItem: i.id,
      sourceAttempt: i.attempts.at(-1)?.id ?? null,
      runner: i.attempts.at(-1)?.runnerVersion ?? null,
      name: i.name,
      latest: latest.get(i.testId)!.latest,
      pinned: true,
    }))
    scope = { kind: 'failures', runId: source.id }
    sourceRun = source.id
    inherited = source.bodyExcerpts
    if (!body.environment && !body.target) destination = await sameDestination(db, project, source)
  } else if (body.rerun) {
    // Pinned to the original inputs: each attempt's version, its runner (requested; workers run
    // their own and a difference is reported) and the run's environment revision.
    const source = await loadRun(db, project, body.rerun.runId)
    if (!source) throw notFound('Run')
    const wanted = body.rerun.itemIds && new Set(body.rerun.itemIds)
    const chosen = source.items.filter((i) => !wanted || wanted.has(i.id))
    if (wanted && chosen.length !== wanted.size)
      throw new HttpError(400, 'Choose tests of that run')
    if (chosen.some((i) => i.status === 'queued' || i.status === 'running'))
      throw new HttpError(409, 'Wait for those tests to finish before running them again')
    const latest = await latestVersions(
      db,
      project,
      chosen.map((i) => i.testId),
    )
    refuseDeleted(chosen, latest)
    const useLatest = body.rerun.version === 'latest'
    items = chosen.map((i) => {
      const l = latest.get(i.testId)!.latest
      return {
        test: i.testId,
        version: useLatest ? l : i.version,
        caseInfo: i.caseInfo,
        sourceItem: i.id,
        sourceAttempt: i.attempts.at(-1)?.id ?? null,
        runner: i.attempts.at(-1)?.runnerVersion ?? null,
        name: i.name,
        latest: l,
        pinned: !useLatest,
      }
    })
    const other = !!(body.environment || body.target)
    scope = {
      kind: 'rerun',
      runId: source.id,
      version: useLatest ? 'latest' : 'original',
      environment: other ? 'other' : 'original',
    }
    sourceRun = source.id
    inherited = source.bodyExcerpts
    if (!other) destination = await sameDestination(db, project, source)
  } else throw new HttpError(400, 'Choose a test, a suite or failed tests of a run')

  let secretNames: string[] = []
  let target = destination.target
  let environmentRevision: number | null = null
  let workerPool: string | null = null
  if (destination.environment) {
    // Pin the revision now so later edits never change this run. Secret references stay
    // references; the worker resolves them when the attempt executes.
    const snapshot = await loadRevision(
      db,
      project,
      destination.environment.id,
      destination.environment.revision,
    )
    environmentRevision = snapshot.revision
    workerPool = snapshot.workerPool
    secretNames = Object.keys(snapshot.secretRefs)
    target = {
      baseUrl: snapshot.baseUrl,
      ...(snapshot.timeZone && { timeZone: snapshot.timeZone }),
      variables: snapshot.variables,
      allowedHosts: snapshot.allowedHosts,
    }
  }
  if (!target) throw new HttpError(400, 'Choose an environment or a target')
  // The worker restricts hosts to exactly this list, the one the preview shows: always the base
  // URL's host plus the allowed hosts, as for environments.
  target = { ...target, allowedHosts: effectiveHosts(target.baseUrl, target.allowedHosts ?? []) }
  return {
    scope,
    items: await expandItems(db, project, items, body, target, secretNames),
    sourceRun,
    target,
    environmentId: destination.environment?.id ?? null,
    environmentRevision,
    workerPool,
    bodyExcerpts: body.bodyExcerpts === undefined ? inherited : body.bodyExcerpts,
  }
}

/** Compile each version once per run. Original retries reuse frozen unresolved steps,
 * so edits, time passing and even changes to the compiler cannot change them. */
async function expandItems(
  db: Queryable,
  project: string,
  items: ResolvedItem[],
  body: ScopeInput,
  target: RunTarget,
  secretNames: string[],
) {
  const at = Date.now()
  const timeZone = target.timeZone ?? 'UTC'
  const original =
    body.failures || (body.rerun && body.rerun.version !== 'latest' && !body.rerun.today)
  const available = new Set([...Object.keys(target.variables ?? {}), ...secretNames])
  const missing = new Set<string>()
  let result: ResolvedItem[]

  if (original) {
    const sources = items.flatMap((i) => (i.caseInfo && i.sourceItem ? [i.sourceItem] : []))
    const rows = sources.length
      ? await db.query<{ id: string; compiled: Definition }>(
          'SELECT id::text, compiled FROM run_items WHERE project_id=$1 AND id=ANY($2::uuid[])',
          [project, sources],
        )
      : []
    const frozen = new Map(rows.map((r) => [r.id, r.compiled]))
    result = items.map((item) => {
      if (!item.caseInfo) return item
      const compiled = frozen.get(item.sourceItem!)
      if (!compiled) throw new HttpError(400, 'Original case snapshot is unavailable')
      return { ...item, compiled }
    })
  } else {
    const versions = await db.query<{ test: string; version: number; definition: Definition }>(
      `SELECT test_id AS test, number AS version, definition FROM versions
       WHERE project_id=$1 AND (test_id, number) IN (SELECT * FROM unnest($2::text[], $3::int[]))`,
      [project, items.map((i) => i.test), items.map((i) => i.version)],
    )
    const key = (v: { test: string; version: number }) => v.test + ':' + v.version
    const definitions = new Map(versions.map((v) => [key(v), parseDefinition(v.definition)]))
    const selections = new Map<string, Set<string>>()
    for (const item of items) {
      const prior = item.caseInfo
      if (!prior) continue
      const table = definitions.get(key(item))?.cases
      if (!table?.dataset.rows.some((row) => row.id === prior.id))
        throw new HttpError(
          400,
          'Case ' + prior.label + ' no longer exists in ' + item.name + ' v' + item.version,
        )
      if (table.included && !table.included.includes(prior.id))
        throw new HttpError(
          400,
          'Case ' + prior.label + ' is no longer included in ' + item.name + ' v' + item.version,
        )
      const ids = selections.get(key(item)) ?? new Set<string>()
      ids.add(prior.id)
      selections.set(key(item), ids)
    }
    const expanded = new Map<string, ReturnType<typeof expandCases<Definition>>>()
    result = items.flatMap((item): ResolvedItem[] => {
      const id = key(item)
      const definition = definitions.get(id)
      if (!definition) throw notFound('Published version')
      const prior = item.caseInfo
      if (!definition.cases && !body.caseIds) return [item]
      let rows = expanded.get(id)
      if (!rows) {
        try {
          rows = expandCases(definition, {
            ids: prior ? [...selections.get(id)!] : body.caseIds,
            at: prior && !body.rerun?.today ? prior.at : at,
            timeZone: prior && !body.rerun?.today ? prior.timeZone : timeZone,
          })
        } catch (error) {
          throw new HttpError(400, item.name + ': ' + (error as Error).message)
        }
        expanded.set(id, rows)
      }
      // Preserve source order and attempt links when the latest version reorders rows.
      const chosen = prior ? rows.filter((row) => row.caseInfo?.id === prior.id) : rows
      return chosen.map(({ test, caseInfo }) => ({ ...item, compiled: test, caseInfo }))
    })
  }
  for (const { compiled } of result) {
    if (!compiled) continue
    const names = variablesIn(...compiled.steps.filter((s) => !s.disabled).map((s) => s.value))
    for (const name of names) if (!available.has(name)) missing.add(name)
  }
  if (missing.size)
    throw new HttpError(400, 'Missing environment references: ' + [...missing].join(', '))
  return result
}

/** The earlier run's destination: its environment revision, or its stored target. */
async function sameDestination(
  db: Queryable,
  project: string,
  source: CloudRun,
): Promise<Pick<ScopeInput, 'environment' | 'target'>> {
  if (source.environmentId)
    return { environment: { id: source.environmentId, revision: source.environmentRevision! } }
  return { target: await storedTarget(db, project, source.id) }
}

async function storedTarget(db: Queryable, project: string, run: string) {
  const [row] = await db.query<{ target: RunTarget }>(
    'SELECT target FROM runs WHERE project_id = $1 AND id = $2',
    [project, run],
  )
  return row.target
}

/** The browser this project's workers last reported, from `mellow/x chromium/y`. */
async function lastBrowser(db: Queryable, project: string): Promise<RunPreview['browser']> {
  const [row] = await db.query<{ runner: string }>(
    `SELECT runner_version AS runner FROM attempts WHERE project_id = $1
 AND runner_version IS NOT NULL ORDER BY claimed_at DESC NULLS LAST LIMIT 1`,
    [project],
  )
  const runner = row?.runner ?? null
  return {
    name: 'chromium',
    version: runner?.match(/chromium\/(\S+)/)?.[1] ?? null,
    runner: runner?.match(/mellow\/\S+/)?.[0] ?? null,
  }
}

/** What starting `body` would run, where, with which browser and where it would queue. */
export async function previewRun(
  db: Queryable,
  queue: Queue,
  project: string,
  body: ScopeInput,
): Promise<RunPreview> {
  const r = await resolveScope(db, project, body)
  const environment = r.environmentId
    ? await resolveDestination(db, project, r.environmentId, r.environmentRevision!)
    : null
  const changes = await previewChanges(db, project, r, environment)
  const q = await queue.position(
    project,
    environmentKey({ environmentId: r.environmentId, target: r.target }),
  )
  return {
    scope: r.scope,
    items: r.items.map((i) => ({
      testId: i.test,
      ...(i.caseInfo && { caseInfo: i.caseInfo }),
      name: i.name,
      version: i.version,
      latest: i.latest,
      pinned: i.pinned,
      ...(i.sourceAttempt
        ? { requestedRunner: i.runner ?? null, changes: changes.get(i.sourceAttempt) ?? [] }
        : {}),
    })),
    browser: await lastBrowser(db, project),
    environment,
    workerPool: r.workerPool,
    target: {
      baseUrl: r.target.baseUrl,
      ...(r.target.timeZone && { timeZone: r.target.timeZone }),
      allowedHosts: effectiveHosts(r.target.baseUrl, r.target.allowedHosts ?? []),
      variables: Object.keys(r.target.variables ?? {}).sort(),
    },
    bodyExcerpts: r.bodyExcerpts,
    queue: {
      ahead: q.ahead,
      running: q.running,
      concurrency: body.concurrency ?? q.concurrency,
      position: q.ahead + 1,
    },
  }
}

/** For each re-run source attempt: inputs the new run would change. Secrets are compared once the
 * rerun executes, so only references are compared here. */
async function previewChanges(
  db: Queryable,
  project: string,
  r: ResolvedScope,
  environment: Awaited<ReturnType<typeof resolveDestination>> | null,
) {
  const ids = r.items.flatMap((i) => (i.sourceAttempt ? [i.sourceAttempt] : []))
  const out = new Map<string, ReturnType<typeof diffInputs>>()
  if (!ids.length) return out
  const sources = await sourceInputs(db, project, ids)
  const runner = await currentRunner(db, project)
  for (const i of r.items) {
    const from = i.sourceAttempt && sources.get(i.sourceAttempt)
    if (!from) continue
    const changes = diffInputs(from, {
      caseInfo: i.caseInfo,
      version: i.version,
      runner,
      environment: environment
        ? { id: environment.environment, name: environment.name, revision: environment.revision }
        : null,
      pool: r.workerPool,
      baseUrl: r.target.baseUrl,
      allowedHosts: effectiveHosts(r.target.baseUrl, r.target.allowedHosts ?? []),
      variables: r.target.variables ?? {},
      secretRefs: Object.fromEntries(environment?.secrets.map((s) => [s.name, s.ref]) ?? []),
      fingerprints: null,
      bodyExcerpts: r.bodyExcerpts,
    })
    // Workers run their own runner, never the requested one: a different runner comes first.
    const runnerFirst = (c: (typeof changes)[number]) => (c.input === 'runner' ? 0 : 1)
    out.set(
      i.sourceAttempt!,
      changes.sort((a, b) => runnerFirst(a) - runnerFirst(b)),
    )
  }
  return out
}

const ms = (col: string) => `round(extract(epoch FROM ${col}) * 1000)::float8`

type RunRow = {
  id: string
  scope: RunScope
  sourceRunId: string | null
  environmentId: string | null
  environmentRevision: number | null
  environmentName: string | null
  workerPool: string | null
  target: RunTarget
  diagnostic: boolean
  bodyExcerpts: BodyExcerpts | null
  created: number
  source: CloudRunSource | null
}
const runColumns = `r.id::text, r.scope, r.source_run_id::text AS "sourceRunId",
 r.environment_id AS "environmentId", r.environment_revision AS "environmentRevision",
 er.name AS "environmentName", r.worker_pool AS "workerPool", r.target, r.diagnostic,
 r.body_excerpts AS "bodyExcerpts", ${ms('r.created_at')} AS created,
 CASE WHEN rs.run_id IS NULL THEN NULL ELSE json_build_object('integrationId', rs.integration_id::text,
 'provider', rs.provider, 'repo', rs.repo, 'branch', rs.branch, 'commitSha', rs.commit_sha,
 'prNumber', rs.pr_number, 'actor', rs.actor, 'commitMessage', rs.commit_message,
 'commitUrl', rs.commit_url) END AS source`
// run_sources: the webhook push or pull request that queued the run (cloud/integrations.ts).
const runFrom = `runs r LEFT JOIN environment_revisions er
 ON er.project_id = r.project_id AND er.environment_id::text = r.environment_id
 AND er.number = r.environment_revision
 LEFT JOIN run_sources rs ON rs.project_id = r.project_id AND rs.run_id = r.id`

type ItemRow = Omit<CloudRunItem, 'status' | 'attempts' | 'steps' | 'queueAhead' | 'changes'> & {
  definition: { steps?: Step[] }
}

/** Run, items with their attempts and live progress, and its status. Undefined when not found. */
export async function loadRun(
  db: Queryable,
  project: string,
  id: string,
): Promise<CloudRun | undefined> {
  const [run] = await db.query<RunRow>(
    `SELECT ${runColumns} FROM ${runFrom} WHERE r.project_id = $1 AND r.id = $2`,
    [project, id],
  )
  if (!run) return undefined
  const items = await db.query<ItemRow>(
    `SELECT i.id::text, i.position, i.test_id AS "testId", coalesce(t.name, i.test_id) AS name,
 i.version, i.source_item_id::text AS "sourceItemId",
 i.source_attempt_id::text AS "sourceAttemptId", i.requested_runner AS "requestedRunner", i.case_info AS "caseInfo", coalesce(i.compiled,v.definition) AS definition
 FROM run_items i LEFT JOIN tests t ON t.project_id = i.project_id AND t.id = i.test_id
 LEFT JOIN versions v ON v.project_id = i.project_id AND v.test_id = i.test_id
 AND v.number = i.version
 WHERE i.project_id = $1 AND i.run_id = $2 ORDER BY i.position`,
    [project, id],
  )
  const attempts = await db.query<CloudAttempt>(
    `SELECT id::text, item_id::text AS "itemId", number, dispatch, state,
 test_version AS "testVersion", runner_version AS "runnerVersion", worker_id AS worker, error,
 result, progress, ${ms('created_at')} AS created, ${ms('step_started_at')} AS "stepStarted",
 ${ms('finished_at')} AS finished, ${ms('cancel_requested_at')} AS "cancelRequested"
 FROM attempts WHERE project_id = $1 AND run_id = $2 ORDER BY number`,
    [project, id],
  )
  // Queue position of each queued attempt: queued jobs of its project and environment ahead.
  const ahead = await db.query<{ attempt: string; ahead: number }>(
    `SELECT j.attempt_id::text AS attempt, (SELECT count(*) FROM jobs o WHERE o.state = 'queued'
 AND o.project_id = j.project_id AND o.environment_key = j.environment_key
 AND o.seq < j.seq)::int AS ahead
 FROM jobs j JOIN attempts a ON a.id = j.attempt_id
 WHERE a.project_id = $1 AND a.run_id = $2 AND j.state = 'queued'`,
    [project, id],
  )
  const aheadOf = new Map(ahead.map((a) => [a.attempt, a.ahead]))
  const shaped: CloudRunItem[] = items.map(({ definition, caseInfo, ...i }) => {
    const steps = definition?.steps ?? []
    const own = attempts.filter((a) => a.itemId === i.id)
    const last = own.at(-1)
    const status: RunState = last?.state ?? 'queued'
    return {
      ...i,
      ...(caseInfo && { caseInfo }),
      status,
      ...(last && aheadOf.has(last.id) ? { queueAhead: aheadOf.get(last.id) } : {}),
      steps: (caseInfo ? redactTest({ steps }, []).steps : steps).map((s) => ({
        id: s.id,
        action: s.action,
        target: describeStepTarget(s),
      })),
      attempts: own,
    }
  })
  const { target, ...rest } = run
  const statuses = shaped.map((i) => i.status)
  return {
    ...rest,
    // Variable values never leave the service; their names show what the run resolves.
    target: {
      baseUrl: target.baseUrl,
      ...(target.timeZone && { timeZone: target.timeZone }),
      ...(target.allowedHosts ? { allowedHosts: target.allowedHosts } : {}),
      variables: Object.keys(target.variables ?? {}),
    },
    status: runStatus(statuses),
    counts: count(statuses),
    total: shaped.length,
    items: await annotateReruns(db, project, shaped),
    attempts: shaped.flatMap((i) => i.attempts.map((a) => ({ ...a, testId: i.testId }))),
  }
}

function count(states: RunState[]) {
  const out: Partial<Record<RunState, number>> = {}
  for (const s of states) out[s] = (out[s] ?? 0) + 1
  return out
}

/** The project's most recent runs, newest first, with item statuses. */
export async function listRuns(db: Queryable, project: string, limit = 25) {
  const runs = await db.query<RunRow>(
    `SELECT ${runColumns} FROM ${runFrom} WHERE r.project_id = $1
 ORDER BY r.created_at DESC, r.id LIMIT $2`,
    [project, limit],
  )
  if (!runs.length) return []
  const items = await db.query<{ runId: string; name: string; status: RunState | null }>(
    `SELECT i.run_id::text AS "runId", coalesce(t.name, i.test_id) || coalesce(' / ' || (i.case_info->>'label'),'') AS name,
 (SELECT state FROM attempts a WHERE a.item_id = i.id ORDER BY number DESC LIMIT 1) AS status
 FROM run_items i LEFT JOIN tests t ON t.project_id = i.project_id AND t.id = i.test_id
 WHERE i.project_id = $1 AND i.run_id = ANY($2::uuid[]) ORDER BY i.position`,
    [project, runs.map((r) => r.id)],
  )
  return runs.map(({ target, ...r }): CloudRunSummary => {
    const own = items.filter((i) => i.runId === r.id)
    const statuses = own.map((i) => i.status ?? 'queued')
    return {
      ...r,
      baseUrl: target.baseUrl,
      status: runStatus(statuses),
      counts: count(statuses),
      total: own.length,
      tests: own.map((i) => i.name),
    }
  })
}
