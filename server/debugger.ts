import { z } from 'zod'
import { stepId, type Test } from '../src/definition.ts'
import { risks, warning, type Previous } from '../src/debugger.ts'
import type { Debug } from '../src/model.ts'
import type { Control } from './engine.ts'

/** Debugger fields accepted by POST /api/runs. */
export const debugOptions = z.object({
  /** Step IDs to pause before. */
  breakpoints: z.array(stepId).max(200).optional(),
  /** Run to here: execute in a fresh session through this step, then pause. */
  through: stepId.optional(),
  /** The tester saw the data-change warning for Run to here and chose to continue. */
  confirmed: z.boolean().optional(),
})
export type DebugOptions = z.infer<typeof debugOptions>

/**
 * Debug session state for a new run, or undefined for an ordinary run. Run to here is refused
 * until confirmed when any step it would execute may change data.
 */
export function session(test: Test, options: DebugOptions, previous?: Previous[], count = 1) {
  const { breakpoints = [], through, confirmed } = options
  if (!breakpoints.length && !through) return undefined
  if (count !== 1) throw Error('Select one case to debug')
  const ids = new Set(test.steps.map((s) => s.id))
  if ([...breakpoints, through ?? ''].some((s) => s && !ids.has(s)))
    throw Error('A breakpoint or Run to here step is not in this test')
  if (through && !confirmed) {
    const found = risks(test.steps, through, previous)
    if (found.length) throw Error(warning(found))
  }
  const debug: Debug = { breakpoints: [...new Set(breakpoints)], ...(through ? { through } : {}) }
  const control: Pick<Control, 'breakpoints' | 'through'> = {
    breakpoints: new Set(debug.breakpoints),
    through,
  }
  return { debug, control }
}
