import type { Frame, RequestInfo } from './model.ts'

// Shared contract between the runner, the report index and the report UI.
// RequestInfo.origin is the step index active when the request started.
// origin < 0 means setup (before the first step); origin >= frames.length means teardown.
export type Scope = number | 'setup' | 'teardown'

export const phase = (q: RequestInfo, steps: number): 'setup' | 'step' | 'teardown' =>
  q.origin < 0 ? 'setup' : q.origin >= steps ? 'teardown' : 'step'

/** Requests to show for a step: those that started in it, plus earlier ones still in flight when it began. */
export function stepRequests(
  run: { frames: Pick<Frame, 'start' | 'end'>[]; requests: RequestInfo[] },
  scope: Scope,
): RequestInfo[] {
  const n = run.frames.length
  if (scope === 'setup') return run.requests.filter((q) => phase(q, n) === 'setup')
  if (scope === 'teardown') return run.requests.filter((q) => phase(q, n) === 'teardown')
  const frame = run.frames[scope]
  if (!frame) return []
  return run.requests.filter(
    (q) =>
      q.origin === scope ||
      (q.origin >= 0 && q.origin < scope && (q.end === undefined || q.end >= frame.start)),
  )
}
