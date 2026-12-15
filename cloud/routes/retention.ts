import type { FastifyPluginAsync } from 'fastify'
import { purgeInput, retentionInput } from '../../src/cloud.ts'
import type { CloudDeps } from '../app.ts'
import { allow, requireRole } from '../auth.ts'
import {
  defaultRetention,
  listPurges,
  purgeRuns,
  retentionSettings,
  setRetention,
} from '../retention.ts'

// Retention settings and purges of sensitive records (#28, cloud/retention.ts). Every member sees
// how long the project keeps reports; admins change it, purge runs and read the purge log.

export const retentionRoutes: FastifyPluginAsync<CloudDeps> = async (app, deps) => {
  const { db, store } = deps
  const defaults = deps.retention ?? defaultRetention

  app.get('/retention', async (req) => retentionSettings(db, req.project.id, defaults))

  app.put('/retention', { preHandler: allow('admin') }, async (req) =>
    setRetention(db, req.project.id, retentionInput.parse(req.body), defaults),
  )

  /** Remove the selected runs now: attempts, summaries, evidence manifests and objects. */
  app.post('/purge', { preHandler: allow('admin') }, async (req) => {
    const { runIds } = purgeInput.parse(req.body)
    // Destructive and irreversible: read the role again right before deleting.
    await requireRole(db, req.user.id, req.project.id, 'admin')
    return { purged: await purgeRuns(db, store, req.project.id, req.user.id, runIds) }
  })

  app.get('/purges', { preHandler: allow('admin') }, async (req) => listPurges(db, req.project.id))
}
