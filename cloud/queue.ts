import type { CaseInfo } from '../src/caseTypes.ts'
import type { Definition } from '../src/definition.ts'
import { address, type BodyExcerpts } from '../src/model.ts'
import { transition, type AttemptState } from './attempts.ts'
import type { Db, Queryable } from './db.ts'

// Durable job queue in PostgreSQL, no external broker. Enqueueing a run creates its items (one per
// test execution) and, for each, a first attempt and a job. Workers claim jobs with SELECT … FOR UPDATE SKIP LOCKED, holding a lease that their
// heartbeat extends. A job whose lease expires is reaped: its attempt becomes `interrupted` and,
// when no step had started, a new attempt is queued (a dispatch retry, bounded by maxDispatches).
// A job queued for a worker pool (the environment revision's, #39) is claimed only by that pool's
// workers; hosted workers claim only jobs without a pool.

/** Where a run executes. `variables` resolve `{{name}}` references; `allowedHosts` (exact host
 * names or `*.example.com`) restricts every browser request when given. */
export type RunTarget = {
  baseUrl: string
  timeZone?: string
  variables?: Record<string, string>
  allowedHosts?: string[]
  /** Set by the worker when it resolves secrets; never stored with the run. */
  secretFingerprints?: Record<string, string>
}

/** A claimed job: everything a worker needs to execute one attempt. */
export type Job = {
  caseInfo?: CaseInfo
  id: string
  attemptId: string
  runId: string
  /** The run item: one test execution within the run. */
  itemId: string
  projectId: string
  testId: string
  /** The pinned published test version. */
  version: number
  environmentId: string | null
  environmentRevision: number | null
  environmentKey: string
  /** The worker pool it was queued for; null for hosted workers. */
  workerPool: string | null
  /** The run target snapshot stored when the run was enqueued. */
  target: RunTarget
  /** Attempt number within the item, and its dispatch try (1 unless retried before execution). */
  attempt: number
  dispatch: number
  /** Upload detailed evidence even when the attempt passes. */
  diagnostic: boolean
  /** Response body excerpts approved for the run; null (or absent, from older servers): none. */
  bodyExcerpts?: BodyExcerpts | null
}

/** One test execution of a run: a pinned published version. */
export type EnqueueItem = {
  caseInfo?: CaseInfo
  compiled?: Definition
  test: string
  version: number
  /** The item of an earlier run this one re-runs. */
  sourceItem?: string | null
  /** The attempt of that item it re-runs, and the runner version that attempt ran with. */
  sourceAttempt?: string | null
  runner?: string | null
}

export type EnqueueInput = {
  project: string
  /** A single test. Shorthand for `items: [{ test, version }]`. */
  test?: string
  version?: number
  /** The run's items, queued in this order. */
  items?: EnqueueItem[]
  /** What the run covers. Default `{ kind: 'test' }`. */
  scope?: unknown
  /** The run this one re-runs items of. */
  sourceRun?: string | null
  target: RunTarget
  environmentId?: string | null
  environmentRevision?: number | null
  /** The worker pool whose workers run its jobs (the environment revision's). Null: hosted. */
  workerPool?: string | null
  /** Concurrency limit for the run's environment. Defaults to the queue's limit. */
  concurrency?: number
  /** Upload detailed evidence even when attempts pass. */
  diagnostic?: boolean
  /** Response body excerpts approved for the run. */
  bodyExcerpts?: BodyExcerpts | null
}

export type QueueOptions = {
  /** How long a claim lasts without a heartbeat. Default 30 s. */
  leaseMs?: number
  /** Running attempts allowed at once per project environment. Default 2. */
  concurrency?: number
  /** Dispatch tries per run before a never-started attempt is no longer retried. Default 3. */
  maxDispatches?: number
}

export type Queue = ReturnType<typeof createQueue>

/** A customer worker pool: its workers claim only jobs of this project queued for this pool. */
export type WorkerPool = { project: string; pool: string }

/** Jobs that share a key share a concurrency limit: the environment, else the target's origin. */
export const environmentKey = (input: Pick<EnqueueInput, 'environmentId' | 'target'>) =>
  input.environmentId ? 'env:' + input.environmentId : 'url:' + new URL(input.target.baseUrl).origin

const jobColumns = `j.id::text, j.attempt_id::text AS "attemptId", a.run_id::text AS "runId",
 a.item_id::text AS "itemId", j.project_id::text AS "projectId", i.test_id AS "testId",
 i.case_info AS "caseInfo", a.test_version AS version,
 r.environment_id AS "environmentId", r.environment_revision AS "environmentRevision",
 j.environment_key AS "environmentKey", j.worker_pool AS "workerPool", r.target,
 a.number AS attempt, a.dispatch,
 r.diagnostic, r.body_excerpts AS "bodyExcerpts"`
const jobFrom = `jobs j JOIN attempts a ON a.id = j.attempt_id JOIN runs r ON r.id = a.run_id
 JOIN run_items i ON i.id = a.item_id`

export function createQueue(db: Db, options: QueueOptions = {}) {
  const leaseMs = options.leaseMs ?? 30_000
  const concurrency = options.concurrency ?? 2
  const maxDispatches = options.maxDispatches ?? 3

  /** Queue a new attempt of a run item with its job. */
  async function addAttempt(
    tx: Queryable,
    item: { run: string; item: string; project: string; version: number },
    job: { environment_key: string; max_concurrency: number; worker_pool: string | null },
    dispatch = 1,
  ) {
    const [attempt] = await tx.query<{ id: string }>(
      `INSERT INTO attempts (run_id, item_id, project_id, number, dispatch, test_version,
 worker_pool)
 SELECT $1, $2, $3, coalesce(max(number), 0) + 1, $4, $5, $6 FROM attempts WHERE item_id = $2
 RETURNING id::text`,
      [item.run, item.item, item.project, dispatch, item.version, job.worker_pool],
    )
    await tx.query(
      `INSERT INTO jobs (project_id, attempt_id, environment_key, max_concurrency, worker_pool)
 VALUES ($1, $2, $3, $4, $5)`,
      [item.project, attempt.id, job.environment_key, job.max_concurrency, job.worker_pool],
    )
    return attempt.id
  }

  /**
   * End a claimed job: delete it and move its attempt to `state`. An attempt that ends interrupted
   * or with an infrastructure error before any step started is retried with a new attempt.
   * `worker` restricts this to a job the worker still holds. Returns false when the job is gone
   * (already reaped or ended) and nothing changed.
   */
  async function end(
    tx: Queryable,
    jobId: string,
    worker: string | null,
    state: AttemptState,
    fields: { error?: string | null; result?: unknown } = {},
  ) {
    const [job] = await tx.query<{
      attempt_id: string
      run_id: string
      item_id: string
      project_id: string
      test_version: number
      environment_key: string
      max_concurrency: number
      worker_pool: string | null
    }>(
      `DELETE FROM jobs j USING attempts a WHERE j.id = $1 AND a.id = j.attempt_id
 AND j.state = 'claimed' AND ($2::text IS NULL OR j.worker_id = $2)
 RETURNING j.attempt_id::text, a.run_id::text, a.item_id::text, j.project_id::text, a.test_version,
 j.environment_key, j.max_concurrency, j.worker_pool`,
      [jobId, worker],
    )
    if (!job) return false
    // An attempt asked to cancel (cloud/cancel.ts) ends cancelled however it stopped, and is
    // never retried. The row lock orders this against a concurrent cancel request.
    const [flag] = await tx.query<{ requested: boolean }>(
      `SELECT cancel_requested_at IS NOT NULL AS requested FROM attempts WHERE id = $1 FOR UPDATE`,
      [job.attempt_id],
    )
    if (flag?.requested && (state === 'interrupted' || state === 'infrastructure_error'))
      state = 'cancelled'
    const moved = await transition(tx, job.attempt_id, state, fields)
    if (!moved) return false
    const retry =
      (state === 'interrupted' || state === 'infrastructure_error') &&
      !moved.step_started &&
      moved.dispatch < maxDispatches
    if (retry)
      await addAttempt(
        tx,
        { run: job.run_id, item: job.item_id, project: job.project_id, version: job.test_version },
        job,
        moved.dispatch + 1,
      )
    return true
  }

  return {
    leaseMs,
    maxDispatches,

    /** Create a run with its items, each with a first queued attempt. Returns the run ID. */
    async enqueue(input: EnqueueInput, tx: Queryable = db) {
      address(input.target.baseUrl, '.')
      const items =
        input.items ??
        (input.test && input.version ? [{ test: input.test, version: input.version }] : [])
      if (!items.length) throw Error('A run needs at least one test')
      const insert = async (q: Queryable) => {
        const [run] = await q.query<{ id: string }>(
          `INSERT INTO runs (project_id, environment_id, environment_revision, target, scope,
 source_run_id, diagnostic, worker_pool, body_excerpts)
 VALUES ($1, $2, $3, $4::text::jsonb, $5::text::jsonb, $6, $7, $8, $9::text::jsonb)
 RETURNING id::text`,
          [
            input.project,
            input.environmentId ?? null,
            input.environmentRevision ?? null,
            JSON.stringify(input.target),
            JSON.stringify(input.scope ?? { kind: 'test' }),
            input.sourceRun ?? null,
            input.diagnostic ?? false,
            input.workerPool ?? null,
            input.bodyExcerpts ? JSON.stringify(input.bodyExcerpts) : null,
          ],
        )
        const job = {
          environment_key: environmentKey(input),
          max_concurrency: input.concurrency ?? concurrency,
          worker_pool: input.workerPool ?? null,
        }
        for (const [position, it] of items.entries()) {
          const [item] = await q.query<{ id: string }>(
            `INSERT INTO run_items (run_id, project_id, position, test_id, version, source_item_id,
 source_attempt_id, requested_runner, case_info, compiled) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::text::jsonb, $10::text::jsonb) RETURNING id::text`,
            [
              run.id,
              input.project,
              position,
              it.test,
              it.version,
              it.sourceItem ?? null,
              it.sourceAttempt ?? null,
              it.runner ?? null,
              it.caseInfo ? JSON.stringify(it.caseInfo) : null,
              it.compiled ? JSON.stringify(it.compiled) : null,
            ],
          )
          await addAttempt(
            q,
            { run: run.id, item: item.id, project: input.project, version: it.version },
            job,
          )
        }
        return run.id
      }
      return tx === db ? db.transaction(insert) : insert(tx)
    },

    /**
     * Claim the oldest queued job whose environment is below its concurrency limit, counted from
     * jobs currently claimed (running attempts) in the same project and environment. Claims are
     * serialised by an advisory lock so concurrent workers never both take the last free slot.
     * Hosted workers (no `pool`) claim only jobs without a pool; a pool's workers claim only jobs
     * of that project queued for that pool.
     */
    async claim(
      worker: string,
      runnerVersion: string,
      pool: WorkerPool | null = null,
    ): Promise<Job | undefined> {
      return db.transaction(async (tx) => {
        await tx.query('SELECT pg_advisory_xact_lock(200)')
        const [next] = await tx.query<{ id: string; attempt_id: string }>(
          `SELECT j.id::text, j.attempt_id::text FROM jobs j WHERE j.state = 'queued'
 AND CASE WHEN $1::text IS NULL THEN j.worker_pool IS NULL
 ELSE j.project_id::text = $1 AND j.worker_pool = $2 END
 AND (SELECT count(*) FROM jobs c WHERE c.state = 'claimed' AND c.project_id = j.project_id
 AND c.environment_key = j.environment_key) < j.max_concurrency
 ORDER BY j.seq LIMIT 1 FOR UPDATE OF j SKIP LOCKED`,
          [pool?.project ?? null, pool?.pool ?? null],
        )
        if (!next) return undefined
        await tx.query(
          `UPDATE jobs SET state = 'claimed', worker_id = $2, heartbeat_at = now(),
 lease_until = now() + $3 * interval '1 millisecond' WHERE id = $1`,
          [next.id, worker, leaseMs],
        )
        const moved = await transition(tx, next.attempt_id, 'running', {
          worker_id: worker,
          runner_version: runnerVersion,
        })
        if (!moved) throw Error('Queued job ' + next.id + ' has an attempt that is not queued')
        const [job] = await tx.query<Job>(`SELECT ${jobColumns} FROM ${jobFrom} WHERE j.id = $1`, [
          next.id,
        ])
        if (!job.caseInfo) delete job.caseInfo
        return job
      })
    },

    /** Extend the worker's lease. False when the job is no longer the worker's or its lease
     * already expired (lease lost: the reaper may interrupt it at any moment). */
    async heartbeat(jobId: string, worker: string) {
      const rows = await db.query(
        `UPDATE jobs SET heartbeat_at = now(), lease_until = now() + $3 * interval '1 millisecond'
 WHERE id = $1 AND worker_id = $2 AND state = 'claimed' AND lease_until > now() RETURNING id`,
        [jobId, worker, leaseMs],
      )
      return rows.length > 0
    },

    /**
     * Record that execution began. Called before the first step runs; never retried after. False,
     * and nothing recorded, when the worker no longer holds an unexpired lease on the job, the
     * attempt is no longer running or a cancel was requested: the worker must not execute it.
     */
    async stepStarted(job: Pick<Job, 'id' | 'attemptId'>, worker: string) {
      return db.transaction(async (tx) => {
        // Locking the job keeps the reaper (SKIP LOCKED) off it until this commits.
        const held = await tx.query(
          `SELECT 1 FROM jobs WHERE id = $1 AND attempt_id = $2 AND worker_id = $3
 AND state = 'claimed' AND lease_until > now() FOR UPDATE`,
          [job.id, job.attemptId, worker],
        )
        if (!held.length) return false
        const rows = await tx.query(
          `UPDATE attempts SET step_started_at = coalesce(step_started_at, now())
 WHERE id = $1 AND state = 'running' AND cancel_requested_at IS NULL RETURNING id`,
          [job.attemptId],
        )
        return rows.length > 0
      })
    },

    /** A worker reports an attempt's outcome. False when it no longer holds the job. */
    finish(
      job: Pick<Job, 'id'>,
      worker: string,
      state: Extract<AttemptState, 'passed' | 'failed' | 'cancelled' | 'infrastructure_error'>,
      fields: { error?: string | null; result?: unknown } = {},
    ) {
      return db.transaction((tx) => end(tx, job.id, worker, state, fields))
    },

    /** A worker gives up a job it holds, e.g. when shutting down. Same rules as a missed heartbeat. */
    interrupt(job: Pick<Job, 'id'>, worker: string, error = 'The worker stopped') {
      return db.transaction((tx) => end(tx, job.id, worker, 'interrupted', { error }))
    },

    /** Interrupt every attempt whose lease expired. Returns how many were interrupted. */
    async reap() {
      return db.transaction(async (tx) => {
        const expired = await tx.query<{ id: string }>(
          `SELECT id::text FROM jobs WHERE state = 'claimed' AND lease_until < now()
 ORDER BY lease_until FOR UPDATE SKIP LOCKED`,
        )
        let n = 0
        for (const { id } of expired)
          if (await end(tx, id, null, 'interrupted', { error: 'The worker stopped responding' }))
            n++
        return n
      })
    },

    /**
     * Where a new job would queue: queued jobs of the project and environment key ahead of it, and
     * how many of that key are running now against its concurrency limit.
     */
    async position(project: string, key: string) {
      const [row] = await db.query<{ ahead: number; running: number }>(
        `SELECT count(*) FILTER (WHERE state = 'queued')::int AS ahead,
 count(*) FILTER (WHERE state = 'claimed')::int AS running
 FROM jobs WHERE project_id = $1 AND environment_key = $2`,
        [project, key],
      )
      return { ...row, concurrency }
    },

    /** Record live step progress of a running attempt. Ignored once the attempt ended. */
    async progress(attemptId: string, progress: unknown) {
      await db.query(
        `UPDATE attempts SET progress = $2::text::jsonb WHERE id = $1 AND state = 'running'`,
        [attemptId, JSON.stringify(progress)],
      )
    },

    /** Record the HMAC fingerprints of the secrets a running attempt resolved (never values), so a
     * rerun can tell which secrets changed. */
    async fingerprints(attemptId: string, fingerprints: Record<string, string>) {
      await db.query(
        `UPDATE attempts SET secret_fingerprints = $2::text::jsonb WHERE id = $1 AND state = 'running'`,
        [attemptId, JSON.stringify(fingerprints)],
      )
    },

    /** States of the attempts among the given IDs that this database knows. */
    async states(attemptIds: string[]) {
      if (!attemptIds.length) return new Map<string, AttemptState>()
      const rows = await db.query<{ id: string; state: AttemptState }>(
        `SELECT id::text, state FROM attempts WHERE id::text = ANY($1::text[])`,
        [attemptIds],
      )
      return new Map(rows.map((r) => [r.id, r.state]))
    },
  }
}
