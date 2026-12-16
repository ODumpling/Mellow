import {
  poolLabel,
  type AttemptChoice,
  type AttemptComparison,
  type AttemptInputs,
  type CloudRunItem,
  type InputChange,
  type StepOutcome,
} from '../src/cloud.ts'
import { redactTest } from '../server/redact.ts'
import { HttpError } from './errors.ts'
import { excerptLine, type BodyExcerpts } from '../src/model.ts'
import { describeTarget, type Step } from '../src/definition.ts'
import type { Queryable } from './db.ts'
import { effectiveHosts } from './environments.ts'
import type { RunTarget } from './queue.ts'

// Reruns and comparison. A rerun item names the attempt it re-runs (`run_items.source_attempt_id`)
// and the runner that attempt used (`requested_runner`). What changed between two attempts comes
// from what each ran with: test version, runner, environment revision, worker pool, base URL,
// allowed hosts, variables, secret references and the secret fingerprints the worker recorded.
// Values stay in this module: changes name variables and secrets, never their values or
// fingerprints.

/** What an attempt ran with, values included. Never returned as is. */
export type Inputs = {
  caseInfo?: CloudRunItem['caseInfo']
  version: number
  runner: string | null
  environment: AttemptInputs['environment']
  /** The worker pool it was queued for; null for hosted workers. */
  pool: string | null
  baseUrl: string
  allowedHosts: string[]
  variables: Record<string, string>
  secretRefs: Record<string, string>
  /** Recorded by the worker once it resolved the secrets; null before. */
  fingerprints: Record<string, string> | null
  /** Response body excerpts approved for its run; null or absent: none. */
  bodyExcerpts?: BodyExcerpts | null
}

type Row = Omit<
  AttemptInputs,
  'environment' | 'baseUrl' | 'allowedHosts' | 'variables' | 'secrets' | 'duration'
> & {
  environmentId: string | null
  environmentRevision: number | null
  environmentName: string | null
  target: RunTarget
  secretRefs: Record<string, string> | null
  fingerprints: Record<string, string> | null
  bodyExcerpts: BodyExcerpts | null
  result: { duration?: number; steps?: ({ step?: string } & StepOutcome)[] } | null
  definition: { steps?: Step[] } | null
}

const ms = (col: string) => `round(extract(epoch FROM ${col}) * 1000)::float8`

/** Attempts of the project by ID, with what they ran with. Others are left out. */
async function loadAttempts(db: Queryable, project: string, ids: string[]) {
  if (!ids.length) return new Map<string, Row>()
  const rows = await db.query<Row>(
    `SELECT a.id::text AS "attemptId", a.run_id::text AS "runId", a.item_id::text AS "itemId",
 i.test_id AS "testId", coalesce(t.name, i.test_id) AS name, a.number, a.state,
 a.test_version AS version, a.runner_version AS runner, i.requested_runner AS "requestedRunner",
 i.source_attempt_id::text AS "sourceAttemptId", r.environment_id AS "environmentId",
 r.environment_revision AS "environmentRevision", er.name AS "environmentName",
 a.worker_pool AS pool,
 er.secret_refs AS "secretRefs", r.target, a.secret_fingerprints AS fingerprints, a.result,
 r.body_excerpts AS "bodyExcerpts",
 i.case_info AS "caseInfo", a.error, ${ms('a.created_at')} AS created, ${ms('a.finished_at')} AS finished, coalesce(i.compiled,v.definition) AS definition
 FROM attempts a JOIN run_items i ON i.id = a.item_id JOIN runs r ON r.id = a.run_id
 LEFT JOIN tests t ON t.project_id = i.project_id AND t.id = i.test_id
 LEFT JOIN versions v ON v.project_id = i.project_id AND v.test_id = i.test_id
 AND v.number = a.test_version
 LEFT JOIN environment_revisions er ON er.project_id = r.project_id
 AND er.environment_id::text = r.environment_id AND er.number = r.environment_revision
 WHERE a.project_id = $1 AND a.id::text = ANY($2::text[])`,
    [project, ids],
  )
  return new Map(rows.map((r) => [r.attemptId, r]))
}

const inputsOf = (r: Row): Inputs => ({
  caseInfo: r.caseInfo,
  version: r.version,
  runner: r.runner,
  environment: r.environmentId
    ? { id: r.environmentId, name: r.environmentName, revision: r.environmentRevision! }
    : null,
  pool: r.pool,
  baseUrl: r.target.baseUrl,
  allowedHosts: effectiveHosts(r.target.baseUrl, r.target.allowedHosts ?? []),
  variables: r.target.variables ?? {},
  secretRefs: r.secretRefs ?? {},
  fingerprints: r.fingerprints,
  bodyExcerpts: r.bodyExcerpts,
})

const where = (e: Inputs['environment']) =>
  e ? (e.name ?? 'Environment') + ' revision ' + e.revision : 'Ad-hoc target'

function keyed(
  input: 'variable' | 'secretRef' | 'caseInput',
  from: Record<string, string>,
  to: Record<string, string>,
): InputChange[] {
  const names = [...new Set([...Object.keys(from), ...Object.keys(to)])].sort()
  return names.flatMap((name): InputChange[] =>
    !Object.hasOwn(to, name)
      ? [{ input, name, change: 'removed' }]
      : !Object.hasOwn(from, name)
        ? [{ input, name, change: 'added' }]
        : from[name] !== to[name]
          ? [{ input, name, change: 'changed' }]
          : [],
  )
}

/**
 * Inputs that differ from `from` to `to`. Runners and secret values are compared only when both
 * are known (an attempt that has not executed has neither).
 */
export function diffInputs(from: Inputs, to: Inputs): InputChange[] {
  const out: InputChange[] = []
  if (from.version !== to.version)
    out.push({ input: 'version', from: 'v' + from.version, to: 'v' + to.version })
  if (from.runner && to.runner && from.runner !== to.runner)
    out.push({ input: 'runner', from: from.runner, to: to.runner })
  if (from.environment?.id !== to.environment?.id)
    out.push({ input: 'environment', from: where(from.environment), to: where(to.environment) })
  else if (
    from.environment &&
    to.environment &&
    from.environment.revision !== to.environment.revision
  )
    out.push({
      input: 'revision',
      from: 'revision ' + from.environment.revision,
      to: 'revision ' + to.environment.revision,
    })
  if (from.pool !== to.pool)
    out.push({ input: 'pool', from: poolLabel(from.pool), to: poolLabel(to.pool) })
  if (from.baseUrl !== to.baseUrl)
    out.push({ input: 'baseUrl', from: from.baseUrl, to: to.baseUrl })
  const hosts = (h: string[]) => [...h].sort().join(', ')
  if (hosts(from.allowedHosts) !== hosts(to.allowedHosts))
    out.push({ input: 'allowedHosts', from: hosts(from.allowedHosts), to: hosts(to.allowedHosts) })
  const excerpts = (b?: BodyExcerpts | null) => (b ? excerptLine(b) : 'None')
  if (excerpts(from.bodyExcerpts) !== excerpts(to.bodyExcerpts))
    out.push({
      input: 'bodyExcerpts',
      from: excerpts(from.bodyExcerpts),
      to: excerpts(to.bodyExcerpts),
    })
  out.push(...keyed('caseInput', from.caseInfo?.inputs ?? {}, to.caseInfo?.inputs ?? {}))
  out.push(...keyed('variable', from.variables, to.variables))
  out.push(...keyed('secretRef', from.secretRefs, to.secretRefs))
  // Same reference, different value: the HMAC fingerprints differ. A changed reference is listed
  // above already.
  if (from.fingerprints && to.fingerprints)
    for (const name of Object.keys(to.fingerprints).sort())
      if (
        from.secretRefs[name] === to.secretRefs[name] &&
        name in from.fingerprints &&
        from.fingerprints[name] !== to.fingerprints[name]
      )
        out.push({ input: 'secret', name, change: 'changed' })
  return out
}

/** The runner this project's workers last reported, e.g. `mellow/0.1.0 chromium/140.0`. */
export async function currentRunner(db: Queryable, project: string) {
  const [row] = await db.query<{ runner: string }>(
    `SELECT runner_version AS runner FROM attempts WHERE project_id = $1
 AND runner_version IS NOT NULL ORDER BY claimed_at DESC NULLS LAST LIMIT 1`,
    [project],
  )
  return row?.runner ?? null
}

/** The inputs of source attempts, for previewing what a rerun would change. */
export async function sourceInputs(db: Queryable, project: string, ids: string[]) {
  const rows = await loadAttempts(db, project, ids)
  return new Map([...rows].map(([id, r]) => [id, inputsOf(r)]))
}

/**
 * Add to each rerun item what changed from the attempt it re-runs to its latest attempt. Called
 * for every run load (API and event streams).
 */
export async function annotateReruns(db: Queryable, project: string, items: CloudRunItem[]) {
  const reruns = items.filter((i) => i.sourceAttemptId && i.attempts.length)
  if (!reruns.length) return items
  const rows = await loadAttempts(db, project, [
    ...reruns.map((i) => i.sourceAttemptId!),
    ...reruns.map((i) => i.attempts.at(-1)!.id),
  ])
  for (const i of reruns) {
    const from = rows.get(i.sourceAttemptId!)
    const to = rows.get(i.attempts.at(-1)!.id)
    if (from && to) i.changes = diffInputs(inputsOf(from), inputsOf(to))
  }
  return items
}

/** The attempt as the API shows it: names of variables and secrets, never values. */
function view(r: Row): AttemptInputs {
  const i = inputsOf(r)
  return {
    ...(r.caseInfo && { caseInfo: r.caseInfo }),
    attemptId: r.attemptId,
    runId: r.runId,
    itemId: r.itemId,
    testId: r.testId,
    name: r.name,
    number: r.number,
    state: r.state,
    version: r.version,
    runner: r.runner,
    requestedRunner: r.requestedRunner,
    sourceAttemptId: r.sourceAttemptId,
    environment: i.environment,
    pool: i.pool,
    baseUrl: i.baseUrl,
    allowedHosts: i.allowedHosts,
    variables: Object.keys(i.variables).sort(),
    secrets: Object.keys(i.secretRefs).sort(),
    error: r.error,
    duration: r.result?.duration ?? null,
    created: r.created,
    finished: r.finished,
  }
}

/** Step IDs of both versions: a's order, with steps only b has after their predecessor in b. */
function alignSteps(a: Step[], b: Step[]) {
  const order = a.map((s) => s.id)
  b.forEach((s, n) => {
    if (order.includes(s.id)) return
    const prev = n ? order.indexOf(b[n - 1].id) : -1
    order.splice(prev + 1, 0, s.id)
  })
  const byId = new Map([...b, ...a].map((s) => [s.id, s]))
  return order.map((id) => byId.get(id)!)
}

function outcomes(r: Row) {
  const out = new Map<string, StepOutcome>()
  for (const { step, ...o } of r.result?.steps ?? [])
    if (step)
      out.set(step, {
        status: o.status,
        duration: o.duration,
        ...(o.error ? { error: o.error } : {}),
        ...(o.expected !== undefined ? { expected: o.expected, actual: o.actual } : {}),
      })
  return out
}

/** Two attempts of the project side by side. Undefined when either is not the project's. */
export async function compareAttempts(
  db: Queryable,
  project: string,
  a: string,
  b: string,
): Promise<AttemptComparison | undefined> {
  const rows = await loadAttempts(db, project, [a, b])
  const ra = rows.get(a)
  const rb = rows.get(b)
  if (!ra || !rb) return undefined
  if (
    (ra.caseInfo || rb.caseInfo) &&
    (ra.testId !== rb.testId || ra.caseInfo?.id !== rb.caseInfo?.id)
  )
    throw new HttpError(400, 'Choose attempts of the same test case')
  for (const row of [ra, rb]) {
    if (row.caseInfo && row.definition?.steps)
      row.definition = redactTest({ steps: row.definition.steps }, [])
  }
  const oa = outcomes(ra)
  const ob = outcomes(rb)
  // A step both versions have shows a's definition; b's too when b's version edited it.
  const inB = new Map((rb.definition?.steps ?? []).map((s) => [s.id, s]))
  const inA = new Set((ra.definition?.steps ?? []).map((s) => s.id))
  return {
    a: view(ra),
    b: view(rb),
    changes: diffInputs(inputsOf(ra), inputsOf(rb)),
    steps: alignSteps(ra.definition?.steps ?? [], rb.definition?.steps ?? []).map((s) => {
      const target = describeTarget(s.target)
      const other = inA.has(s.id) ? inB.get(s.id) : undefined
      const b = other && { action: other.action, target: describeTarget(other.target) }
      // A step missing from one version, so a null outcome there means absent, not "did not run".
      const onlyIn = !inA.has(s.id) ? 'b' : !inB.has(s.id) ? 'a' : undefined
      return {
        id: s.id,
        action: s.action,
        target,
        ...(b && (b.action !== s.action || b.target !== target) ? { inB: b } : {}),
        ...(onlyIn ? { onlyIn } : {}),
        a: oa.get(s.id) ?? null,
        b: ob.get(s.id) ?? null,
      }
    }),
  }
}

/** Recent attempts of a test, newest first, to choose two for comparison. */
export async function attemptsOf(
  db: Queryable,
  project: string,
  test: string,
  limit = 50,
  caseId?: string,
) {
  const rows = await db.query<AttemptChoice>(
    `SELECT a.id::text AS "attemptId", a.run_id::text AS "runId", a.number, a.state,
 i.case_info AS "caseInfo", a.test_version AS version,
 CASE WHEN r.environment_id IS NULL THEN NULL
 ELSE coalesce(er.name, 'Environment') || ' revision ' || r.environment_revision END AS environment,
 ${ms('a.created_at')} AS created
 FROM attempts a JOIN run_items i ON i.id = a.item_id JOIN runs r ON r.id = a.run_id
 LEFT JOIN environment_revisions er ON er.project_id = r.project_id
 AND er.environment_id::text = r.environment_id AND er.number = r.environment_revision
 WHERE a.project_id = $1 AND i.test_id = $2 AND ($4::text IS NULL OR i.case_info->>'id'=$4) ORDER BY a.created_at DESC, a.number DESC LIMIT $3`,
    [project, test, limit, caseId ?? null],
  )
  return rows.map(({ caseInfo, ...row }) => ({ ...row, ...(caseInfo && { caseInfo }) }))
}
