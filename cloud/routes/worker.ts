import { createHash } from 'node:crypto'
import type { FastifyPluginAsync, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { CloudDeps } from '../app.ts'
import type { AttemptState } from '../attempts.ts'
import { defaultMaxBytes, type BundleIndex, type BundleObject } from '../bundle.ts'
import { loadRevision } from '../environments.ts'
import { HttpError, notFound } from '../errors.ts'
import { storeBundle } from '../evidence.ts'
import type { WorkerPool } from '../queue.ts'
import { findVersion } from './tests.ts'
import { authenticateWorker } from '../workertokens.ts'

// The worker API (#41): what a customer-hosted worker (cloud/remotebackend.ts) needs from the
// cloud, over HTTPS. Every route is authenticated with a worker token (cloud/workertokens.ts),
// never a project API token, and sees only that token's project and pool. The client sends only
// IDs and its worker name (`Mellow-Worker` header); the server looks every attempt up by ID and
// checks its project, pool and claiming worker, and takes the test, version and environment
// revision from the attempt, never from the request. Secret values never come here: the revision
// is returned with references unresolved and the worker reports fingerprints only.

declare module 'fastify' {
  interface FastifyRequest {
    /** The project and pool of the request's worker token. Set on every worker route. */
    workerPool: WorkerPool
  }
}

const attemptParams = z.object({ id: z.uuid() })
const workerName = z.string().trim().min(1).max(200)
const progress = z
  .object({
    steps: z
      .array(
        z
          .object({
            step: z.string().max(200).optional(),
            status: z.enum(['running', 'passed', 'failed', 'skipped', 'interrupted']),
          })
          .strict(),
      )
      .max(10_000),
  })
  .strict()
const finish = z
  .object({
    state: z.enum(['passed', 'failed', 'cancelled', 'infrastructure_error']),
    error: z.string().max(10_000).nullable().optional(),
    // The run report and comparison read the steps.
    result: z
      .looseObject({
        steps: z
          .array(z.looseObject({ step: z.string(), error: z.string().optional() }))
          .max(10_000),
      })
      .optional(),
  })
  .strict()
const count = z.number().int().min(0)
const evidence = z
  .object({
    reason: z.enum(['failed', 'cancelled', 'infrastructure_error', 'interrupted', 'diagnostic']),
    // The report viewer reads the frames and scope counts.
    index: z.looseObject({
      format: z.literal(1),
      evidence: z.record(z.string(), z.unknown()),
      test: z.looseObject({ steps: z.array(z.looseObject({})).max(10_000) }),
      omitted: z.looseObject({}),
      frames: z.array(z.looseObject({})).max(10_000),
      setup: count,
      teardown: count,
    }),
    omitted: z
      .object({
        images: count,
        requestChunks: count,
        requests: count,
        excerpts: count.default(0),
        capture: z.boolean().optional(),
      })
      .strict(),
    rawBytes: count,
    objects: z
      .array(
        z
          .object({
            name: z.string().max(200),
            kind: z.enum(['requests', 'image']),
            steps: z.array(z.string().max(200)).max(10_000),
            /** The object's bytes, base64. */
            body: z.string(),
            raw: count,
            sha256: z.string().regex(/^[0-9a-f]{64}$/),
          })
          .strict(),
      )
      .max(10_000),
  })
  .strict()

/** Object names a bundle may hold (cloud/bundle.ts). An image is named by its content hash. */
const objectName = {
  requests: /^steps\/(?:setup|teardown|\d{1,6})\.json\.gz$/,
  image: /^images\/([0-9a-f]{64})\.jpg$/,
}

/** What the server knows about an attempt claimed by the requesting worker. */
type Claimed = {
  itemId: string
  id: string
  runId: string
  testId: string
  version: number
  environmentId: string | null
  environmentRevision: number | null
  /** The attempt's job while it is claimed; gone once it ended or was reaped. */
  jobId: string | null
  cancelRequested: boolean
}

/** Largest evidence upload body: the base64 objects under the cap plus room for the index. */
export const evidenceBodyLimit = (maxBytes: number) =>
  Math.ceil((maxBytes * 4) / 3) + 4 * 1024 * 1024

export const workerRoutes: FastifyPluginAsync<CloudDeps> = async (app, deps) => {
  const { db, queue, store } = deps
  const maxBytes = Math.min(deps.evidenceMaxBytes ?? defaultMaxBytes, defaultMaxBytes)

  // Every request: a valid, unrevoked worker token. Revoking takes effect on the next request.
  app.addHook('onRequest', async (req, reply) => {
    const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '')
    const pool = m ? await authenticateWorker(db, m[1]) : undefined
    if (!pool)
      return reply
        .code(401)
        .header('WWW-Authenticate', 'Bearer')
        .send({ message: m ? 'This worker token is not valid' : 'Send a worker token' })
    req.workerPool = pool
  })

  const worker = (req: FastifyRequest) => {
    const name = workerName.safeParse(req.headers['mellow-worker'])
    if (!name.success) throw new HttpError(400, 'Send the worker name in the Mellow-Worker header')
    return name.data
  }

  /** The attempt with this ID if the requesting worker claimed it in the token's project and pool;
   * a 404 for anything else, so another project's or pool's attempts are indistinguishable from
   * attempts that do not exist. */
  async function claimed(req: FastifyRequest): Promise<Claimed> {
    const { id } = attemptParams.parse(req.params)
    const [row] = await db.query<Claimed>(
      `SELECT a.id::text, i.id::text AS "itemId", a.run_id::text AS "runId", i.test_id AS "testId",
 a.test_version AS version, r.environment_id::text AS "environmentId",
 r.environment_revision AS "environmentRevision", j.id::text AS "jobId",
 a.cancel_requested_at IS NOT NULL AS "cancelRequested"
 FROM attempts a JOIN runs r ON r.id = a.run_id JOIN run_items i ON i.id = a.item_id
 LEFT JOIN jobs j ON j.attempt_id = a.id
 WHERE a.id = $1 AND a.project_id = $2 AND a.worker_pool = $3 AND a.worker_id = $4`,
      [id, req.workerPool.project, req.workerPool.pool, worker(req)],
    )
    if (!row) throw notFound('Attempt')
    return row
  }
  const job = (a: Claimed) => ({ id: a.jobId!, attemptId: a.id })

  /** The token's scope and the settings a remote worker adopts. */
  app.get('/', async (req) => ({
    ...req.workerPool,
    leaseMs: queue.leaseMs,
    evidenceMaxBytes: maxBytes,
  }))

  /** Claim the next job of the token's pool. The pool comes from the token, never the request. */
  app.post('/claim', async (req) => {
    const { runner } = z
      .object({ runner: z.string().min(1).max(200) })
      .strict()
      .parse(req.body)
    return { job: (await queue.claim(worker(req), runner, req.workerPool)) ?? null }
  })

  /** Extend the lease. Reports a cancel request too, so a remote worker needs no LISTEN. */
  app.post('/attempts/:id/heartbeat', async (req) => {
    const a = await claimed(req)
    const held = !!a.jobId && (await queue.heartbeat(a.jobId, worker(req)))
    return { held, cancelRequested: a.cancelRequested }
  })

  app.post('/attempts/:id/step-started', async (req) => {
    const a = await claimed(req)
    return { started: !!a.jobId && (await queue.stepStarted(job(a), worker(req))) }
  })

  app.post('/attempts/:id/progress', async (req) => {
    const a = await claimed(req)
    await queue.progress(a.id, progress.parse(req.body))
    return { ok: true }
  })

  /** HMAC fingerprints of the secrets the worker resolved, never their values. */
  app.post('/attempts/:id/fingerprints', async (req) => {
    const a = await claimed(req)
    const body = z.record(z.string().max(200), z.string().regex(/^[0-9a-f]{64}$/)).parse(req.body)
    await queue.fingerprints(a.id, body)
    return { ok: true }
  })

  app.post('/attempts/:id/finish', async (req) => {
    const a = await claimed(req)
    const { state, ...fields } = finish.parse(req.body)
    return { finished: !!a.jobId && (await queue.finish(job(a), worker(req), state, fields)) }
  })

  app.post('/attempts/:id/interrupt', async (req) => {
    const a = await claimed(req)
    const { error } = z.object({ error: z.string().max(10_000).optional() }).parse(req.body ?? {})
    return { interrupted: !!a.jobId && (await queue.interrupt(job(a), worker(req), error)) }
  })

  app.get('/attempts/:id/cancel', async (req) => ({
    requested: (await claimed(req)).cancelRequested,
  }))

  /** The attempt's pinned published version; null when it no longer exists. */
  app.get('/attempts/:id/test', async (req) => {
    const a = await claimed(req)
    return {
      version:
        (await findVersion(db, req.workerPool.project, a.testId, a.version, a.itemId)) ?? null,
    }
  })

  /** The attempt's pinned environment revision, secret references unresolved. */
  app.get('/attempts/:id/revision', async (req) => {
    const a = await claimed(req)
    if (!a.environmentId) throw notFound('Environment')
    return loadRevision(
      db,
      req.workerPool.project,
      a.environmentId,
      a.environmentRevision ?? undefined,
    )
  })

  /**
   * Store the bundle the worker built (cloud/bundle.ts) through the same path as hosted workers
   * (storeBundle). Object names, kinds and hashes are checked, and the cap is enforced here.
   */
  app.put(
    '/attempts/:id/evidence',
    { bodyLimit: evidenceBodyLimit(maxBytes) },
    async (req, reply) => {
      const a = await claimed(req)
      const body = evidence.parse(req.body)
      const names = new Set<string>()
      let bytes = 0
      const objects = body.objects.map((o): BundleObject => {
        const named = objectName[o.kind].exec(o.name)
        if (!named || names.has(o.name) || (o.kind === 'image' && named[1] !== o.sha256))
          throw new HttpError(400, 'Unexpected evidence object ' + o.name)
        names.add(o.name)
        const data = Buffer.from(o.body, 'base64')
        if (createHash('sha256').update(data).digest('hex') !== o.sha256)
          throw new HttpError(400, 'Evidence object ' + o.name + ' does not match its hash')
        bytes += data.length
        return { ...o, body: data }
      })
      if (bytes > maxBytes)
        throw new HttpError(413, 'Evidence bundles are limited to ' + maxBytes + ' bytes')
      await storeBundle(
        { db, store },
        { attemptId: a.id, projectId: req.workerPool.project, runId: a.runId },
        {
          reason: body.reason,
          index: body.index as unknown as BundleIndex,
          omitted: body.omitted,
          rawBytes: body.rawBytes,
          objects,
          bytes,
        },
      )
      return reply.code(201).send({ stored: true })
    },
  )

  /** States of the token's project and pool attempts among these IDs (temp-dir sweep). */
  app.post('/states', async (req) => {
    const { attemptIds } = z
      .object({ attemptIds: z.array(z.string().max(100)).max(1000) })
      .parse(req.body)
    const rows = attemptIds.length
      ? await db.query<{ id: string; state: AttemptState }>(
          `SELECT id::text, state FROM attempts WHERE id::text = ANY($1::text[])
 AND project_id = $2 AND worker_pool = $3`,
          [attemptIds, req.workerPool.project, req.workerPool.pool],
        )
      : []
    return { states: Object.fromEntries(rows.map((r) => [r.id, r.state])) }
  })
}
