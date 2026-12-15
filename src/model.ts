import { z } from 'zod'
import type { Test } from './definition.ts'
export const environment = z.object({
  name: z.string().trim().min(1).max(80),
  url: z.url({ protocol: /^https?$/ }).refine((v) => {
    const u = new URL(v)
    return !u.username && !u.password && !u.search && !u.hash
  }, 'Use a base URL without credentials, query or fragment'),
})
export type Env = z.infer<typeof environment> & { id: string }
export type RequestInfo = {
  method: string
  url: string
  start: number
  end?: number
  status?: number
  origin: number
  /** Capture order within the run. */
  id?: number
  /** Playwright resource type, e.g. document, fetch, image. */
  type?: string
  /** Browser failure text, e.g. net::ERR_CONNECTION_REFUSED. */
  failure?: string
  /** Response size from Content-Length when sent. */
  bytes?: number
  /** Still unfinished when capture ended. */
  interrupted?: boolean
}
export type Frame = {
  /** Stable ID of the executed step. Absent in runs recorded before schema versions. */
  step?: string
  start: number
  end: number
  image?: string
  error?: string
}
export type Run = {
  id: string
  /** Snapshot of what ran. `test.version` is the draft revision it came from. */
  test: Test
  /** Published version executed. Absent for draft runs and runs from before publishing. */
  published?: number
  /** The run executed an unpublished draft (based on `test.base`, if any). */
  draft?: boolean
  env: Env
  parent?: string
  status: 'Queued' | 'Running' | 'Paused' | 'Passed' | 'Failed' | 'Cancelled'
  created: number
  duration: number
  frames: Frame[]
  requests: RequestInfo[]
  error?: string
  truncated?: boolean
}
export type Summary = Omit<Run, 'frames' | 'requests' | 'test'> & { test: Omit<Test, 'steps'> }
export const active = (r: Summary) => ['Queued', 'Running', 'Paused'].includes(r.status)
export function address(base: string, path: string) {
  const u = new URL(path, base.endsWith('/') ? base : base + '/')
  if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password)
    throw Error('Use an HTTP or HTTPS address')
  return u.href
}
