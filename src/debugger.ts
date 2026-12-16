import type { Action, Step } from './definition.ts'
import type { Frame, RequestInfo } from './model.ts'

// Local debugger rules shared by the service and the dashboard. Browser-safe: no Node imports.
// Breakpoints and Run to here are run (debug session) state, never part of the stored definition.

/** Steps that act on the page. They can submit forms or trigger writes, so they may change data.
 * Hover only moves the pointer; a hover that sent a write in an earlier run is flagged by that. */
export const INTERACTIONS: readonly Action[] = [
  'Click',
  'Fill',
  'Select',
  'Press',
  'Upload file',
  'Drag',
]
/** HTTP methods that do not change data by convention. Any other method may. */
export const SAFE_METHODS = ['GET', 'HEAD', 'OPTIONS']

export type Risk = {
  step: string
  /** Position in the test, from 0. */
  index: number
  reasons: string[]
}

/** Evidence from earlier runs of the same test: which step sent which requests. */
export type Previous = { frames: Pick<Frame, 'step'>[]; requests: RequestInfo[] }

/**
 * Steps up to and including `through` that may change application data when executed again:
 * every Click, Fill, Select, Press, Upload file or Drag step, plus any step that sent a request other than
 * GET, HEAD or OPTIONS in an earlier run (matched by stable step ID). Disabled steps never
 * execute, so they are never a risk.
 */
export function risks(steps: Step[], through: string, previous: Previous[] = []): Risk[] {
  const end = steps.findIndex((s) => s.id === through)
  if (end < 0) throw Error('That step is not in this test')
  const sent = new Map<string, Set<string>>()
  for (const run of previous)
    for (const q of run.requests) {
      const id = run.frames[q.origin]?.step
      if (!id || SAFE_METHODS.includes(q.method.toUpperCase())) continue
      let path = q.url
      try {
        path = new URL(q.url).pathname
      } catch {}
      if (!sent.has(id)) sent.set(id, new Set())
      sent.get(id)!.add(q.method.toUpperCase() + ' ' + path)
    }
  const out: Risk[] = []
  for (const [index, s] of steps.slice(0, end + 1).entries()) {
    if (s.disabled) continue
    const reasons: string[] = []
    if (INTERACTIONS.includes(s.action)) reasons.push(s.action + ' acts on the page')
    for (const r of sent.get(s.id) ?? []) reasons.push('Sent ' + r + ' in an earlier run')
    if (reasons.length) out.push({ step: s.id, index, reasons })
  }
  return out
}

/** One-line warning naming the steps that may change data. */
export const warning = (found: Risk[]) =>
  'These steps may change data: ' +
  found.map((r) => 'step ' + (r.index + 1)).join(', ') +
  '. Confirm to run them.'

/** A step that finished without an error and was not interrupted by stopping the run. */
export const succeeded = (f: Frame) => !!f.end && !f.error && !f.interrupted && !f.skipped

/** Index of the last successful step before the first failure, and of the first failure. */
export function milestones(frames: Frame[]) {
  const failed = frames.findIndex((f) => f.error)
  let passed: number | undefined
  for (const [i, f] of frames.entries()) {
    if (failed >= 0 && i >= failed) break
    if (succeeded(f)) passed = i
  }
  return { passed, failed: failed < 0 ? undefined : failed }
}
