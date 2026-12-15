import { z } from 'zod'
export const actions = [
  'Open',
  'Click',
  'Fill',
  'Press',
  'Check text',
  'Check visible',
  'Check URL',
] as const
export const step = z
  .object({
    action: z.enum(actions),
    target: z.string().trim().max(2000),
    value: z.string().max(4000),
  })
  .refine((s) => !!s.target, 'Enter a target for every step')
export const definition = z.object({
  name: z.string().trim().min(1).max(150),
  steps: z.array(step).min(1).max(200),
})
export const environment = z.object({
  name: z.string().trim().min(1).max(80),
  url: z.url({ protocol: /^https?$/ }).refine((v) => {
    const u = new URL(v)
    return !u.username && !u.password && !u.search && !u.hash
  }, 'Use a base URL without credentials, query or fragment'),
})
export type Step = z.infer<typeof step>
export type Test = z.infer<typeof definition> & { id: string; version: number; updated: number }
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
export type Frame = { start: number; end: number; image?: string; error?: string }
export type Run = {
  id: string
  test: Test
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
