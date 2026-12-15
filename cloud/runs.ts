import {
  failedStates,
  runStatus,
  type CloudAttempt,
  type CloudRun,
  type CloudRunItem,
  type CloudRunSummary,
  type RunPreview,
  type RunScope,
  type RunState,
} from '../src/cloud.ts'
import { describeTarget, type Step } from '../src/definition.ts'
import type { Queryable } from './db.ts'
import { effectiveHosts, loadRevision, resolveDestination } from './environments.ts'
import { HttpError, notFound } from './errors.ts'
import { environmentKey, type EnqueueItem, type Queue, type RunTarget } from './queue.ts'

// Runs as the API sees them. A run groups items (one per test execution, in order); each item has
// attempts (dispatch retries). A run's status derives from its items' latest attempts (runStatus).
//
//   runs ─< run_items ─< attempts ─ jobs (while queued or running)
//     └ source_run_id    └ source_item_id: the item of an earlier run this one re-runs
//
// Everything here is filtered by project.

/** A scope request, already validated (see routes/runs.ts). */
export type ScopeInput = {
  testId?: string
  version?: number
  suiteId?: string
  failures?: { runId: string; itemIds?: string[] }
  environment?: { id: string; revision?: number }
  target?: RunTarget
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
}

type Latest = { test: string; name: string; latest: number }
async function latestVersions(db: Queryable, project: string, tests: string[]) {
  const rows = await db.query<Latest>(
    `SELECT t.id AS test, t.name, max(v.number)::int AS latest FROM tests t
 JOIN versions v ON v.project_id = t.project_id AND v.test_id = t.id
 WHERE t.project_id = $1 AND t.id = ANY($2::text[]) GROUP BY t.id, t.name`,
    [project, tests],
  )
  return new Map(rows.map((r) => [r.test, r]))
}

/**
 * Resolve a scope request to the items it runs, at start time: a test at its given or latest
 * version; each suite member at its pinned or latest version; the selected failed items of an
 * earlier run at the versions they ran. The destination is the given environment revision
 * (default: current) or target; selected failures default to the earlier run's destination.
 */
export async function resolveScope(
  db: Queryable,
  project: string,
  body: ScopeInput,
): Promise<ResolvedScope> {
  let scope: RunScope
  let items: ResolvedItem[]
  let sourceRun: string | null = null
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
    items = failed.map((i) => ({
      test: i.testId,
      version: i.version,
      sourceItem: i.id,
      name: i.name,
      latest: latest.get(i.testId)?.latest ?? i.version,
      pinned: true,
    }))
    scope = { kind: 'failures', runId: source.id }
    sourceRun = source.id
    if (!body.environment && !body.target) {
      // Same destination as the earlier run: its environment revision, or its stored target.
      if (source.environmentId)
        destination = {
          environment: { id: source.environmentId, revision: source.environmentRevision! },
        }
      else destination = { target: await storedTarget(db, project, source.id) }
    }
  } else throw new HttpError(400, 'Choose a test, a suite or failed tests of a run')

  let target = destination.target
  let environmentRevision: number | null = null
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
    target = {
      baseUrl: snapshot.baseUrl,
      variables: snapshot.variables,
      allowedHosts: snapshot.allowedHosts,
    }
  }
  if (!target) throw new HttpError(400, 'Choose an environment or a target')
  return {
    scope,
    items,
    sourceRun,
    target,
    environmentId: destination.environment?.id ?? null,
    environmentRevision,
  }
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
  const q = await queue.position(
    project,
    environmentKey({ environmentId: r.environmentId, target: r.target }),
  )
  return {
    scope: r.scope,
    items: r.items.map((i) => ({
      testId: i.test,
      name: i.name,
      version: i.version,
      latest: i.latest,
      pinned: i.pinned,
    })),
    browser: await lastBrowser(db, project),
    environment,
    target: {
      baseUrl: r.target.baseUrl,
      allowedHosts: effectiveHosts(r.target.baseUrl, r.target.allowedHosts ?? []),
      variables: Object.keys(r.target.variables ?? {}).sort(),
    },
    queue: {
      ahead: q.ahead,
      running: q.running,
      concurrency: q.concurrency,
      position: q.ahead + 1,
    },
  }
}

const ms = (col: string) => `round(extract(epoch FROM ${col}) * 1000)::float8`

type RunRow = {
  id: string
  scope: RunScope
  sourceRunId: string | null
  environmentId: string | null
  environmentRevision: number | null
  environmentName: string | null
  target: RunTarget
  diagnostic: boolean
  created: number
}
const runColumns = `r.id::text, r.scope, r.source_run_id::text AS "sourceRunId",
 r.environment_id AS "environmentId", r.environment_revision AS "environmentRevision",
 er.name AS "environmentName", r.target, r.diagnostic, ${ms('r.created_at')} AS created`
const runFrom = `runs r LEFT JOIN environment_revisions er
 ON er.project_id = r.project_id AND er.environment_id::text = r.environment_id
 AND er.number = r.environment_revision`

type ItemRow = Omit<CloudRunItem, 'status' | 'attempts' | 'steps' | 'queueAhead'> & {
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
 i.version, i.source_item_id::text AS "sourceItemId", v.definition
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
  const shaped: CloudRunItem[] = items.map(({ definition, ...i }) => {
    const own = attempts.filter((a) => a.itemId === i.id)
    const last = own.at(-1)
    const status: RunState = last?.state ?? 'queued'
    return {
      ...i,
      status,
      ...(last && aheadOf.has(last.id) ? { queueAhead: aheadOf.get(last.id) } : {}),
      steps: (definition?.steps ?? []).map((s) => ({
        id: s.id,
        action: s.action,
        target: describeTarget(s.target),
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
      ...(target.allowedHosts ? { allowedHosts: target.allowedHosts } : {}),
      variables: Object.keys(target.variables ?? {}),
    },
    status: runStatus(statuses),
    counts: count(statuses),
    total: shaped.length,
    items: shaped,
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
    `SELECT i.run_id::text AS "runId", coalesce(t.name, i.test_id) AS name,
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
