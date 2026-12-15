import type { AttemptState } from './attempts.ts'
import type {
  EnvironmentSnapshot,
  FinishState,
  HeartbeatResult,
  Job,
  WorkerBackend,
  WorkerPool,
} from './workerbackend.ts'
import type { Version } from '../src/publishing.ts'

// The worker backend of a customer-hosted worker (#41): every call goes over HTTPS to the worker
// API (cloud/routes/worker.ts) with a worker token. It holds no database or storage credentials
// and imports nothing that does. The cloud reaps expired leases, so reap() does nothing, and
// there are no run notifications: a cancel request arrives with the next heartbeat, which is
// therefore more frequent than a hosted worker's.
//
// Requests time out and transient failures (network errors, timeouts, 429 and 5xx) are retried
// with backoff, except claim (a lost reply leaves the job claimed until its lease expires, then it
// is dispatched again) and heartbeat (the next beat is the retry). A call that still fails throws;
// it never reads as a lost job, so a network blip cannot finish or interrupt an attempt.

export type RemoteBackendOptions = {
  /** Origin of the cloud API, e.g. `https://mellow.example.com`. */
  url: string
  /** A worker token (`mlwk_…`) for the pool. */
  token: string
  /** Per-request timeout. Default 15 s. */
  timeoutMs?: number
  /** Timeout of an evidence upload. Default 120 s. */
  uploadTimeoutMs?: number
  /** Waits before each retry of a transient failure. Default 0.25 s, 1 s, 3 s. */
  retryDelays?: number[]
  /** For tests: the fetch to send requests with. */
  fetch?: typeof fetch
}

export type RemoteBackend = WorkerBackend & {
  /** The token's project and pool. */
  readonly scope: WorkerPool
  /** The cloud's evidence cap; bundles are built to fit it. */
  readonly evidenceMaxBytes: number
}

/** A request the worker API refused. */
export class RemoteError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

const transient = (status: number) => status === 429 || status >= 500

/** The API origin from MELLOW_API_URL: https, or http to a loopback host only (local testing). */
export function apiUrl(raw: string | undefined) {
  if (!raw) throw Error('Set MELLOW_API_URL to the cloud API, e.g. https://mellow.example.com')
  const url = new URL(raw)
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const loopback = host === 'localhost' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))
    throw Error('MELLOW_API_URL must use https (http only for localhost)')
  return url.origin + url.pathname.replace(/\/+$/, '')
}

/** Connect to the worker API: checks the token and adopts the cloud's lease and evidence cap. */
export async function remoteBackend(options: RemoteBackendOptions): Promise<RemoteBackend> {
  const base = apiUrl(options.url) + '/v1/worker'
  const send = options.fetch ?? fetch
  const timeoutMs = options.timeoutMs ?? 15_000
  const delays = options.retryDelays ?? [250, 1000, 3000]
  // A backend is shared by a host's workers; the API checks every attempt against the worker that
  // claimed it, so remember who did. Entries of attempts that ended without a finish (lost lease)
  // are dropped oldest first.
  const owners = new Map<string, string>()
  const owner = (job: Job) => owners.get(job.attemptId) ?? ''

  async function call<T>(
    method: string,
    path: string,
    init: { worker?: string; body?: unknown; retry?: boolean; timeout?: number } = {},
  ): Promise<{ status: number; body: T }> {
    const headers: Record<string, string> = { authorization: 'Bearer ' + options.token }
    if (init.worker) headers['mellow-worker'] = init.worker
    if (init.body !== undefined) headers['content-type'] = 'application/json'
    const body = init.body === undefined ? undefined : JSON.stringify(init.body)
    for (let attempt = 0; ; attempt++) {
      const last = init.retry === false || attempt >= delays.length
      let res: Response
      try {
        res = await send(base + path, {
          method,
          headers,
          body,
          signal: AbortSignal.timeout(init.timeout ?? timeoutMs),
        })
      } catch (e) {
        if (last) throw Error('Cloud API unreachable: ' + (e as Error).message)
        await new Promise((done) => setTimeout(done, delays[attempt]))
        continue
      }
      if (transient(res.status) && !last) {
        await res.body?.cancel()
        await new Promise((done) => setTimeout(done, delays[attempt]))
        continue
      }
      let data: unknown
      try {
        data = await res.json()
      } catch (e) {
        // A success whose body was cut off is a transport failure, never an empty answer.
        if (res.ok) {
          if (last) throw Error('Cloud API unreachable: ' + (e as Error).message)
          await new Promise((done) => setTimeout(done, delays[attempt]))
          continue
        }
        data = {}
      }
      if (res.ok || res.status === 404 || res.status === 409)
        return { status: res.status, body: data as T }
      throw new RemoteError(
        res.status,
        res.status === 401
          ? 'The cloud refused the worker token (revoked or unknown)'
          : (data as { message?: string }).message || 'Cloud API error ' + res.status,
      )
    }
  }
  /** A request that must succeed; 404 (attempt not found) and 409 throw too. */
  async function ok<T>(...args: Parameters<typeof call>) {
    const res = await call<T>(...args)
    if (res.status >= 400)
      throw new RemoteError(res.status, (res.body as { message?: string }).message || 'Not found')
    return res.body
  }
  const attempt = (job: Job, op: string) => '/attempts/' + job.attemptId + '/' + op

  const info = await ok<WorkerPool & { leaseMs: number; evidenceMaxBytes: number }>('GET', '/')
  return {
    scope: { project: info.project, pool: info.pool },
    evidenceMaxBytes: info.evidenceMaxBytes,
    leaseMs: info.leaseMs,
    // Cancel requests arrive only with heartbeats: beat often enough to stop promptly.
    heartbeatMs: Math.max(50, Math.min(2000, Math.floor(info.leaseMs / 3))),

    async claim({ worker, runner }) {
      const { job } = await ok<{ job: Job | null }>('POST', '/claim', {
        worker,
        body: { runner },
        retry: false,
      })
      if (!job) return undefined
      owners.set(job.attemptId, worker)
      if (owners.size > 1000) owners.delete(owners.keys().next().value!)
      return job
    },
    async heartbeat(job, worker): Promise<HeartbeatResult> {
      const res = await call<HeartbeatResult>('POST', attempt(job, 'heartbeat'), {
        worker,
        retry: false,
      })
      return res.status === 404 ? { held: false } : res.body
    },
    async stepStarted(job, worker) {
      const res = await call<{ started: boolean }>('POST', attempt(job, 'step-started'), { worker })
      return res.status === 200 && res.body.started
    },
    async progress(job, progress) {
      await call('POST', attempt(job, 'progress'), { worker: owner(job), body: progress })
    },
    async fingerprints(job, fingerprints) {
      await ok('POST', attempt(job, 'fingerprints'), { worker: owner(job), body: fingerprints })
    },
    async finish(job, worker, state: FinishState, fields = {}) {
      const res = await call<{ finished: boolean }>('POST', attempt(job, 'finish'), {
        worker,
        body: { state, ...fields },
      })
      owners.delete(job.attemptId)
      return res.status === 200 && res.body.finished
    },
    async interrupt(job, worker, error) {
      const res = await call<{ interrupted: boolean }>('POST', attempt(job, 'interrupt'), {
        worker,
        body: error === undefined ? {} : { error },
      })
      owners.delete(job.attemptId)
      return res.status === 200 && res.body.interrupted
    },
    // The cloud reaps expired leases (startCloud's reaper).
    reap: async () => 0,
    async states(attemptIds) {
      const states = new Map<string, AttemptState>()
      for (let i = 0; i < attemptIds.length; i += 1000) {
        const res = await ok<{ states: Record<string, AttemptState> }>('POST', '/states', {
          body: { attemptIds: attemptIds.slice(i, i + 1000) },
        })
        for (const [id, state] of Object.entries(res.states)) states.set(id, state)
      }
      return states
    },
    async cancelRequested(job) {
      const res = await call<{ requested: boolean }>('GET', attempt(job, 'cancel'), {
        worker: owner(job),
      })
      return res.status === 200 && res.body.requested
    },
    async loadTest(job) {
      const res = await ok<{ version: Version | null }>('GET', attempt(job, 'test'), {
        worker: owner(job),
      })
      return res.version ?? undefined
    },
    loadRevision: (job) =>
      ok<EnvironmentSnapshot>('GET', attempt(job, 'revision'), { worker: owner(job) }),
    async uploadEvidence(job, upload) {
      const res = await call<{ message?: string }>('PUT', attempt(job, 'evidence'), {
        worker: owner(job),
        timeout: options.uploadTimeoutMs ?? 120_000,
        body: {
          reason: upload.reason,
          index: upload.index,
          omitted: upload.omitted,
          rawBytes: upload.rawBytes,
          objects: upload.objects.map((o) => ({ ...o, body: o.body.toString('base64') })),
        },
      })
      // 409: already stored, by an earlier try whose reply was lost.
      if (res.status === 404) throw new RemoteError(404, res.body.message || 'Attempt not found')
    },
  }
}
