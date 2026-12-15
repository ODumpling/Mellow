import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { workerPool } from '../../src/cloud.ts'
import type { CloudDeps } from '../app.ts'
import { allow } from '../auth.ts'
import { notFound } from '../errors.ts'
import { createWorkerToken, listWorkerTokens, revokeWorkerToken } from '../workertokens.ts'

// Worker tokens for customer-hosted worker pools, managed by project admins. The value
// is returned once, by create; listing never shows it. See cloud/workertokens.ts.

const create = z
  .object({
    pool: workerPool,
    name: z.string().trim().min(1).max(80).default('Worker'),
  })
  .strict()
const params = z.object({ id: z.uuid() })

export const workerTokenRoutes: FastifyPluginAsync<CloudDeps> = async (app, { db }) => {
  app.get('/worker-tokens', { preHandler: allow('admin') }, async (req) =>
    listWorkerTokens(db, req.project.id),
  )

  app.post('/worker-tokens', { preHandler: allow('admin') }, async (req, reply) => {
    const body = create.parse(req.body)
    return reply.code(201).send(await createWorkerToken(db, req.project.id, body.pool, body.name))
  })

  /** Revoke a token: workers using it can no longer authenticate. */
  app.delete('/worker-tokens/:id', { preHandler: allow('admin') }, async (req) => {
    const { id } = params.parse(req.params)
    if (!(await revokeWorkerToken(db, req.project.id, id))) throw notFound('Worker token')
    return { revoked: true }
  })
}
