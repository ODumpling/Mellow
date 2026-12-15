import type { Frame, RequestInfo, Run } from './model.ts'
import { stepRequests, type Scope } from './evidence.ts'

/** Per-attempt report index: everything needed for first render except request records. */
export type ReportIndex = Omit<Run, 'frames' | 'requests'> & {
  /** Step boundaries with their image object and the number of requests stepRequests() shows. */
  frames: (Frame & { requests: number })[]
  /** Index of the failed step, if a step failed. */
  failed?: number
  setup: number
  teardown: number
}
/** Evidence for one scope, served by GET /api/runs/:id/steps/:scope. */
export type Evidence = { image?: string; requests: RequestInfo[] }

export function reportIndex(run: Run): ReportIndex {
  const { frames, requests, ...summary } = run
  const failed = frames.findIndex((f) => f.error)
  return {
    ...summary,
    frames: frames.map((f, i) => ({ ...f, requests: stepRequests(run, i).length })),
    failed: failed < 0 ? undefined : failed,
    setup: stepRequests(run, 'setup').length,
    teardown: stepRequests(run, 'teardown').length,
  }
}

export function stepEvidence(run: Run, scope: Scope): Evidence {
  return {
    image: typeof scope === 'number' ? run.frames[scope]?.image : undefined,
    requests: stepRequests(run, scope),
  }
}

export function parseScope(value: string): Scope {
  if (value === 'setup' || value === 'teardown') return value
  if (/^\d{1,3}$/.test(value)) return Number(value)
  throw Error('Unknown step')
}
