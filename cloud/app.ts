import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import Fastify, { type FastifyInstance } from 'fastify'
import files from '@fastify/static'
import { z } from 'zod'
import { authenticate } from './auth.ts'
import { pgCode, type Db } from './db.ts'
import { HttpError } from './errors.ts'
import { projectRoutes, signInRoutes } from './routes/projects.ts'
import { testRoutes } from './routes/tests.ts'
import { suiteRoutes } from './routes/suites.ts'
import { environmentRoutes } from './routes/environments.ts'
import { runRoutes } from './routes/runs.ts'
import { compareRoutes } from './routes/compare.ts'
import { evidenceDownload, evidenceRoutes } from './routes/evidence.ts'
import { workerTokenRoutes } from './routes/workertokens.ts'
import { workerRoutes } from './routes/worker.ts'
import { retentionRoutes } from './routes/retention.ts'
import { integrationRoutes, webhookRoutes } from './routes/integrations.ts'
import type { FetchLike } from './integrations.ts'
import type { Queue } from './queue.ts'
import type { ObjectStore } from './storage.ts'
import type { RetentionDays } from '../src/cloud.ts'

/** What every route plugin receives. */
export type CloudDeps = {
  db: Db
  queue: Queue
  /** Private evidence storage (cloud/storage.ts). */
  store: ObjectStore
  /** Public origin of this API for signed download links. Default: the request's host. */
  publicUrl?: string
  /** Hard cap of one evidence bundle uploaded by a remote worker. Default 10 MB. */
  evidenceMaxBytes?: number
  /** Deployment retention defaults for projects without their own. Default 14 and 90 days. */
  retention?: RetentionDays
  /** Secret key for encrypting stored integration tokens and webhook secrets. */
  integrationKey?: string
  /** Earlier integration keys, still tried when decrypting (rotation). */
  previousIntegrationKeys?: string[]
  /** Injectable fetch implementation for outbound GitHub / Azure DevOps API calls (tests). */
  fetcher?: FetchLike
}

/**
 * The cloud API. Every route under /v1 is authenticated with a member's bearer token (from
 * `POST /v1/sign-in` or created with the project) and sees only that project (`req.project`), as
 * that user (`req.user`) with their current role (`req.role`). Reading needs any role; routes that
 * change something declare the least role with `{ preHandler: allow('tester') }` (cloud/auth.ts).
 * Add a resource as a plugin in routes/ and register it below. Exceptions: `POST /v1/sign-in`
 * and `POST /v1/sign-up`, inbound `/webhooks/*` (verified by per-integration secret), and the
 * worker API under /v1/worker which takes worker tokens only (routes/worker.ts).
 */
export async function buildCloud(
  deps: CloudDeps,
  options: { logger?: boolean; webDir?: string } = {},
) {
  const app = Fastify({ logger: options.logger ?? false, bodyLimit: 4 * 1024 * 1024 })
  const routes: string[] = []
  routeLists.set(app, routes)
  app.addHook('onRoute', (r) => {
    for (const method of [r.method].flat()) if (method !== 'HEAD') routes.push(method + ' ' + r.url)
  })
  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    if (err instanceof HttpError)
      return reply.code(err.status).send({ message: err.message, ...err.extra })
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
  // Signed evidence links (fs driver) carry their own authorisation instead of a token.
  if (deps.store.signer) evidenceDownload(app, deps.store, deps.store.signer)
  await app.register(signInRoutes, { ...deps, prefix: '/v1' })
  await app.register(
    async (api) => {
      api.addHook('onRequest', authenticate(deps.db))
      await api.register(projectRoutes, deps)
      await api.register(testRoutes, deps)
      await api.register(suiteRoutes, deps)
      await api.register(environmentRoutes, deps)
      await api.register(runRoutes, deps)
      await api.register(compareRoutes, deps)
      await api.register(evidenceRoutes, deps)
      await api.register(workerTokenRoutes, deps)
      await api.register(retentionRoutes, deps)
      await api.register(integrationRoutes, deps)
    },
    { prefix: '/v1' },
  )
  await app.register(workerRoutes, { ...deps, prefix: '/v1/worker' })
  await app.register(webhookRoutes, { ...deps, prefix: '/webhooks' })

  // Serve the standalone Mellow Cloud Web App when a built webDir with cloud.html is provided.
  const cloudHtmlPath = options.webDir ? join(options.webDir, 'cloud.html') : undefined
  if (options.webDir && cloudHtmlPath && existsSync(cloudHtmlPath)) {
    const cloudHtml = readFileSync(cloudHtmlPath, 'utf8')
    const assetsDir = join(options.webDir, 'assets')
    if (existsSync(assetsDir)) {
      await app.register(files, {
        root: assetsDir,
        prefix: '/assets/',
        decorateReply: false,
        maxAge: '365d',
        immutable: true,
      })
    }
    app.setNotFoundHandler((req, reply) => {
      if (
        req.method === 'GET' &&
        !req.url.startsWith('/v1/') &&
        !req.url.startsWith('/webhooks/') &&
        !req.url.startsWith('/evidence/') &&
        !req.url.startsWith('/assets/') &&
        req.url !== '/health'
      ) {
        return reply.type('text/html; charset=utf-8').send(cloudHtml)
      }
      return reply.code(404).send({ message: 'Route not found' })
    })
  }
  return app
}

const routeLists = new WeakMap<FastifyInstance, string[]>()
/** Every route of an app built by buildCloud as `METHOD /url` (HEAD left out). The isolation suite
 * (tests/isolation.test.ts) needs a cross-project check for each, so no route ships without one. */
export const routesOf = (app: FastifyInstance) => routeLists.get(app) ?? []
