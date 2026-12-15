import { resolve } from 'node:path'
import { openDb } from './db.ts'
import { dbBackend } from './dbbackend.ts'
import { evidenceOptions } from './evidence.ts'
import { migrate } from './migrate.ts'
import { createQueue } from './queue.ts'
import { storeFromEnv, storageDir } from './storage.ts'
import { queueOptions, startWorkers } from './worker.ts'

// `npm run cloud:worker` runs CLOUD_WORKERS (default 1) workers as their own process against
// DATABASE_URL (dbBackend: database and object store reached directly). Secret references need
// MELLOW_FINGERPRINT_KEY, the same on every worker; unlike `npm run cloud` none is generated, and
// startWorkers warns when it is missing.

const databaseUrl = process.env.DATABASE_URL || undefined
const db = await openDb({
  url: databaseUrl,
  dataDir: databaseUrl ? undefined : resolve(process.env.MELLOW_CLOUD_DATA || '.mellow-cloud'),
})
await migrate(db)
// Evidence goes to the same store as the API's: S3, or a CLOUD_STORAGE_DIR both can reach.
const store = storeFromEnv(storageDir())
const workers = startWorkers(Number(process.env.CLOUD_WORKERS || 1), {
  backend: dbBackend({ db, queue: createQueue(db, queueOptions()), store }),
  evidenceMaxBytes: evidenceOptions().maxBytes,
})
console.log('Mellow cloud workers: ' + workers.map((w) => w.name).join(', '))
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.once(signal, async () => {
    await Promise.all(workers.map((w) => w.stop()))
    await db.close()
    process.exit(0)
  })
