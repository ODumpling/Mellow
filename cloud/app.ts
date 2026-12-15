import Fastify from 'fastify'
import { z } from 'zod'
import { authenticate } from './auth.ts'
import { pgCode, type Db } from './db.ts'
import { HttpError } from './errors.ts'
import { projectRoutes } from './routes/projects.ts'
import { testRoutes } from './routes/tests.ts'
import { suiteRoutes } from './routes/suites.ts'
import { environmentRoutes } from './routes/environments.ts'
import { runRoutes } from './routes/runs.ts'
import type { Queue } from './queue.ts'

/** What every route plugin receives. Later services (queue, object storage) are added here. */
export type CloudDeps = { db: Db; queue: Queue }

/**
 * The cloud API. Every route under /v1 is authenticated with a project-scoped bearer token and
 * sees only that project (`req.project`). Add a resource as a plugin in routes/ and register it
 * below.
 */
export async function buildCloud(deps: CloudDeps, options: { logger?: boolean } = {}) {
  const app = Fastify({ logger: options.logger ?? false, bodyLimit: 4 * 1024 * 1024 })
  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    if (err instanceof HttpError) return reply.code(err.status).send({ message: err.message })
    if (err instanceof z.ZodError)
      return reply.code(400).send({ message: err.issues[0].message, path: err.issues[0].path })
    const code = pgCode(err)
    if (code === '23503') return reply.code(400).send({ message: 'Unknown test or version' })
    if (code === '23505') return reply.code(409).send({ message: 'This already exists' })
    if (err.statusCode && err.statusCode < 500)
      return reply.code(err.statusCode).send({ message: err.message })
    req.log.error(err)
    return reply.code(500).send({ message: 'Internal error' })
  })
  app.get('/health', async () => ({ ok: true, database: deps.db.kind }))
  await app.register(
    async (api) => {
      api.addHook('onRequest', authenticate(deps.db))
      await api.register(projectRoutes, deps)
      await api.register(testRoutes, deps)
      await api.register(suiteRoutes, deps)
      await api.register(environmentRoutes, deps)
      await api.register(runRoutes, deps)
    },
    { prefix: '/v1' },
  )
  return app
}
