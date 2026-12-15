import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildCloud } from './app.ts'
import { openDb, type Db } from './db.ts'
import { dbBackend } from './dbbackend.ts'
import { migrate } from './migrate.ts'
import { createQueue, type QueueOptions } from './queue.ts'
import { applyRetention, defaultRetention } from './retention.ts'
import { fsStore, signer, storeFromEnv, type ObjectStore } from './storage.ts'
import { startWorkers, type WorkerOptions } from './worker.ts'

export type CloudOptions = {
  /** PostgreSQL connection string. Without one, embedded PGlite is used. */
  databaseUrl?: string
  /** PGlite data directory. Omit for an in-memory database. */
  dataDir?: string
  /** An already open database, e.g. shared by a test. Takes precedence over the two above. */
  db?: Db
  port?: number
  host?: string
  logger?: boolean
  queue?: QueueOptions
  /** In-process browser workers. Default 0. */
  workers?: number
  /** How often the API interrupts attempts whose lease expired, in ms. Default half the lease, at
   * most 5 s; 0 disables it. Workers reap too, but remote workers cannot (cloud/routes/worker.ts),
   * so with only remote workers this is what reaps. */
  reapMs?: number
  worker?: Omit<WorkerOptions, 'backend'>
  /** Evidence storage. Default: storeFromEnv(storageDir) (S3 when CLOUD_S3_BUCKET is set), or a
   * temporary directory removed on close when no storageDir is given (tests). */
  store?: ObjectStore
  storageDir?: string
  /** Public origin for signed evidence links. Default: the request's host. */
  publicUrl?: string
  evidence?: {
    /** Hard cap of one bundle in bytes. Default 10 MB. */
    maxBytes?: number
    /** Days detailed evidence is kept, for projects without their own setting. Default 14; 0
     * keeps it. */
    retentionDays?: number
    /** Days runs and their summaries are kept, likewise. Default 90; 0 keeps them. */
    summaryDays?: number
    /** How often retention is applied, in ms. Default hourly; 0 disables it. */
    retentionEveryMs?: number
  }
}

/** Open and migrate the database, then serve the API. */
export async function startCloud(options: CloudOptions = {}) {
  const db = options.db ?? (await openDb({ url: options.databaseUrl, dataDir: options.dataDir }))
  await migrate(db)
  const queue = createQueue(db, options.queue)
  const retention = {
    evidenceDays: options.evidence?.retentionDays ?? defaultRetention.evidenceDays,
    summaryDays: options.evidence?.summaryDays ?? defaultRetention.summaryDays,
  }
  const scratch =
    options.store || options.storageDir
      ? undefined
      : mkdtempSync(join(tmpdir(), 'mellow-evidence-'))
  const store =
    options.store ??
    (scratch ? fsStore(scratch, signer(randomBytes(32))) : storeFromEnv(options.storageDir!))
  const app = await buildCloud(
    {
      db,
      queue,
      store,
      publicUrl: options.publicUrl,
      evidenceMaxBytes: options.evidence?.maxBytes,
      retention,
    },
    { logger: options.logger },
  )
  const url = await app.listen({ port: options.port ?? 0, host: options.host ?? '127.0.0.1' })
  const workers = startWorkers(options.workers ?? 0, {
    evidenceMaxBytes: options.evidence?.maxBytes,
    ...options.worker,
    backend: dbBackend({ db, queue, store }),
  })
  // The scheduled retention job (cloud/retention.ts): each project's own days or the defaults.
  const retain = () =>
    applyRetention(db, store, retention).catch((e) => console.error('Retention failed', e))
  const retainMs = options.evidence?.retentionEveryMs ?? 60 * 60 * 1000
  const retainer = retainMs > 0 ? setInterval(retain, retainMs).unref() : undefined
  const reapMs = options.reapMs ?? Math.min(5000, Math.floor(queue.leaseMs / 2))
  const reap = () => queue.reap().catch((e) => console.error('Reaping expired leases failed', e))
  const reaper = reapMs > 0 ? setInterval(reap, reapMs).unref() : undefined
  return {
    url,
    app,
    db,
    queue,
    store,
    workers,
    async close() {
      clearInterval(retainer)
      clearInterval(reaper)
      await Promise.all(workers.map((w) => w.stop()))
      await app.close()
      if (!options.db) await db.close()
      if (scratch) rmSync(scratch, { recursive: true, force: true, maxRetries: 10 })
    },
  }
}
