import { cancelRequested } from './cancel.ts'
import type { Db } from './db.ts'
import { loadRevision } from './environments.ts'
import { runNotifications } from './events.ts'
import { storeBundle } from './evidence.ts'
import type { Queue } from './queue.ts'
import { findVersion } from './routes/tests.ts'
import type { ObjectStore } from './storage.ts'
import type { WorkerBackend } from './workerbackend.ts'

// The worker backend of workers that reach PostgreSQL and the object store directly: in-process
// workers of the API and `npm run cloud:worker`. Every call is what the worker did before it had a
// backend (cloud/workerbackend.ts).

export type DbBackendOptions = {
  db: Db
  queue: Queue
  /** Evidence storage. Without it attempts keep no detailed evidence. */
  store?: ObjectStore
}

export function dbBackend({ db, queue, store }: DbBackendOptions): WorkerBackend {
  return {
    leaseMs: queue.leaseMs,
    claim: ({ worker, runner, pool }) => queue.claim(worker, runner, pool ?? null),
    heartbeat: async (job, worker) => ({ held: await queue.heartbeat(job.id, worker) }),
    stepStarted: (job, worker) => queue.stepStarted(job, worker),
    progress: (job, progress) => queue.progress(job.attemptId, progress),
    fingerprints: (job, fingerprints) => queue.fingerprints(job.attemptId, fingerprints),
    finish: (job, worker, state, fields) => queue.finish(job, worker, state, fields),
    interrupt: (job, worker, error) => queue.interrupt(job, worker, error),
    reap: () => queue.reap(),
    states: (ids) => queue.states(ids),
    cancelRequested: (job) => cancelRequested(db, job.attemptId),
    notifications: () => runNotifications(db),
    loadTest: (job) => findVersion(db, job.projectId, job.testId, job.version, job.itemId),
    loadRevision: (job) =>
      loadRevision(db, job.projectId, job.environmentId!, job.environmentRevision ?? undefined),
    ...(store && { uploadEvidence: (job, upload) => storeBundle({ db, store }, job, upload) }),
  }
}
