import { timeZoneSchema } from './caseSchema.ts'
import type { CaseInfo } from './caseTypes.ts'
import { z } from 'zod'
import { definition, variableName } from './definition.ts'
import { changeSummary, type VersionInfo } from './publishing.ts'
import type { BodyExcerpts } from './model.ts'

// Wire format between the desktop app and the cloud API (cloud/). Browser-safe: no Node imports.
// Only published versions sync. Drafts stay in the local workspace.

/** A published version as uploaded to the cloud: a complete definition plus its lineage. */
export const uploadedVersion = definition.extend({
  test: z.string().min(1).max(100),
  number: z.number().int().min(1),
  summary: changeSummary,
  created: z.number(),
  revision: z.number().int().min(0),
  base: z.number().int().min(1).optional(),
})

/** A test as the cloud knows it: its latest name and published versions, newest first. */
export type CloudTest = { id: string; name: string; latest: number; versions: VersionInfo[] }

/** A suite: an ordered list of tests, each pinned to a version or following the latest. */
export const suiteInput = z.object({
  name: z.string().trim().min(1).max(150),
  tests: z
    .array(z.object({ test: z.string().min(1), version: z.number().int().min(1).optional() }))
    .max(500),
})
export type Suite = z.infer<typeof suiteInput> & { id: string; created: number; updated: number }

/** Project roles, least to most. Each includes the ones before it: viewers inspect reports, testers
 * also author and run tests, admins also manage environments, access and retention. */
export const roles = ['viewer', 'tester', 'admin'] as const
export type Role = (typeof roles)[number]
/** True when `role` grants at least what `min` does. */
export const atLeast = (role: Role, min: Role) => roles.indexOf(role) >= roles.indexOf(min)

/** Days a project keeps detailed evidence and summaries (runs, attempts and their step results).
 * In deployment defaults, 0 keeps that kind of record. */
export type RetentionDays = { evidenceDays: number; summaryDays: number }
/** `GET /v1/retention`: what applies, the project's own days (null follows the default) and the
 * deployment defaults. */
export type RetentionSettings = RetentionDays & {
  project: { evidenceDays: number | null; summaryDays: number | null }
  defaults: RetentionDays
}
const retentionDays = z.number().int().min(1).max(3650).nullable()
/** `PUT /v1/retention`: a project's own days; null follows the deployment default. */
export const retentionInput = z
  .object({ evidenceDays: retentionDays, summaryDays: retentionDays })
  .strict()
/** `POST /v1/purge`: runs to remove now, with their attempts, summaries and evidence. */
export const purgeInput = z.object({ runIds: z.array(z.uuid()).min(1).max(100) }).strict()
/** One logged purge: who removed which runs. */
export type Purge = {
  id: string
  user: string | null
  runIds: string[]
  attempts: number
  objects: number
  created: number
}

/** A project member as admins see them. `email` is null for token-only users. */
export type CloudMember = {
  userId: string
  email: string | null
  name: string
  role: Role
  added: number
}
/** Who an API token acts for: `GET /v1/me`. */
export type CloudMe = {
  user: { id: string; email: string | null; name: string }
  project: { id: string; name: string }
  role: Role
}
export const signIn = z.object({
  email: z.email().trim().toLowerCase(),
  password: z.string().min(1).max(200),
  /** Project to sign in to. Optional when the user belongs to exactly one. */
  project: z.uuid().optional(),
})

/** Link to one step of a cloud attempt's report, opened by the desktop app for members of the
 * attempt's project: `#cloud/runs/<run>/attempts/<attempt>/steps/<step id>`. */
export type StepLink = { runId: string; attemptId: string; stepId: string }
const uuidPattern = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const stepLinkPattern = new RegExp(
  `^#cloud/runs/(${uuidPattern})/attempts/(${uuidPattern})/steps/([^/]{1,100})$`,
  'i',
)
export const stepLinkHash = (l: StepLink) =>
  '#cloud/runs/' + l.runId + '/attempts/' + l.attemptId + '/steps/' + encodeURIComponent(l.stepId)
export function parseStepLink(hash: string): StepLink | undefined {
  const m = stepLinkPattern.exec(hash)
  if (!m) return undefined
  try {
    return { runId: m[1], attemptId: m[2], stepId: decodeURIComponent(m[3]) }
  } catch {
    return undefined
  }
}

/** Cloud connection as the desktop service reports it. The token itself never reaches the UI. */
export type CloudStatus = {
  url?: string
  project?: string
  /** Who the token acts for and their role on the project. */
  user?: string
  role?: Role
  /** Where the token is kept, e.g. "macOS Keychain (Electron safeStorage)". */
  store: string
  /** False for the plain-file and in-memory fallbacks used outside Electron. */
  secure: boolean
}

/** A cloud test with how each version relates to the local workspace. */
export type CloudListing = CloudTest & { local?: number; pulled: number[] }

/** Outcome of uploading a version after publishing. */
export type Upload = { ok: true; status: 'uploaded' | 'exists' } | { ok: false; message: string }

/** Host patterns a worker may reach: `example.com` or `*.example.com` (any subdomain). */
export const hostPattern = z
  .string()
  .trim()
  .toLowerCase()
  .regex(
    /^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)*$/,
    'Allowed hosts look like example.com or *.example.com, without scheme or port',
  )

/**
 * A secret reference: `<provider>:<key>`, e.g. `env:STAGING_PASSWORD`, which the worker resolves
 * when a run executes. Anything else is refused so secret values are never stored.
 */
export const secretRef = z
  .string()
  .trim()
  .regex(
    /^(env:[A-Za-z_][A-Za-z0-9_]{0,127}|[a-z][a-z0-9-]{1,30}:[A-Za-z0-9_][A-Za-z0-9_./-]{0,199})$/,
    'Enter a secret reference such as env:STAGING_PASSWORD, never the secret itself',
  )

/** A customer-hosted worker pool name, e.g. `onprem` or `eu-office`. */
export const workerPool = z
  .string()
  .trim()
  .toLowerCase()
  .regex(
    /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/,
    'Worker pool names use letters, digits and dashes, up to 40 characters',
  )

/** Where a run executes: the hosted workers (null) or a customer worker pool. */
export const poolLabel = (pool: string | null) => (pool ? 'Pool ' + pool : 'Hosted workers')

export const timeZone = timeZoneSchema.refine(
  (zone) => !/^[+-]/.test(zone),
  'Use a named time zone',
)

/** A cloud environment as created or replaced. Every change writes a new revision. */
export const environmentInput = z
  .object({
    name: z.string().trim().min(1).max(80),
    timeZone: timeZone.optional(),
    baseUrl: z.url({ protocol: /^https?$/ }).refine((v) => {
      const u = new URL(v)
      return !u.username && !u.password && !u.search && !u.hash
    }, 'Use a base URL without credentials, query or fragment'),
    /** Hosts besides the base URL's that a run may reach. */
    allowedHosts: z.array(hostPattern).max(50).default([]),
    /** Plain values for `{{name}}` references. Use secrets for anything sensitive. */
    variables: z
      .record(variableName, z.string().max(4000))
      .refine((v) => Object.keys(v).length <= 100, 'Use up to 100 variables')
      .default({}),
    /** `{{name}}` references resolved from a secret store on the worker, by reference. */
    secrets: z
      .record(variableName, secretRef)
      .refine((v) => Object.keys(v).length <= 50, 'Use up to 50 secrets')
      .default({}),
    testData: z
      .object({
        name: z.string().trim().min(1).max(80),
        data: z.json().optional(),
      })
      .strict()
      .nullable()
      .default(null),
    /** Customer worker pool whose workers run this environment's jobs. Null: hosted workers. */
    workerPool: workerPool.nullable().default(null),
  })
  .strict()
  .refine(
    (e) => !Object.keys(e.secrets).some((k) => k in e.variables),
    'A name cannot be both a variable and a secret',
  )
export type EnvironmentInput = z.infer<typeof environmentInput>

/** One immutable revision of an environment. */
export type EnvironmentRevision = EnvironmentInput & { revision: number; created: number }
/** An environment with its current revision. */
export type CloudEnvironment = EnvironmentRevision & { id: string }

/** Where a run will go, shown before it starts. Lists secret names and references, never values. */
export type ResolvedDestination = {
  timeZone?: string
  environment: string
  name: string
  revision: number
  /** True when this is the environment's current revision. */
  current: boolean
  baseUrl: string
  /** The base URL's host plus the allowed hosts. Everything else is blocked. */
  allowedHosts: string[]
  variables: string[]
  secrets: { name: string; ref: string; resolved: 'at execution' }[]
  testData: string | null
  /** The worker pool that runs it; null for hosted workers. */
  workerPool: string | null
}

/** A worker token as listed. The value is returned once, when it is created, and never again. */
export type WorkerToken = {
  id: string
  name: string
  pool: string
  /** The value's first characters, to tell tokens apart. */
  prefix: string
  created: number
  lastUsed: number | null
  revoked: number | null
}

// Cloud runs (#21). A run groups one or more items, one per test execution; each item has one or
// more attempts (dispatch retries, later reruns of the item link through `sourceItemId`).

/** Attempt states. A run's and an item's status use the same states. */
export const runStates = [
  'queued',
  'running',
  'passed',
  'failed',
  'cancelled',
  'infrastructure_error',
  'interrupted',
] as const
export type RunState = (typeof runStates)[number]

/** Item states selected-failure runs re-run. */
export const failedStates: readonly RunState[] = ['failed', 'infrastructure_error', 'interrupted']

/** What a run covers: one test, a suite, or failures selected from an earlier run. */
export type RunScope =
  | { kind: 'test' }
  | { kind: 'suite'; suiteId: string; name: string }
  | { kind: 'failures'; runId: string }
  | {
      kind: 'rerun'
      runId: string
      /** Original: the versions the earlier run executed. Latest: each test's latest version. */
      version: 'original' | 'latest'
      /** Original: the earlier run's environment revision (or target). Other: chosen explicitly. */
      environment: 'original' | 'other'
    }

/** Start (or preview) a run: exactly one of `testId`, `suiteId` and `failures`. */
export type RunRequest = {
  testId?: string
  caseIds?: string[]
  version?: number
  suiteId?: string
  /** Re-run the failed, infrastructure-error and interrupted items of a run (or the listed ones)
   * at their versions. Without an environment or target, the earlier run's destination is used. */
  failures?: { runId: string; itemIds?: string[] }
  /** Run tests of a finished run again (default: all), pinned to their original inputs: the same
   * versions and, without an environment or target, the same environment revision. */
  rerun?: { runId: string; itemIds?: string[]; version?: 'original' | 'latest'; today?: boolean }
  environment?: { id: string; revision?: number }
  target?: {
    timeZone?: string
    baseUrl: string
    variables?: Record<string, string>
    allowedHosts?: string[]
  }
  /** Maximum attempts of this run's environment allowed to run in parallel. */
  concurrency?: number
  /** Approve redacted response body excerpts. Reruns and failures keep the earlier run's approval
   * unless this is given; null approves none. */
  bodyExcerpts?: BodyExcerpts | null
}

/** Live step progress of a running attempt: one entry per step reached so far. */
export type AttemptProgress = {
  steps: { step?: string; status: 'running' | 'passed' | 'failed' | 'skipped' | 'interrupted' }[]
}

export type CloudAttempt = {
  id: string
  itemId: string
  number: number
  dispatch: number
  state: RunState
  testVersion: number
  runnerVersion: string | null
  worker: string | null
  error: string | null
  result: {
    duration: number
    requests: number
    steps: (StepOutcome & { step?: string })[]
  } | null
  progress: AttemptProgress | null
  created: number
  stepStarted: number | null
  finished: number | null
  /** When a cancel was requested while it ran; it stops before its next step. */
  cancelRequested: number | null
}

export type CloudRunItem = {
  caseInfo?: CaseInfo
  id: string
  position: number
  testId: string
  name: string
  version: number
  /** The item of an earlier run this one re-runs. */
  sourceItemId: string | null
  /** The attempt it re-runs (the source item's latest when queued) and that attempt's runner. */
  sourceAttemptId: string | null
  requestedRunner: string | null
  /** Rerun items: inputs that differ from the source attempt. Names only, never values. */
  changes?: InputChange[]
  /** State of the latest attempt. */
  status: RunState
  /** Queued jobs ahead of this item's queued attempt in its environment. */
  queueAhead?: number
  steps: { id: string; action: string; target: string }[]
  attempts: CloudAttempt[]
}

/** The webhook push or pull request that queued a run (GitHub or Azure DevOps integrations). */
export type CloudRunSource = {
  integrationId: string | null
  provider: 'github' | 'azure_devops'
  repo: string
  branch: string | null
  commitSha: string | null
  prNumber: number | null
  actor: string | null
  commitMessage: string | null
  /** The commit, pull request or push to link to. */
  commitUrl: string | null
}

export type CloudRunSummary = {
  id: string
  scope: RunScope
  sourceRunId: string | null
  /** The push or pull request that queued it; null for runs started by hand or through the API. */
  source: CloudRunSource | null
  environmentId: string | null
  environmentRevision: number | null
  environmentName: string | null
  /** The worker pool its jobs were queued for; null for hosted workers. */
  workerPool: string | null
  baseUrl: string
  /** Detailed evidence is uploaded even when the run passes. */
  diagnostic: boolean
  /** Response body excerpts approved for the run; null: none. */
  bodyExcerpts: BodyExcerpts | null
  created: number
  status: RunState
  /** Items per status. */
  counts: Partial<Record<RunState, number>>
  total: number
  /** Test names, in run order. */
  tests: string[]
}

export type CloudRun = Omit<CloudRunSummary, 'baseUrl' | 'tests'> & {
  /** Variable names only; values never leave the service. */
  target: { timeZone?: string; baseUrl: string; allowedHosts?: string[]; variables: string[] }
  items: CloudRunItem[]
  /** Every attempt of every item, in item order. */
  attempts: (CloudAttempt & { testId: string })[]
}

/** What starting a run would do. Nothing is queued. */
export type RunPreview = {
  scope: RunScope
  items: {
    caseInfo?: CaseInfo
    testId: string
    name: string
    version: number
    latest: number
    pinned: boolean
    /** Reruns: inputs that would differ from the original attempt. Secret values are compared
     * when the rerun executes, so secret changes are not known yet. */
    changes?: InputChange[]
    /** Reruns: the runner the original attempt ran with. */
    requestedRunner?: string | null
  }[]
  /** The browser workers run, as last reported by a worker of this project. */
  browser: { name: 'chromium'; version: string | null; runner: string | null }
  /** The resolved environment revision, or null for an ad-hoc target. */
  environment: ResolvedDestination | null
  /** The worker pool that would run it; null for hosted workers. */
  workerPool: string | null
  target: { timeZone?: string; baseUrl: string; allowedHosts: string[]; variables: string[] }
  /** Response body excerpts the run would approve: as requested, else the earlier run's. */
  bodyExcerpts: BodyExcerpts | null
  queue: {
    /** Queued attempts of this project and environment that would start first. */
    ahead: number
    /** Attempts running now in this environment, and how many may run at once. */
    running: number
    concurrency: number
    /** Estimated queue position of the first item (1 = next). */
    position: number
  }
}

/**
 * An input of a rerun that differs from the attempt it re-runs, or between two compared attempts.
 * Variables, secret references and secrets are named only; their values never appear.
 */
export type InputChange =
  | {
      input:
        | 'version'
        | 'runner'
        | 'environment'
        | 'revision'
        | 'pool'
        | 'baseUrl'
        | 'allowedHosts'
        | 'bodyExcerpts'
      from: string
      to: string
    }
  | {
      input: 'caseInput' | 'variable' | 'secretRef' | 'secret'
      name: string
      change: 'added' | 'removed' | 'changed'
    }

/** What one attempt ran with. Variable and secret names only. */
export type AttemptInputs = {
  caseInfo?: CaseInfo
  attemptId: string
  runId: string
  itemId: string
  testId: string
  name: string
  number: number
  state: RunState
  version: number
  /** The runner that executed it, and for a rerun the runner of the attempt it re-runs. */
  runner: string | null
  requestedRunner: string | null
  sourceAttemptId: string | null
  environment: { id: string; name: string | null; revision: number } | null
  /** The worker pool it was queued for; null for hosted workers. */
  pool: string | null
  baseUrl: string
  allowedHosts: string[]
  variables: string[]
  secrets: string[]
  error: string | null
  duration: number | null
  created: number
  finished: number | null
}

/** One step's outcome in an attempt. */
export type StepOutcome = {
  status: string
  duration: number
  error?: string
  expected?: string
  actual?: string
}

/** Two attempts side by side (`GET /v1/compare?a=&b=`): inputs, what changed from a to b, and
 * per-step outcomes aligned by step ID. A step only one version has is null on the other side,
 * as is a step that did not run. */
export type AttemptComparison = {
  a: AttemptInputs
  b: AttemptInputs
  changes: InputChange[]
  steps: {
    id: string
    action: string
    target: string
    /** B's action and target when B's version edited this step; the above are A's. */
    inB?: { action: string; target: string }
    /** Set when only that side's version has this step. Otherwise a null outcome means the step
     * is in that attempt's version but did not run. */
    onlyIn?: 'a' | 'b'
    a: StepOutcome | null
    b: StepOutcome | null
  }[]
}

/** An attempt to choose for comparison (`GET /v1/compare/attempts?testId=`). */
export type AttemptChoice = {
  caseInfo?: CaseInfo
  attemptId: string
  runId: string
  number: number
  state: RunState
  version: number
  environment: string | null
  created: number
}

/** Server-sent events of `GET /v1/runs/:id/events`. Each `run` event is a full snapshot. */
export type RunEvent =
  | { event: 'run'; data: CloudRun }
  | {
      event: 'state'
      data: {
        itemId: string
        testId: string
        attemptId: string
        number: number
        state: RunState
        previous: RunState | null
      }
    }
  | { event: 'progress'; data: { itemId: string; attemptId: string; progress: AttemptProgress } }
  | { event: 'end'; data: { status: RunState } }

/**
 * Read a text/event-stream response, calling `on` for each event. Used where EventSource cannot
 * send the needed headers. Resolves when the stream ends.
 */
export async function readEvents(
  body: ReadableStream<Uint8Array>,
  on: (e: RunEvent) => void,
): Promise<void> {
  const reader = body
    .pipeThrough(new TextDecoderStream() as unknown as TransformStream<Uint8Array, string>)
    .getReader()
  let buffer = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) return
    buffer += value.replace(/\r\n?/g, '\n')
    let end
    while ((end = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, end)
      buffer = buffer.slice(end + 2)
      let event = 'message'
      const data: string[] = []
      for (const line of block.split('\n'))
        if (line.startsWith('event:')) event = line.slice(6).trim()
        else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''))
      if (data.length) on({ event, data: JSON.parse(data.join('\n')) } as RunEvent)
    }
  }
}

/**
 * A run's status from its items' statuses. While any item is queued or running the run is
 * `running` (or `queued` when nothing has started). Once all are final: `cancelled` if any was
 * cancelled, else the first of failed, infrastructure_error and interrupted present, else passed.
 */
export function runStatus(items: readonly RunState[]): RunState {
  if (!items.length) return 'queued'
  if (items.some((s) => s === 'queued' || s === 'running'))
    return items.every((s) => s === 'queued') ? 'queued' : 'running'
  for (const s of ['cancelled', 'failed', 'infrastructure_error', 'interrupted'] as const)
    if (items.includes(s)) return s
  return 'passed'
}
