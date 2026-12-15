import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { environmentInput } from '../../src/cloud.ts'
import type { CloudDeps } from '../app.ts'
import { allow } from '../auth.ts'
import {
  canonical,
  insertRevision,
  listEnvironments,
  listRevisions,
  resolveDestination,
} from '../environments.ts'
import { notFound } from '../errors.ts'

// Environments: base URL, allowed hosts, variables, secret references and a test-data profile.
// Create and update write an immutable revision. Secret values are never accepted or returned.

const params = z.object({ id: z.uuid() })
const revisionQuery = z.object({ revision: z.coerce.number().int().min(1).optional() })
const comparable = (v: unknown) => canonical(JSON.parse(JSON.stringify(v)))

export const environmentRoutes: FastifyPluginAsync<CloudDeps> = async (app, { db }) => {
  app.get('/environments', async (req) => listEnvironments(db, req.project.id))

  app.get('/environments/:id', async (req) => {
    const { id } = params.parse(req.params)
    const [env] = await listEnvironments(db, req.project.id, id)
    if (!env) throw notFound('Environment')
    return env
  })

  app.post('/environments', { preHandler: allow('admin') }, async (req, reply) => {
    const body = environmentInput.parse(req.body)
    const project = req.project.id
    const env = await db.transaction(async (tx) => {
      const [{ id }] = await tx.query<{ id: string }>(
        'INSERT INTO environments (project_id, name, revision) VALUES ($1, $2, 1) RETURNING id::text',
        [project, body.name],
      )
      await insertRevision(tx, project, id, 1, body)
      return (await listEnvironments(tx, project, id))[0]
    })
    return reply.code(201).send(env)
  })

  /** Replace an environment's configuration as a new revision. Unchanged input writes none. */
  app.put('/environments/:id', { preHandler: allow('admin') }, async (req) => {
    const { id } = params.parse(req.params)
    const body = environmentInput.parse(req.body)
    const project = req.project.id
    return db.transaction(async (tx) => {
      const [current] = await tx.query<{ revision: number }>(
        `SELECT revision FROM environments
 WHERE project_id = $1 AND id = $2 AND deleted_at IS NULL FOR UPDATE`,
        [project, id],
      )
      if (!current) throw notFound('Environment')
      const [before] = await listEnvironments(tx, project, id)
      const { revision: _, created: __, id: ___, ...was } = before
      if (comparable(was) === comparable(body)) return before
      const next = current.revision + 1
      await insertRevision(tx, project, id, next, body)
      await tx.query(
        `UPDATE environments SET name = $3, revision = $4, updated_at = now()
 WHERE project_id = $1 AND id = $2`,
        [project, id, body.name, next],
      )
      return (await listEnvironments(tx, project, id))[0]
    })
  })

  /** Hide an environment. Its revisions stay, so earlier runs can still be rerun against them. */
  app.delete('/environments/:id', { preHandler: allow('admin') }, async (req) => {
    const { id } = params.parse(req.params)
    const rows = await db.query(
      `UPDATE environments SET deleted_at = now()
 WHERE project_id = $1 AND id = $2 AND deleted_at IS NULL RETURNING id`,
      [req.project.id, id],
    )
    if (!rows.length) throw notFound('Environment')
    return { deleted: true }
  })

  app.get('/environments/:id/revisions', async (req) => {
    const { id } = params.parse(req.params)
    return listRevisions(db, req.project.id, id)
  })

  /** The destination a run would use, for display before it starts. `?revision=` pins one. */
  app.get('/environments/:id/resolved', async (req) => {
    const { id } = params.parse(req.params)
    const { revision } = revisionQuery.parse(req.query)
    return resolveDestination(db, req.project.id, id, revision)
  })
}
