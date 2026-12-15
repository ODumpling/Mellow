import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from 'fastify'
import type { CloudDeps } from '../app.ts'
import { requireRole } from '../auth.ts'
import { notFound } from '../errors.ts'
import { evidenceManifest } from '../evidence.ts'
import { contentMeta, downloadPath, isEvidenceKey, type Signer } from '../storage.ts'

// Evidence of one attempt. The manifest route checks project membership (any role) and hands out
// links that expire after five minutes; the links themselves need no token. With the fs driver
// they point at the signed download route below; with S3 they are presigned S3 URLs.

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
type Params = { runId: string; attemptId: string; '*'?: string }

export const evidenceRoutes: FastifyPluginAsync<CloudDeps> = async (
  app,
  { db, store, publicUrl },
) => {
  const origin = (req: FastifyRequest) => publicUrl ?? req.protocol + '://' + req.host
  async function manifest(req: FastifyRequest<{ Params: Params }>) {
    const { runId, attemptId } = req.params
    // Membership is read again right before links are signed: a removed member gets none.
    await requireRole(db, req.user.id, req.project.id, 'viewer')
    const m =
      uuid.test(runId) &&
      uuid.test(attemptId) &&
      (await evidenceManifest(db, store, {
        project: req.project.id,
        run: runId,
        attempt: attemptId,
        origin: origin(req),
      }))
    if (!m) throw notFound('Attempt')
    return m
  }

  /** Manifest, index and signed links. Another project's attempt is not found. */
  app.get<{ Params: Params }>('/runs/:runId/attempts/:attemptId/evidence', manifest)

  /** One object by name: a redirect to its signed link (for curl and the desktop proxy). */
  app.get<{ Params: Params }>('/runs/:runId/attempts/:attemptId/evidence/*', async (req, reply) => {
    const m = await manifest(req)
    const o = 'objects' in m && m.objects.find((x) => x.name === req.params['*'])
    if (!o) throw notFound('Evidence object')
    return reply.redirect(o.url, 302)
  })
}

/** Unauthenticated download route of the fs driver: serves an object for a valid, unexpired
 * signature over its key. Expired, tampered or malformed links get 403. */
export function evidenceDownload(app: FastifyInstance, store: CloudDeps['store'], signer: Signer) {
  app.get<{ Params: { '*': string }; Querystring: { expires?: string; signature?: string } }>(
    downloadPath + '*',
    async (req, reply) => {
      const key = req.params['*']
      const expires = Number(req.query.expires)
      const valid =
        isEvidenceKey(key) &&
        Number.isInteger(expires) &&
        expires >= Date.now() / 1000 &&
        typeof req.query.signature === 'string' &&
        signer.verify(key, expires, req.query.signature)
      if (!valid) return reply.code(403).send({ message: 'This link is not valid or has expired' })
      const body = await store.get(key)
      if (!body) throw notFound('Evidence object')
      const meta = contentMeta(key)
      reply
        .header('content-type', meta.contentType)
        .header(
          'cache-control',
          'private, max-age=' + Math.max(0, Math.floor(expires - Date.now() / 1000)),
        )
        .header('x-content-type-options', 'nosniff')
      if (meta.contentEncoding) reply.header('content-encoding', meta.contentEncoding)
      return reply.send(body)
    },
  )
}
