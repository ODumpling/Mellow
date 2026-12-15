import { address } from '../src/model.ts'
import { transition, type AttemptState } from './attempts.ts'
import type { Db, Queryable } from './db.ts'

// Durable job queue in PostgreSQL, no external broker. Enqueueing a run creates its first attempt
// and a job. Workers claim jobs with SELECT … FOR UPDATE SKIP LOCKED, holding a lease that their
// heartbeat extends. A job whose lease expires is reaped: its attempt becomes `interrupted` and,
// when no step had started, a new attempt is queued (a dispatch retry, bounded by maxDispatches).

/** Where a run executes. `variables` resolve `{{name}}` references; `allowedHosts` (exact host
 * names or `*.example.com`) restricts every browser request when given. */
export type RunTarget = {
  baseUrl: string
  variables?: Record<string, string>
  allowedHosts?: string[]
  /** Set by the worker when it resolves secrets; never stored with the run. */
  secretFingerprints?: Record<string, string>
}

/** A claimed job: everything a worker needs to execute one attempt. */
export type Job = {
  id: string
  attemptId: string
  runId: string
  projectId: string
  testId: string
  /** The pinned published test version. */
  version: number
  environmentId: string | null
  environmentRevision: number | null
  environmentKey: string
  /** The run target snapshot stored when the run was enqueued. */
  target: RunTarget
  /** Attempt number within the run, and its dispatch try (1 unless retried before execution). */
  attempt: number
  dispatch: number
  /** Upload detailed evidence even when the attempt passes. */
  diagnostic: boolean
}

export type EnqueueInput = {
  project: string
  test: string
  version: number
  target: RunTarget
  environmentId?: string | null
  environmentRevision?: number | null
  /** Concurrency limit for the run's environment. Defaults to the queue's limit. */
  concurrency?: number
  /** Upload detailed evidence even when attempts pass. */
  diagnostic?: boolean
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

/** Jobs that share a key share a concurrency limit: the environment, else the target's origin. */
export const environmentKey = (input: Pick<EnqueueInput, 'environmentId' | 'target'>) =>
  input.environmentId ? 'env:' + input.environmentId : 'url:' + new URL(input.target.baseUrl).origin

const jobColumns = `j.id::text, j.attempt_id::text AS "attemptId", a.run_id::text AS "runId",
 j.project_id::text AS "projectId", r.test_id AS "testId", a.test_version AS version,
 r.environment_id AS "environmentId", r.environment_revision AS "environmentRevision",
 j.environment_key AS "environmentKey", r.target, a.number AS attempt, a.dispatch,
 r.diagnostic`
const jobFrom = 'jobs j JOIN attempts a ON a.id = j.attempt_id JOIN runs r ON r.id = a.run_id'

export function createQueue(db: Db, options: QueueOptions = {}) {
  const leaseMs = options.leaseMs ?? 30_000
  const concurrency = options.concurrency ?? 2
  const maxDispatches = options.maxDispatches ?? 3

  /** Queue a new attempt of a run with its job. */
  async function addAttempt(
    tx: Queryable,
    run: string,
    project: string,
    version: number,
    job: { environment_key: string; max_concurrency: number },
    dispatch = 1,
  ) {
    const [attempt] = await tx.query<{ id: string }>(
      `INSERT INTO attempts (run_id, project_id, number, dispatch, test_version)
 SELECT $1, $2, coalesce(max(number), 0) + 1, $3, $4 FROM attempts WHERE run_id = $1
 RETURNING id::text`,
      [run, project, dispatch, version],
    )
    await tx.query(
      `INSERT INTO jobs (project_id, attempt_id, environment_key, max_concurrency)
 VALUES ($1, $2, $3, $4)`,
      [project, attempt.id, job.environment_key, job.max_concurrency],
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
      project_id: string
      test_version: number
      environment_key: string
      max_concurrency: number
    }>(
      `DELETE FROM jobs j USING attempts a WHERE j.id = $1 AND a.id = j.attempt_id
 AND j.state = 'claimed' AND ($2::text IS NULL OR j.worker_id = $2)
 RETURNING j.attempt_id::text, a.run_id::text, j.project_id::text, a.test_version,
 j.environment_key, j.max_concurrency`,
      [jobId, worker],
    )
    if (!job) return false
    const moved = await transition(tx, job.attempt_id, state, fields)
    if (!moved) return false
    const retry =
      (state === 'interrupted' || state === 'infrastructure_error') &&
      !moved.step_started &&
      moved.dispatch < maxDispatches
    if (retry)
      await addAttempt(tx, job.run_id, job.project_id, job.test_version, job, moved.dispatch + 1)
    return true
  }

  return {
    leaseMs,
    maxDispatches,

    /** Create a run with its first queued attempt. Returns the run ID. */
    async enqueue(input: EnqueueInput, tx: Queryable = db) {
      address(input.target.baseUrl, '.')
      const insert = async (q: Queryable) => {
        const [run] = await q.query<{ id: string }>(
          `INSERT INTO runs (project_id, test_id, version, environment_id, environment_revision,
 target, diagnostic) VALUES ($1, $2, $3, $4, $5, $6::text::jsonb, $7) RETURNING id::text`,
          [
            input.project,
            input.test,
            input.version,
            input.environmentId ?? null,
            input.environmentRevision ?? null,
            JSON.stringify(input.target),
            input.diagnostic ?? false,
          ],
        )
        await addAttempt(q, run.id, input.project, input.version, {
          environment_key: environmentKey(input),
          max_concurrency: input.concurrency ?? concurrency,
        })
        return run.id
      }
      return tx === db ? db.transaction(insert) : insert(tx)
    },

    /**
     * Claim the oldest queued job whose environment is below its concurrency limit, counted from
     * jobs currently claimed (running attempts) in the same project and environment. Claims are
     * serialised by an advisory lock so concurrent workers never both take the last free slot.
     */
    async claim(worker: string, runnerVersion: string): Promise<Job | undefined> {
      return db.transaction(async (tx) => {
        await tx.query('SELECT pg_advisory_xact_lock(200)')
        const [next] = await tx.query<{ id: string; attempt_id: string }>(
          `SELECT j.id::text, j.attempt_id::text FROM jobs j WHERE j.state = 'queued'
 AND (SELECT count(*) FROM jobs c WHERE c.state = 'claimed' AND c.project_id = j.project_id
 AND c.environment_key = j.environment_key) < j.max_concurrency
 ORDER BY j.seq LIMIT 1 FOR UPDATE OF j SKIP LOCKED`,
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
        return job
      })
    },

    /** Extend the worker's lease. False when the job is no longer the worker's (lease lost). */
    async heartbeat(jobId: string, worker: string) {
      const rows = await db.query(
        `UPDATE jobs SET heartbeat_at = now(), lease_until = now() + $3 * interval '1 millisecond'
 WHERE id = $1 AND worker_id = $2 AND state = 'claimed' RETURNING id`,
        [jobId, worker, leaseMs],
      )
      return rows.length > 0
    },

    /** Record that execution began. Called before the first step runs; never retried after. */
    async stepStarted(attemptId: string) {
      await db.query(
        `UPDATE attempts SET step_started_at = coalesce(step_started_at, now())
 WHERE id = $1 AND state = 'running'`,
        [attemptId],
      )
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

    /** Attempts in the given IDs that are still running. Used to keep live temp dirs. */
    async running(attemptIds: string[]) {
      if (!attemptIds.length) return new Set<string>()
      const rows = await db.query<{ id: string }>(
        `SELECT id::text FROM attempts WHERE id::text = ANY($1::text[]) AND state = 'running'`,
        [attemptIds],
      )
      return new Set(rows.map((r) => r.id))
    },
  }
}
