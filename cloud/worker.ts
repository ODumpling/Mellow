import { chromium, type Browser, type BrowserContext } from 'playwright'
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
import { execute, type Control } from '../server/engine.ts'
import type { Db } from './db.ts'
import { createQueue, type Job, type Queue, type RunTarget, type WorkerPool } from './queue.ts'
import type { Outcome } from './evidence.ts'
import { findVersion } from './routes/tests.ts'
import { loadRevision } from './environments.ts'
import { egressProxy, guardHosts } from './hostguard.ts'
import { envSecrets, resolveSecrets, type SecretProvider } from './secrets.ts'
import { cancelRequested } from './cancel.ts'
import { runNotifications } from './events.ts'

// A browser worker: polls the queue, claims one job at a time, heartbeats while executing it and
// reports the outcome. One Chromium per worker; every attempt gets a fresh BrowserContext (cookies,
// storage, cache) that is closed afterwards, and its own temp directory
// `<root>/<projectId>/<attemptId>/`, deleted when the attempt ends. Nothing is shared between
// attempts, so nothing is shared between projects.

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
   * outcome, before the outcome is recorded and the directory deleted: the evidence upload
   * (cloud/evidence.ts). Errors are logged and do not change the outcome. */
  collect?(job: Job, run: Run, dir: string, outcome: Outcome): Promise<void>
}

export type WorkerOptions = {
  db: Db
  queue: Queue
  /** Unique worker name, recorded on claimed attempts. */
  name?: string
  /** Temp root shared by this host's workers. Default MELLOW_WORKER_TMP or <tmp>/mellow-worker. */
  root?: string
  /** Idle poll interval. Default 1 s. */
  pollMs?: number
  /** Heartbeat interval. Default a third of the queue lease. */
  heartbeatMs?: number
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
  db: Db,
  job: Job,
  secrets: SecretProvider = envSecrets(job.projectId),
): Promise<RunTarget> {
  if (!job.environmentId || job.environmentRevision == null) return job.target
  const snapshot = await loadRevision(db, job.projectId, job.environmentId, job.environmentRevision)
  const resolved = Object.keys(snapshot.secretRefs).length
    ? await resolveSecrets(snapshot, secrets)
    : { values: {}, fingerprints: {} }
  return {
    baseUrl: snapshot.baseUrl,
    variables: { ...snapshot.variables, ...resolved.values },
    allowedHosts: snapshot.allowedHosts,
    secretFingerprints: resolved.fingerprints,
  }
}

/** Compact per-step outcome stored on the attempt. */
export function summary(run: Run) {
  return {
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
function progressWriter(queue: Queue, attemptId: string, ms = 150) {
  let latest: string | undefined
  let written: string | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let chain = Promise.resolve()
  const write = () => {
    timer = undefined
    const next = latest
    if (next === undefined || next === written) return
    written = next
    chain = chain.then(() => queue.progress(attemptId, JSON.parse(next)).catch(() => {}))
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
 * Recovery sweep: delete attempt temp directories under `root` whose attempt this database knows
 * and is no longer running (finished, or interrupted by the reaper). Directories of running
 * attempts belong to live workers and stay. Directories of attempts this database does not know
 * may belong to another cloud instance sharing the temp root (another database), so they are only
 * removed once untouched for `maxAgeMs`.
 */
export async function sweep(queue: Queue, root: string, maxAgeMs = sweepAgeMs) {
  const dirs: { attempt: string; path: string }[] = []
  for (const project of readdirSync(root, { withFileTypes: true }))
    if (project.isDirectory())
      for (const attempt of readdirSync(join(root, project.name)))
        dirs.push({ attempt, path: join(root, project.name, attempt) })
  const states = await queue.states(dirs.map((d) => d.attempt))
  const now = Date.now()
  for (const d of dirs) {
    const state = states.get(d.attempt)
    if (state === 'running') continue
    if (!state) {
      const touched = statSync(d.path, { throwIfNoEntry: false })?.mtimeMs
      if (touched === undefined || now - touched < maxAgeMs) continue
    }
    rmSync(d.path, { recursive: true, force: true })
  }
  for (const project of readdirSync(root))
    try {
      rmdirSync(join(root, project)) // only when empty
    } catch {}
}

export function startWorker(options: WorkerOptions) {
  const { db, queue } = options
  const name =
    options.name ?? hostname() + '-' + process.pid + '-' + Math.random().toString(36).slice(2, 6)
  const root = options.root ?? defaultRoot()
  const pollMs = options.pollMs ?? 1000
  const heartbeatMs = options.heartbeatMs ?? Math.max(50, Math.floor(queue.leaseMs / 3))
  const deps: WorkerDeps = { resolveTarget: (job) => resolveJobTarget(db, job), ...options.deps }
  let browser: Browser | undefined
  let stopping = false
  let current: { job: Job; ctrl: Control } | undefined
  // Run notifications tell a running attempt promptly that a cancel was requested.
  const notifications = runNotifications(db)
  let wake = () => {}
  const nap = (ms: number) =>
    new Promise<void>((done) => {
      const t = setTimeout(done, ms)
      wake = () => (clearTimeout(t), done())
    })

  async function attempt(job: Job, b: Browser) {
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
    const checkCancel = () =>
      (checking ??= cancelRequested(db, job.attemptId)
        .then(
          (requested) => {
            if (requested && !cancelled && !lost) {
              cancelled = ctrl.cancel = true
              void ctrl.context?.close().catch(() => {})
            }
            return requested
          },
          () => false,
        )
        .finally(() => (checking = undefined)))
    const unsubscribe = notifications.subscribe(job.runId, () => void checkCancel())
    const beat = setInterval(() => {
      queue.heartbeat(job.id, name).then(
        (held) => {
          if (held) return void checkCancel()
          if (lost) return
          // The reaper interrupted this attempt: stop executing it.
          lost = ctrl.cancel = true
          void ctrl.context?.close().catch(() => {})
        },
        () => {},
      )
    }, heartbeatMs)
    try {
      await checkCancel()
      const definition = await findVersion(db, job.projectId, job.testId, job.version)
      if (!definition) throw Error('Version ' + job.version + ' of this test no longer exists')
      const target = await deps.resolveTarget(job)
      if (target.secretFingerprints && Object.keys(target.secretFingerprints).length)
        await queue.fingerprints(job.attemptId, target.secretFingerprints)
      // Routing misses redirect hops; the proxy sees every connection the context opens.
      if (target.allowedHosts) {
        proxy = await egressProxy(target.allowedHosts)
        ctrl.contextOptions = { proxy: { server: proxy.server } }
      }
      const run: Run = {
        id: job.attemptId,
        test: { ...definition, id: job.testId, version: definition.revision, updated: Date.now() },
        published: job.version,
        env: { id: job.environmentKey, name: job.environmentKey, url: target.baseUrl },
        status: 'Queued',
        created: Date.now(),
        duration: 0,
        frames: [],
        requests: [],
      }
      Object.assign(ctrl, {
        variables: target.variables,
        async prepare(context: BrowserContext) {
          if (target.allowedHosts) await restrictHosts(context, target.allowedHosts)
          await deps.prepareContext?.(context, job, target)
        },
        async beforeStep() {
          // Every step boundary checks for a cancel request, so none starts after one.
          if (await checkCancel()) return
          if (started) return
          if (await queue.stepStarted(job, name)) return void (started = true)
          if ((await checkCancel()) || lost) return
          // The lease expired or the reaper already interrupted this attempt (a retry may be
          // running): stop as for a lost lease, executing nothing and recording no outcome.
          lost = ctrl.cancel = true
          void ctrl.context?.close().catch(() => {})
        },
      } satisfies Control)
      const live = progressWriter(queue, job.attemptId)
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
      // Upload before recording the outcome, so a final attempt's evidence is already listed.
      await deps
        .collect?.(job, run, dir, state ?? 'interrupted')
        .catch((e) => console.error('Evidence upload failed', e))
      if (lost) return
      if (!state) await queue.interrupt(job, name)
      else await queue.finish(job, name, state, { error: run.error ?? null, result: summary(run) })
    } catch (e) {
      if (!lost)
        await queue.finish(job, name, 'infrastructure_error', { error: (e as Error).message })
    } finally {
      clearInterval(beat)
      unsubscribe()
      await proxy?.close().catch(() => {})
      current = undefined
      rmSync(dir, { recursive: true, force: true })
      try {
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
        await sweep(queue, root)
      } catch (e) {
        console.error('Worker ' + name + ' could not sweep ' + root, e)
      }
    }
    while (!stopping) {
      try {
        // Recovery: temp dirs left by a crashed worker on this host expire here, at startup,
        // after reaping and periodically (other workers' reaps leave dirs too).
        if (!swept || Date.now() - swept >= sweepEveryMs) await sweepNow()
        if (await queue.reap()) await sweepNow()
        if (!browser?.isConnected())
          // WebRTC UDP would bypass the per-attempt egress proxy.
          browser = await chromium.launch({
            args: ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp'],
          })
        const job = await queue.claim(
          name,
          'mellow/' + version + ' chromium/' + browser.version(),
          options.pool,
        )
        if (job) await attempt(job, browser)
        else await nap(pollMs)
      } catch (e) {
        console.error('Worker ' + name, e)
        await nap(pollMs)
      }
    }
    await browser?.close().catch(() => {})
    await notifications.close().catch(() => {})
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

/** Start `count` workers sharing one queue. */
export function startWorkers(count: number, options: WorkerOptions) {
  return Array.from({ length: count }, (_, i) =>
    startWorker({ ...options, name: options.name && options.name + '-' + (i + 1) }),
  )
}

// Standalone: `npm run cloud:worker` runs CLOUD_WORKERS (default 1) workers against DATABASE_URL.
if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const { openDb } = await import('./db.ts')
  const { migrate } = await import('./migrate.ts')
  const { evidenceCollector, evidenceOptions } = await import('./evidence.ts')
  const { storeFromEnv, storageDir } = await import('./storage.ts')
  const databaseUrl = process.env.DATABASE_URL || undefined
  const db = await openDb({
    url: databaseUrl,
    dataDir: databaseUrl ? undefined : resolve(process.env.MELLOW_CLOUD_DATA || '.mellow-cloud'),
  })
  await migrate(db)
  // Evidence goes to the same store as the API's: S3, or a CLOUD_STORAGE_DIR both can reach.
  const store = storeFromEnv(storageDir())
  const workers = startWorkers(Number(process.env.CLOUD_WORKERS || 1), {
    db,
    queue: createQueue(db, queueOptions()),
    deps: { collect: evidenceCollector({ db, store, ...evidenceOptions() }) },
  })
  console.log('Mellow cloud workers: ' + workers.map((w) => w.name).join(', '))
  for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.once(signal, async () => {
      await Promise.all(workers.map((w) => w.stop()))
      await db.close()
      process.exit(0)
    })
}

/** Queue settings from the environment: CLOUD_LEASE_MS and CLOUD_ENV_CONCURRENCY. */
export function queueOptions() {
  return {
    leaseMs: Number(process.env.CLOUD_LEASE_MS) || undefined,
    concurrency: Number(process.env.CLOUD_ENV_CONCURRENCY) || undefined,
  }
}
