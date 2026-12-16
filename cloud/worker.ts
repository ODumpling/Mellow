import type { Browser, BrowserContext } from 'playwright'
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Run } from '../src/model.ts'
import { launchBrowser, runArgs } from '../server/browser.ts'
import { execute, type Control } from '../server/engine.ts'
import { redactText } from '../server/redact.ts'
import { attemptEvidence, type Outcome } from './bundle.ts'
import { egressProxy, guardHosts } from './hostguard.ts'
import {
  envSecrets,
  fingerprintKeyWarning,
  resolveSecrets,
  type SecretProvider,
} from './secrets.ts'
import type { Job, RunTarget, WorkerBackend, WorkerPool } from './workerbackend.ts'

// A browser worker: polls its backend (cloud/workerbackend.ts) for jobs, claims one at a time,
// heartbeats while executing it and reports the outcome. It never touches the database or the
// object store itself: dbBackend (cloud/dbbackend.ts) does, or a remote backend over HTTPS.
// One Chromium per worker; every attempt gets a fresh BrowserContext (cookies, storage, cache)
// that is closed afterwards, and its own temp directory `<root>/<projectId>/<attemptId>/`,
// deleted when the attempt ends. Nothing is shared between attempts, so nothing is shared between
// projects.

/** Integration points. Every hook is optional; the defaults run the pinned environment revision
 * (or the stored target snapshot when the run has no environment). */
export type WorkerDeps = {
  /** Where and with which values a job runs. Default: the target snapshot stored with the run.
   * Resolve environment revisions and secrets here; values are never written back to the queue. */
  resolveTarget(job: Job): RunTarget | Promise<RunTarget>
  /** Prepares each fresh context before its first page opens, e.g. fixtures or extra routing. */
  prepareContext?(context: BrowserContext, job: Job, target: RunTarget): Promise<void>
  /** Called on every progress change of the attempt (status, step started or finished). */
  progress?(job: Job, run: Run): void
  /** Called after execution with the attempt's temp directory (screenshots, report.json) and its
   * outcome, after the evidence upload and before the outcome is recorded and the directory
   * deleted. Errors are logged and do not change the outcome. */
  collect?(job: Job, run: Run, dir: string, outcome: Outcome): Promise<void>
}

export type WorkerOptions = {
  /** Where jobs come from and outcomes go: dbBackend (cloud/dbbackend.ts) or a remote one. */
  backend: WorkerBackend
  /** Unique worker name, recorded on claimed attempts. */
  name?: string
  /** Temp root shared by this host's workers. Default MELLOW_WORKER_TMP or <tmp>/mellow-worker. */
  root?: string
  /** Idle poll interval. Default 1 s. */
  pollMs?: number
  /** Heartbeat interval. Default the backend's preference, else a third of its lease. */
  heartbeatMs?: number
  /** Hard cap of one evidence bundle in bytes. Default 10 MB. */
  evidenceMaxBytes?: number
  deps?: Partial<WorkerDeps>
  /** Claim only this customer pool's jobs. Default: hosted, jobs without a pool. */
  pool?: WorkerPool
}

const version = JSON.parse(readFileSync(join(import.meta.dirname, '../package.json'), 'utf8'))
  .version as string
export const defaultRoot = () =>
  resolve(process.env.MELLOW_WORKER_TMP || join(tmpdir(), 'mellow-worker'))

/** Fails every request, navigation and WebSocket to a host outside the list (see hostguard.ts). */
export const restrictHosts = (context: BrowserContext, hosts: string[]) =>
  guardHosts(context, hosts)

/**
 * Default target resolution. Runs against an environment load the pinned revision and resolve its
 * secret references here, on the worker, at execution time. Values never go back to the queue;
 * fingerprints let a later attempt tell that a secret changed.
 */
export async function resolveJobTarget(
  backend: Pick<WorkerBackend, 'loadRevision'>,
  job: Job,
  secrets: SecretProvider = envSecrets(job.projectId),
): Promise<RunTarget> {
  if (!job.environmentId || job.environmentRevision == null) return job.target
  const snapshot = await backend.loadRevision(job)
  const resolved = Object.keys(snapshot.secretRefs).length
    ? await resolveSecrets(snapshot, secrets)
    : { values: {}, fingerprints: {} }
  return {
    baseUrl: snapshot.baseUrl,
    ...(snapshot.timeZone && { timeZone: snapshot.timeZone }),
    variables: { ...snapshot.variables, ...resolved.values },
    allowedHosts: snapshot.allowedHosts,
    secretFingerprints: resolved.fingerprints,
  }
}

/** Compact per-step outcome stored on the attempt. */
export function summary(run: Run) {
  return {
    ...(run.caseInfo && { caseInfo: run.caseInfo }),
    duration: run.duration,
    requests: run.requests.length,
    ...(run.truncated ? { truncated: true } : {}),
    steps: run.frames.map((f) => ({
      step: f.step,
      status: f.skipped ? 'skipped' : f.error ? 'failed' : f.interrupted ? 'interrupted' : 'passed',
      duration: f.end - f.start,
      ...(f.error ? { error: f.error } : {}),
      ...(f.expected !== undefined ? { expected: f.expected, actual: f.actual } : {}),
      ...(f.matches !== undefined ? { matches: f.matches } : {}),
    })),
  }
}

/** Live step progress stored on a running attempt (see AttemptProgress in src/cloud.ts). */
export const progressOf = (run: Run) => ({
  steps: run.frames.map((f) => ({
    step: f.step,
    status: f.skipped
      ? 'skipped'
      : !f.end
        ? 'running'
        : f.error
          ? 'failed'
          : f.interrupted
            ? 'interrupted'
            : 'passed',
  })),
})

/**
 * Writes progress to the attempt at most every `ms`, always ending with the latest. Each write
 * notifies run event listeners (see the attempts_notify trigger).
 */
function progressWriter(backend: WorkerBackend, job: Job, ms = 150) {
  let latest: string | undefined
  let written: string | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let chain = Promise.resolve()
  const write = () => {
    timer = undefined
    const next = latest
    if (next === undefined || next === written) return
    written = next
    chain = chain.then(() => backend.progress(job, JSON.parse(next)).catch(() => {}))
  }
  return {
    push(run: Run) {
      latest = JSON.stringify(progressOf(run))
      timer ??= setTimeout(write, ms)
    },
    async flush() {
      clearTimeout(timer)
      write()
      await chain
    },
  }
}

/** Unknown temp directories older than this are removed by the sweep. Default 24 h. */
export const sweepAgeMs = 24 * 60 * 60 * 1000
/** How often an idle worker sweeps its temp root. */
export const sweepEveryMs = 60_000

/**
 * Recovery sweep: delete attempt temp directories under `root` whose attempt the backend knows
 * and is no longer running (finished, or interrupted by the reaper). Directories of running
 * attempts belong to live workers and stay. Directories of attempts the backend does not know
 * may belong to another cloud instance sharing the temp root (another database), so they are only
 * removed once untouched for `maxAgeMs`.
 */
export async function sweep(
  backend: Pick<WorkerBackend, 'states'>,
  root: string,
  maxAgeMs = sweepAgeMs,
) {
  const dirs: { attempt: string; path: string }[] = []
  for (const project of readdirSync(root, { withFileTypes: true }))
    if (project.isDirectory())
      for (const attempt of readdirSync(join(root, project.name)))
        dirs.push({ attempt, path: join(root, project.name, attempt) })
  const states = await backend.states(dirs.map((d) => d.attempt))
  const now = Date.now()
  for (const d of dirs) {
    const state = states.get(d.attempt)
    if (state === 'running') continue
    if (!state) {
      const touched = statSync(d.path, { throwIfNoEntry: false })?.mtimeMs
      if (touched === undefined || now - touched < maxAgeMs) continue
    }
    rmSync(d.path, { recursive: true, force: true, maxRetries: 3 })
  }
  for (const project of readdirSync(root))
    try {
      rmdirSync(join(root, project)) // only when empty
    } catch {}
}

export function startWorker(options: WorkerOptions) {
  const { backend } = options
  const name =
    options.name ?? hostname() + '-' + process.pid + '-' + Math.random().toString(36).slice(2, 6)
  const root = options.root ?? defaultRoot()
  const pollMs = options.pollMs ?? 1000
  const heartbeatMs =
    options.heartbeatMs ?? backend.heartbeatMs ?? Math.max(50, Math.floor(backend.leaseMs / 3))
  const deps: WorkerDeps = {
    resolveTarget: (job) => resolveJobTarget(backend, job),
    ...options.deps,
  }
  let browser: Browser | undefined
  let stopping = false
  let current: { job: Job; ctrl: Control } | undefined
  // Run notifications tell a running attempt promptly that a cancel was requested.
  const notifications = backend.notifications?.()
  let wake = () => {}
  const nap = (ms: number) =>
    new Promise<void>((done) => {
      const t = setTimeout(done, ms)
      wake = () => (clearTimeout(t), done())
    })

  /** Build the attempt's evidence bundle when its outcome calls for one and hand it over. */
  async function upload(job: Job, run: Run, dir: string, outcome: Outcome) {
    if (!backend.uploadEvidence) return
    const evidence = attemptEvidence(run, dir, outcome, job.diagnostic, options.evidenceMaxBytes)
    if (evidence) await backend.uploadEvidence(job, evidence)
  }

  async function attempt(job: Job, b: Browser, claimedAt: number) {
    const dir = join(root, job.projectId, job.attemptId)
    mkdirSync(dir, { recursive: true })
    const ctrl: Control = { shared: b }
    current = { job, ctrl }
    let started = false
    let lost = false
    let proxy: Awaited<ReturnType<typeof egressProxy>> | undefined
    // A cancel was requested (cloud/cancel.ts): stop before the next step and close the context.
    let cancelled = false
    let checking: Promise<boolean> | undefined
    const cancel = () => {
      if (cancelled || lost) return
      cancelled = ctrl.cancel = true
      void ctrl.context?.close().catch(() => {})
    }
    const checkCancel = () =>
      (checking ??= backend
        .cancelRequested(job)
        .then(
          (requested) => {
            if (requested) cancel()
            return requested
          },
          () => false,
        )
        .finally(() => (checking = undefined)))
    const unsubscribe = notifications?.subscribe(job.runId, () => void checkCancel())
    const giveUp = () => {
      if (lost) return
      lost = ctrl.cancel = true
      void ctrl.context?.close().catch(() => {})
    }
    // The lease runs from the send time of the claim or of the last heartbeat the cloud answered.
    // When it ends without a renewal (the cloud is unreachable) the reaper may interrupt the
    // attempt, so the worker stops executing it then.
    let heldAt = claimedAt
    let deadline: ReturnType<typeof setTimeout> | undefined
    const arm = () => {
      clearTimeout(deadline)
      deadline = setTimeout(giveUp, Math.max(0, heldAt + backend.leaseMs - Date.now()))
    }
    arm()
    const beat = setInterval(() => {
      if (lost) return
      const sent = Date.now()
      backend.heartbeat(job, name).then(
        ({ held, cancelRequested }) => {
          if (lost) return
          if (!held) return giveUp() // the reaper interrupted this attempt
          heldAt = Math.max(heldAt, sent)
          arm()
          // A backend that reports cancels with the heartbeat saves a cancelRequested() call.
          void (cancelRequested === undefined ? checkCancel() : cancelRequested && cancel())
        },
        () => {},
      )
    }, heartbeatMs)
    try {
      await checkCancel()
      const definition = await backend.loadTest(job)
      if (!definition) throw Error('Version ' + job.version + ' of this test no longer exists')
      if (definition.cases) throw Error('Case definition was not expanded before queueing')
      const target = await deps.resolveTarget(job)
      if (target.secretFingerprints && Object.keys(target.secretFingerprints).length)
        await backend.fingerprints(job, target.secretFingerprints)
      // Routing misses redirect hops; the proxy sees every connection the context opens.
      if (target.allowedHosts) {
        proxy = await egressProxy(target.allowedHosts)
        ctrl.contextOptions = { proxy: { server: proxy.server } }
      }
      const run: Run = {
        id: job.attemptId,
        ...(job.caseInfo && { caseInfo: job.caseInfo }),
        test: { ...definition, id: job.testId, version: definition.revision, updated: Date.now() },
        published: job.version,
        env: {
          id: job.environmentKey,
          name: job.environmentKey,
          url: target.baseUrl,
          timeZone: target.timeZone ?? 'UTC',
        },
        status: 'Queued',
        created: Date.now(),
        duration: 0,
        frames: [],
        requests: [],
      }
      Object.assign(ctrl, {
        variables: target.variables,
        // Approved for the run by a tester (POST /v1/runs bodyExcerpts); off otherwise.
        ...(job.bodyExcerpts ? { bodyExcerpts: job.bodyExcerpts } : {}),
        // Resolved secrets (the fingerprinted variables) are redacted from all evidence.
        secrets: Object.keys(target.secretFingerprints ?? {}).flatMap(
          (n) => target.variables?.[n] ?? [],
        ),
        async prepare(context: BrowserContext) {
          if (target.allowedHosts) await restrictHosts(context, target.allowedHosts)
          await deps.prepareContext?.(context, job, target)
        },
        async beforeStep() {
          // Every step boundary checks for a cancel request, so none starts after one.
          if (await checkCancel()) return
          if (started) return
          if (await backend.stepStarted(job, name)) return void (started = true)
          if ((await checkCancel()) || lost) return
          // The lease expired or the reaper already interrupted this attempt (a retry may be
          // running): stop as for a lost lease, executing nothing and recording no outcome.
          lost = ctrl.cancel = true
          void ctrl.context?.close().catch(() => {})
        },
      } satisfies Control)
      const live = progressWriter(backend, job)
      await execute(run, ctrl, dir, () => {
        live.push(run)
        deps.progress?.(job, run)
      })
      await live.flush()
      writeFileSync(join(dir, 'report.json'), JSON.stringify(run))
      // Not started and not passed means the browser could not run it: a dispatch failure, which
      // the queue retries. A crashed browser mid-run is an infrastructure error too.
      const state = lost
        ? undefined
        : run.status === 'Passed'
          ? 'passed'
          : run.status === 'Cancelled'
            ? stopping && !cancelled
              ? undefined
              : 'cancelled'
            : !started || !b.isConnected()
              ? 'infrastructure_error'
              : 'failed'
      // Upload before recording the outcome, so a final attempt's evidence is already listed. The
      // bundle is built here, from the temp directory; the backend only stores it.
      const outcome = state ?? 'interrupted'
      await upload(job, run, dir, outcome).catch((e) => console.error('Evidence upload failed', e))
      await deps
        .collect?.(job, run, dir, outcome)
        .catch((e) => console.error('Evidence upload failed', e))
      if (lost) return
      if (!state) await backend.interrupt(job, name)
      else
        await backend.finish(job, name, state, { error: run.error ?? null, result: summary(run) })
    } catch (e) {
      if (!lost)
        await backend.finish(job, name, 'infrastructure_error', {
          error: redactText((e as Error).message, ctrl.secrets),
        })
    } finally {
      clearInterval(beat)
      clearTimeout(deadline)
      lost = true // a heartbeat answered after this must not re-arm the deadline
      unsubscribe?.()
      await proxy?.close().catch(() => {})
      current = undefined
      try {
        // Retries: Windows can hold a file of the closed browser context for a moment. A dir
        // still locked after that is left to the next sweep.
        rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
        rmdirSync(join(root, job.projectId)) // only when no other attempt of the project is here
      } catch {}
    }
  }

  async function loop() {
    let swept = 0
    // A failed sweep is logged and retried next period; it never stops the worker claiming jobs.
    const sweepNow = async () => {
      swept = Date.now()
      try {
        mkdirSync(root, { recursive: true })
        await sweep(backend, root)
      } catch (e) {
        console.error('Worker ' + name + ' could not sweep ' + root, e)
      }
    }
    while (!stopping) {
      try {
        // Recovery: temp dirs left by a crashed worker on this host expire here, at startup,
        // after reaping and periodically (other workers' reaps leave dirs too).
        if (!swept || Date.now() - swept >= sweepEveryMs) await sweepNow()
        if (await backend.reap()) await sweepNow()
        if (!browser?.isConnected())
          // WebRTC UDP would bypass the per-attempt egress proxy.
          // The managed Chromium unless MELLOW_BROWSER names another, never a host's own Chrome.
          browser = await launchBrowser(
            { args: [...runArgs, '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'] },
            { installed: false },
          )
        const claimedAt = Date.now()
        const job = await backend.claim({
          worker: name,
          runner: 'mellow/' + version + ' chromium/' + browser.version(),
          pool: options.pool,
        })
        if (job) await attempt(job, browser, claimedAt)
        else await nap(pollMs)
      } catch (e) {
        console.error('Worker ' + name, e)
        await nap(pollMs)
      }
    }
    await browser?.close().catch(() => {})
    await notifications?.close().catch(() => {})
  }

  const done = loop()
  return {
    name,
    root,
    /** The job being executed, if any. */
    current: () => current?.job,
    /** Stop claiming, interrupt the current attempt (retried if no step started) and close. */
    async stop() {
      stopping = true
      if (current) {
        current.ctrl.cancel = true
        await current.ctrl.context?.close().catch(() => {})
      }
      wake()
      await done
    },
  }
}

export type Worker = ReturnType<typeof startWorker>

let warnedKey = false

/** Start `count` workers sharing one backend. Warns once per process when secrets cannot resolve. */
export function startWorkers(count: number, options: WorkerOptions) {
  const warning = count > 0 && !warnedKey && fingerprintKeyWarning()
  if (warning) {
    warnedKey = true
    console.warn('Warning: ' + warning)
  }
  return Array.from({ length: count }, (_, i) =>
    startWorker({ ...options, name: options.name && options.name + '-' + (i + 1) }),
  )
}

/** Queue settings from the environment: CLOUD_LEASE_MS and CLOUD_ENV_CONCURRENCY. */
export function queueOptions() {
  return {
    leaseMs: Number(process.env.CLOUD_LEASE_MS) || undefined,
    concurrency: Number(process.env.CLOUD_ENV_CONCURRENCY) || undefined,
  }
}
