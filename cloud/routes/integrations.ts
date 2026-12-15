import type { FastifyPluginAsync, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { integrationInputSchema, integrationTriggerSchema } from '../../src/integrations.ts'
import type { CloudDeps } from '../app.ts'
import { allow } from '../auth.ts'
import { notFound } from '../errors.ts'
import {
  createIntegration,
  deleteIntegration,
  generatePipelineSnippet,
  getIntegration,
  handleAzureDevOpsWebhook,
  handleGitHubWebhook,
  listDeliveries,
  listIntegrations,
  rotateWebhookSecret,
  testIntegrationConnection,
  triggerIntegrationRun,
  updateIntegration,
} from '../integrations.ts'

const idParams = z.object({ id: z.uuid() })
const limitQuery = z.object({ limit: z.coerce.number().int().min(1).max(200).optional() })

function requestOrigin(req: FastifyRequest, publicUrl?: string): string {
  return publicUrl ?? req.protocol + '://' + req.host
}

/** Authenticated project-scoped routes for managing GitHub and Azure DevOps integrations. */
export const integrationRoutes: FastifyPluginAsync<CloudDeps> = async (app, deps) => {
  const { db, publicUrl, integrationKey } = deps

  app.get('/integrations', async (req) =>
    listIntegrations(db, req.project.id, requestOrigin(req, publicUrl)),
  )

  app.get('/integrations/:id', async (req) => {
    const { id } = idParams.parse(req.params)
    return getIntegration(db, req.project.id, id, requestOrigin(req, publicUrl))
  })

  app.post('/integrations', { preHandler: allow('admin') }, async (req, reply) => {
    const body = integrationInputSchema.parse(req.body)
    const created = await createIntegration(
      db,
      req.project.id,
      body,
      requestOrigin(req, publicUrl),
      integrationKey,
    )
    return reply.code(201).send(created)
  })

  app.put('/integrations/:id', { preHandler: allow('admin') }, async (req) => {
    const { id } = idParams.parse(req.params)
    const body = integrationInputSchema.parse(req.body)
    return updateIntegration(
      db,
      req.project.id,
      id,
      body,
      requestOrigin(req, publicUrl),
      integrationKey,
    )
  })

  app.delete('/integrations/:id', { preHandler: allow('admin') }, async (req) => {
    const { id } = idParams.parse(req.params)
    if (!(await deleteIntegration(db, req.project.id, id))) throw notFound('Integration')
    return { deleted: true }
  })

  app.post('/integrations/:id/rotate-secret', { preHandler: allow('admin') }, async (req) => {
    const { id } = idParams.parse(req.params)
    return rotateWebhookSecret(db, req.project.id, id, requestOrigin(req, publicUrl), integrationKey)
  })

  app.post('/integrations/:id/test', { preHandler: allow('admin') }, async (req) => {
    const { id } = idParams.parse(req.params)
    return testIntegrationConnection(deps, req.project.id, id)
  })

  app.post('/integrations/:id/trigger', { preHandler: allow('tester') }, async (req, reply) => {
    const { id } = idParams.parse(req.params)
    const body = integrationTriggerSchema.parse(req.body ?? {})
    const run = await triggerIntegrationRun(
      deps,
      req.project.id,
      id,
      body,
      req.user.email ?? req.user.name,
      requestOrigin(req, publicUrl),
    )
    return reply.code(201).send(run)
  })

  app.get('/integrations/:id/deliveries', async (req) => {
    const { id } = idParams.parse(req.params)
    const { limit } = limitQuery.parse(req.query)
    return listDeliveries(db, req.project.id, id, limit)
  })

  app.get('/integrations/:id/pipeline', async (req) => {
    const { id } = idParams.parse(req.params)
    return generatePipelineSnippet(db, req.project.id, id, requestOrigin(req, publicUrl))
  })
}

/**
 * Unauthenticated inbound webhook endpoints for GitHub and Azure DevOps.
 * Every request is verified with the integration's per-project secret (HMAC-SHA256 for GitHub,
 * X-Mellow-Webhook-Secret or Basic auth password for Azure DevOps).
 */
export const webhookRoutes: FastifyPluginAsync<CloudDeps> = async (app, deps) => {
  // Keep raw Buffer for JSON in this encapsulated plugin so GitHub HMAC-SHA256 verifies exact bytes.
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => {
    done(null, body)
  })

  app.post('/github/:id', async (req) => {
    const { id } = idParams.parse(req.params)
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body ?? {}))
    return handleGitHubWebhook(
      deps,
      id,
      raw,
      req.headers,
      requestOrigin(req, deps.publicUrl),
    )
  })

  app.post('/azure-devops/:id', async (req) => {
    const { id } = idParams.parse(req.params)
    const payload = Buffer.isBuffer(req.body)
      ? JSON.parse(req.body.toString('utf8') || '{}')
      : (req.body ?? {})
    return handleAzureDevOpsWebhook(
      deps,
      id,
      payload as Record<string, any>,
      req.headers,
      requestOrigin(req, deps.publicUrl),
    )
  })
}
