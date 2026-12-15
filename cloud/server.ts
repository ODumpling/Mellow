import { buildCloud } from './app.ts'
import { openDb, type Db } from './db.ts'
import { migrate } from './migrate.ts'
import { createQueue, type QueueOptions } from './queue.ts'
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
}

/** Open and migrate the database, then serve the API. */
export async function startCloud(options: CloudOptions = {}) {
  const db = options.db ?? (await openDb({ url: options.databaseUrl, dataDir: options.dataDir }))
  await migrate(db)
  const queue = createQueue(db, options.queue)
  const app = await buildCloud({ db, queue }, { logger: options.logger })
  const url = await app.listen({ port: options.port ?? 0, host: options.host ?? '127.0.0.1' })
  const workers = startWorkers(options.workers ?? 0, { ...options.worker, db, queue })
  return {
    url,
    app,
    db,
    queue,
    workers,
    async close() {
      await Promise.all(workers.map((w) => w.stop()))
      await app.close()
      if (!options.db) await db.close()
    },
  }
}
