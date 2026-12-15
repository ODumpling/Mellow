import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildCloud } from './app.ts'
import { openDb, type Db } from './db.ts'
import { evidenceCollector, expireEvidence } from './evidence.ts'
import { migrate } from './migrate.ts'
import { createQueue, type QueueOptions } from './queue.ts'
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
  worker?: Omit<WorkerOptions, 'db' | 'queue'>
  /** Evidence storage. Default: storeFromEnv(storageDir) (S3 when CLOUD_S3_BUCKET is set), or a
   * temporary directory removed on close when no storageDir is given (tests). */
  store?: ObjectStore
  storageDir?: string
  /** Public origin for signed evidence links. Default: the request's host. */
  publicUrl?: string
  evidence?: {
    /** Hard cap of one bundle in bytes. Default 10 MB. */
    maxBytes?: number
    /** Delete detailed evidence older than this many days, checked hourly. Default 14; 0 keeps it. */
    retentionDays?: number
  }
}

/** Open and migrate the database, then serve the API. */
export async function startCloud(options: CloudOptions = {}) {
  const db = options.db ?? (await openDb({ url: options.databaseUrl, dataDir: options.dataDir }))
  await migrate(db)
  const queue = createQueue(db, options.queue)
  const scratch =
    options.store || options.storageDir
      ? undefined
      : mkdtempSync(join(tmpdir(), 'mellow-evidence-'))
  const store =
    options.store ??
    (scratch ? fsStore(scratch, signer(randomBytes(32))) : storeFromEnv(options.storageDir!))
  const app = await buildCloud(
    { db, queue, store, publicUrl: options.publicUrl },
    { logger: options.logger },
  )
  const url = await app.listen({ port: options.port ?? 0, host: options.host ?? '127.0.0.1' })
  const collect = evidenceCollector({ db, store, maxBytes: options.evidence?.maxBytes })
  const workers = startWorkers(options.workers ?? 0, {
    ...options.worker,
    db,
    queue,
    deps: { collect, ...options.worker?.deps },
  })
  const days = options.evidence?.retentionDays ?? 14
  const expire = () =>
    expireEvidence(db, store, days).catch((e) => console.error('Evidence retention failed', e))
  const retention = days > 0 ? setInterval(expire, 60 * 60 * 1000).unref() : undefined
  return {
    url,
    app,
    db,
    queue,
    store,
    workers,
    async close() {
      clearInterval(retention)
      await Promise.all(workers.map((w) => w.stop()))
      await app.close()
      if (!options.db) await db.close()
      if (scratch) rmSync(scratch, { recursive: true, force: true })
    },
  }
}
