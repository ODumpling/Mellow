import type { Queryable } from './db.ts'

// Attempt states and the only allowed transitions between them. Every state change goes through
// `transition`, which applies it atomically and only from an allowed state, so a late write (a
// worker finishing after the reaper interrupted it, a cancel racing a pass) never overwrites a
// final state. A run's status is the state of its latest attempt.

export const attemptStates = [
  'queued',
  'running',
  'passed',
  'failed',
  'cancelled',
  'infrastructure_error',
  'interrupted',
] as const
export type AttemptState = (typeof attemptStates)[number]

export const transitions: Record<AttemptState, readonly AttemptState[]> = {
  // Claimed by a worker, or cancelled before any worker took it.
  queued: ['running', 'cancelled'],
  // passed / failed: the test's verdict. cancelled: stopped on request. infrastructure_error: the
  // worker could not execute it (browser or dispatch failure). interrupted: the worker vanished
  // (missed heartbeat) or shut down mid-attempt.
  running: ['passed', 'failed', 'cancelled', 'infrastructure_error', 'interrupted'],
  passed: [],
  failed: [],
  cancelled: [],
  infrastructure_error: [],
  interrupted: [],
}

export const isFinal = (s: AttemptState) => transitions[s].length === 0
export const canTransition = (from: AttemptState, to: AttemptState) =>
  transitions[from].includes(to)
/** States an attempt may move to `to` from. */
export const sources = (to: AttemptState) => attemptStates.filter((s) => canTransition(s, to))

/** Columns a transition may set beside the state. */
export type AttemptFields = {
  worker_id?: string
  runner_version?: string
  error?: string | null
  result?: unknown
}

/**
 * Move an attempt to `to` when its current state allows it. Stamps `claimed_at` on running and
 * `finished_at` on a final state. Returns the attempt's previous state and step start, or undefined
 * when the attempt is in a state that cannot move to `to` (nothing changes then).
 */
export async function transition(
  db: Queryable,
  attempt: string,
  to: AttemptState,
  fields: AttemptFields = {},
) {
  const sets = ['state = $2']
  const params: unknown[] = [attempt, to, sources(to)]
  for (const key of ['worker_id', 'runner_version', 'error', 'result'] as const) {
    const value = fields[key]
    if (value === undefined) continue
    params.push(key === 'result' ? JSON.stringify(value) : value)
    sets.push(key + ' = $' + params.length + (key === 'result' ? '::text::jsonb' : ''))
  }
  if (to === 'running') sets.push('claimed_at = now()')
  if (isFinal(to)) sets.push('finished_at = now()')
  const [row] = await db.query<{ step_started: boolean; dispatch: number }>(
    `UPDATE attempts SET ${sets.join(', ')} WHERE id = $1 AND state = ANY($3::text[])
 RETURNING step_started_at IS NOT NULL AS step_started, dispatch`,
    params,
  )
  return row
}
