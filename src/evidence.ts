import type { Frame, RequestInfo } from './model.ts'
import { markPolling } from './lifecycle.ts'

// Shared contract between the runner, the report index and the report UI.
// RequestInfo.origin is the step index active when the request started.
// origin < 0 means setup (before the first step); origin >= frames.length means teardown.
export type Scope = number | 'setup' | 'teardown'

/** Hard cap of one attempt's evidence (PLAN.md: 10 MB for failed evidence): screenshots, request
 * records and body excerpts. The runner keeps it while capturing and cloud bundles keep it again. */
export const evidenceCap = 10 * 1024 * 1024
/** Part of the cap kept for the failure: the failed step's screenshot and requests. */
export const failureReserve = 1024 * 1024

export const phase = (q: RequestInfo, steps: number): 'setup' | 'step' | 'teardown' =>
  q.origin < 0 ? 'setup' : q.origin >= steps ? 'teardown' : 'step'

/**
 * Requests to show for a step: those that started in it, plus earlier ones (setup included) still
 * in flight when it began. Background polling is classified across the whole attempt, so a poll
 * that fires once per step is marked `polling` in every step.
 */
export function stepRequests(
  run: { frames: Pick<Frame, 'start' | 'end'>[]; requests: RequestInfo[] },
  scope: Scope,
): RequestInfo[] {
  return markPolling(scoped(run, scope), run.requests)
}
function scoped(
  run: { frames: Pick<Frame, 'start' | 'end'>[]; requests: RequestInfo[] },
  scope: Scope,
) {
  const n = run.frames.length
  if (scope === 'setup') return run.requests.filter((q) => phase(q, n) === 'setup')
  if (scope === 'teardown') return run.requests.filter((q) => phase(q, n) === 'teardown')
  const frame = run.frames[scope]
  if (!frame) return []
  return run.requests.filter(
    (q) =>
      q.origin === scope || (q.origin < scope && (q.end === undefined || q.end >= frame.start)),
  )
}
