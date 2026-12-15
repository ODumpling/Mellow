import { transition } from './attempts.ts'
import type { Db, Queryable } from './db.ts'

// Cancelling runs (#22). A queued attempt is cancelled at once and its job deleted, so no worker
// ever claims it. A running attempt is marked `cancel_requested_at`; its worker notices (a run
// notification, its next step boundary or heartbeat), stops before the next step, closes the
// browser context, uploads the evidence collected so far and finishes the attempt `cancelled`.
// Whatever the browser already sent to the application (a submitted form, a request in flight)
// may still complete there. Final attempts are left alone, so cancelling is idempotent.

export type CancelResult = {
  /** Queued attempts cancelled immediately. */
  cancelled: number
  /** Running attempts asked to stop; they become cancelled when their worker stops. */
  stopping: number
}

/** Cancel the unfinished attempts of a run, or of the given items only. */
export function cancelRun(
  db: Db,
  project: string,
  run: string,
  itemIds?: string[],
): Promise<CancelResult> {
  return db.transaction(async (tx) => {
    // Serialised with claims (queue.ts), so a queued attempt cannot start while it is cancelled.
    await tx.query('SELECT pg_advisory_xact_lock(200)')
    const scope = `a.project_id = $1 AND a.run_id = $2
 AND ($3::text[] IS NULL OR a.item_id::text = ANY($3::text[]))`
    const params = [project, run, itemIds ?? null]
    // Running first: an attempt that ends meanwhile and is retried leaves a queued attempt that
    // the next statement still sees and cancels.
    const running = await tx.query(
      `UPDATE attempts a SET cancel_requested_at = coalesce(cancel_requested_at, now())
 WHERE ${scope} AND a.state = 'running' RETURNING a.id`,
      params,
    )
    const queued = await tx.query<{ id: string }>(
      `DELETE FROM jobs j USING attempts a WHERE a.id = j.attempt_id AND j.state = 'queued'
 AND ${scope} RETURNING j.attempt_id::text AS id`,
      params,
    )
    for (const { id } of queued)
      await transition(tx, id, 'cancelled', { error: 'Cancelled before it started' })
    return { cancelled: queued.length, stopping: running.length }
  })
}

/** Whether a cancel was requested for this attempt. */
export async function cancelRequested(db: Queryable, attempt: string) {
  const [row] = await db.query<{ requested: boolean }>(
    'SELECT cancel_requested_at IS NOT NULL AS requested FROM attempts WHERE id = $1',
    [attempt],
  )
  return !!row?.requested
}
