import { z } from 'zod'
import { timeZoneSchema } from './caseSchema.ts'
import type { CaseInfo } from './caseTypes.ts'
import { variableName, type Target, type Test } from './definition.ts'
export const DEFAULT_CONCURRENCY = 1
export const MAX_CONCURRENCY = 16
export const workspaceSettings = z.object({
  concurrency: z.number().int().min(1).max(MAX_CONCURRENCY).default(DEFAULT_CONCURRENCY),
})
export type WorkspaceSettings = z.infer<typeof workspaceSettings>
export const environment = z.object({
  timeZone: timeZoneSchema.optional(),
  name: z.string().trim().min(1).max(80),
  url: z.url({ protocol: /^https?$/ }).refine((v) => {
    const u = new URL(v)
    return !u.username && !u.password && !u.search && !u.hash
  }, 'Use a base URL without credentials, query or fragment'),
  /** Values for `{{name}}` references, resolved when a run starts. Stored as plain local text and
   * never copied into run snapshots. */
  variables: z
    .record(variableName, z.string().max(4000))
    .refine((v) => Object.keys(v).length <= 100, 'Use up to 100 variables')
    .optional(),
  /** Names of secret variables. Their values live in the OS credential store (server/secrets.ts),
   * never in the workspace, and are redacted from runs as known secrets. */
  secrets: z
    .array(variableName)
    .max(100, 'Use up to 100 variables')
    .refine((v) => new Set(v).size === v.length, 'Each secret variable is listed once')
    .optional(),
})
export type Env = z.infer<typeof environment> & {
  id: string
  /** Secret variables that have a value. Reported by the service; never saved. */
  secretsSet?: string[]
}
/** Default and maximum length of one response body excerpt, in characters. */
export const EXCERPT_CHARS = 1000
export const MAX_EXCERPT_CHARS = 4000
/**
 * Response body excerpts approved for one run (engine Control.bodyExcerpts): requests whose URL
 * starts with one of `urls` (relative to the environment URL, or absolute) keep a redacted JSON or
 * plain text excerpt of at most `maxChars` characters. Off unless a run sets it.
 */
export const bodyExcerpts = z.object({
  urls: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .max(500)
        .refine((u) => !/[?#]/.test(u), 'Use a URL prefix without a query or fragment')
        .refine((u) => {
          try {
            address('https://app.test/', u)
            return true
          } catch {
            return false
          }
        }, 'Use a path such as /api/basket or an HTTP or HTTPS address'),
    )
    .min(1, 'Add a URL prefix')
    .max(20, 'Use up to 20 URL prefixes'),
  maxChars: z.number().int().min(1).max(MAX_EXCERPT_CHARS).optional(),
})
export type BodyExcerpts = z.infer<typeof bodyExcerpts>
/** One line for a run's approval, e.g. `/api/basket · 1,000 characters`. */
export const excerptLine = (b: BodyExcerpts) =>
  b.urls.join(', ') + ' · ' + (b.maxChars ?? EXCERPT_CHARS).toLocaleString('en') + ' characters'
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
  /** Redacted text excerpt of the response body, only for URLs the run approved (redaction in
   * server/redact.ts). Bodies are never recorded otherwise. */
  excerpt?: string
  /** An approved response whose excerpt was not kept: `type`, content other than JSON or plain
   * text (its media type in `contentType`); `size`, left out to stay under the evidence cap;
   * `unavailable`, the body could not be captured (e.g. the page did not read it). */
  excerptWithheld?: 'type' | 'size' | 'unavailable'
  /** Media type of an approved response, e.g. text/html. Not recorded for other requests. */
  contentType?: string
  /** Background polling: a GET or HEAD to a URL the attempt requested repeatedly. Set by stepRequests(). */
  polling?: boolean
}
export type Frame = {
  /** Stable ID of the executed step. Absent in runs recorded before schema versions. */
  step?: string
  start: number
  end: number
  image?: string
  /** Check screenshot: saved baseline and pixel-diff PNG filenames in the run's images dir. */
  baselineImage?: string
  diffImage?: string
  /** No screenshot: a secret was visible and could not be masked safely. */
  imageWithheld?: boolean
  /** No screenshot: left out to keep the attempt's evidence under its size cap. */
  imageOmitted?: boolean
  /** Approved body excerpts and request records of requests started in this step, left out to
   * keep the attempt's evidence under its size cap. */
  excerptsOmitted?: number
  requestsOmitted?: number
  error?: string
  /** The run was stopped while this step executed, so it may not have completed. */
  interrupted?: boolean
  /** Elements the step's target matched. 0 means not found; more than 1 is ambiguous. */
  matches?: number
  /** Check steps: what the check expected and what it saw, e.g. 1 and 0 for a count check. Set
   * for passed and failed checks. Variable values are never shown. */
  expected?: string
  actual?: string
  /** The step is disabled in the definition and was not executed. */
  skipped?: boolean
}
/** Local debugger session for a run. Not part of the test definition. */
export type Debug = {
  /** Step IDs to pause before. */
  breakpoints: string[]
  /** Run to here: pause after this step. */
  through?: string
}
export type Run = {
  caseInfo?: CaseInfo
  groupId?: string
  groupSize?: number
  id: string
  /** Snapshot of what ran. `test.version` is the draft revision it came from. */
  test: Test
  /** IDs of the steps whose saved copy in `test` redaction changed (server/redact.ts). A rerun
   * takes exactly these from the definition that ran. Absent on runs saved before it was kept. */
  redactedSteps?: string[]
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
  /** Some evidence was not captured: left out under the size cap, or a screenshot failed. */
  truncated?: boolean
  /** Evidence left out while capturing to stay under the size cap (server/engine.ts). */
  dropped?: Dropped
  debug?: Debug
  /** The browser that executed it (server/browser.ts), e.g. Google Chrome 159.0.8154.59. */
  browser?: { name: string; version: string; profile?: string }
  /** The suite run this belongs to: every member test (and case) started together. */
  suite?: SuiteRun
  /** Response body excerpts approved for this run. Absent: none. */
  bodyExcerpts?: BodyExcerpts
}
/** A suite run's members share `run`; `position` is the member test's place in the suite. */
export type SuiteRun = { id: string; name: string; run: string; position: number; size: number }
/** A local suite: a named, ordered list of active tests (a test may be in several suites). Each runs
 * its latest published version, or its draft until first published, with all its included
 * data-driven cases, when the suite runs. */
export const suiteInput = z.object({
  name: z.string().trim().min(1, 'Enter a suite name').max(150),
  tests: z.array(z.string().min(1)).max(500),
})
export type Suite = z.infer<typeof suiteInput> & { id: string; created: number; updated: number }
/** Counts of evidence the runner left out to stay under the attempt's size cap. */
export type Dropped = { images: number; excerpts: number; requests: number }
export type Summary = Omit<Run, 'frames' | 'requests' | 'test'> & { test: Omit<Test, 'steps'> }
export const active = (r: Summary) => ['Queued', 'Running', 'Paused'].includes(r.status)
export function address(base: string, path: string) {
  const u = new URL(path, base.endsWith('/') ? base : base + '/')
  if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password)
    throw Error('Use an HTTP or HTTPS address')
  return u.href
}
/** A target proposed by the repair picker with the number of elements it matches. */
export type Candidate = Target & { matches: number }
/** Open Show in browser session, polled by the editor through /api/state. */
export type InspectorState = {
  /** ID of the step last shown. */
  step: string
  status: 'opening' | 'ready'
  /** Elements the shown step's target matched. Absent for page steps. */
  matches?: number
}
/** Open repair picker session, polled by the editor through /api/state. */
export type PickerState = {
  /** ID of the step being repaired. Absent when picking an element for a new check. */
  step?: string
  status: 'opening' | 'ready' | 'picked'
  candidates?: Candidate[]
  /** Index of the previewed candidate. */
  choice?: number
  /** The picked element's visible text and field value, to prefill a new check. A sensitive
   * field's value is never read. */
  sample?: { text: string; value?: string }
}
/** A local project: its own tests, environments, suites, runs and datasets (server/projects.ts). */
export type Project = { id: string; name: string; created: number }
export const projectName = z
  .string()
  .trim()
  .min(1, 'Enter a project name')
  .max(80, 'Use a name of up to 80 characters')
