import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { timeZone } from '../../src/cloud.ts'
import { MAX_CONCURRENCY, bodyExcerpts, environment } from '../../src/model.ts'
import type { CloudDeps } from '../app.ts'
import { allow, requireRole } from '../auth.ts'
import { HttpError, notFound } from '../errors.ts'
import { runNotifications, streamRun } from '../events.ts'
import { cancelRun } from '../cancel.ts'
import { listRuns, loadRun, previewRun, resolveScope } from '../runs.ts'

// Runs: one test, a suite or failures selected from an earlier run, against a cloud environment
// revision or an ad-hoc target. Starting a run queues one attempt per item; workers
// (cloud/worker.ts) execute them. Data model and status rules: cloud/runs.ts.

const host = z
  .string()
  .regex(/^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)*$/i, 'Use a host name such as app.example.com')
const start = z
  .object({
    /** One test. */
    caseIds: z.array(z.string().min(1).max(64)).min(1).max(1000).optional(),
    testId: z.string().min(1).max(100).optional(),
    /** Published version of `testId` to run. Default: the latest. */
    version: z.number().int().min(1).optional(),
    /** Every test of a suite, at each member's pinned or latest version. */
    suiteId: z.uuid().optional(),
    /** Failed, infrastructure-error and interrupted items of an earlier run (default: all). */
    failures: z
      .object({ runId: z.uuid(), itemIds: z.array(z.uuid()).min(1).max(500).optional() })
      .optional(),
    /** Tests of a finished run again (default: all), pinned to their original versions and, without
     * an environment or target, the original environment revision. `version: 'latest'` and an
     * explicit environment or target are the opt-outs. */
    rerun: z
      .object({
        runId: z.uuid(),
        itemIds: z.array(z.uuid()).min(1).max(500).optional(),
        today: z.boolean().optional(),
        version: z.enum(['original', 'latest']).optional(),
      })
      .optional(),
    /** Ad-hoc destination. Required unless `environment` is given (or `failures` reuses one). */
    target: z
      .object({
        baseUrl: environment.shape.url,
        timeZone: timeZone.optional(),
        variables: environment.shape.variables,
        allowedHosts: z.array(host).max(50).optional(),
      })
      .optional(),
    /** A cloud environment; the run pins `revision` (default: current) and its worker resolves it. */
    environment: z
      .object({ id: z.string().min(1).max(100), revision: z.number().int().min(1).optional() })
      .optional(),
    /** Upload detailed evidence even when the run passes. */
    diagnostic: z.boolean().optional(),
    /** Approve redacted response body excerpts for URL prefixes relative to the base URL. Reruns
     * and failures of an earlier run keep its approval unless this is given; null approves none. */
    bodyExcerpts: bodyExcerpts.nullable().optional(),
    /** Maximum attempts of this run's environment allowed to run in parallel. */
    concurrency: z.number().int().min(1).max(MAX_CONCURRENCY).optional(),
  })
  .refine((b) => !b.caseIds || b.testId, 'Select cases of one test')
  .refine(
    (b) => [b.testId, b.suiteId, b.failures, b.rerun].filter(Boolean).length === 1,
    'Choose one of a test, a suite, failed tests of a run or a rerun',
  )

const runId = z.object({ id: z.uuid() })

export const runRoutes: FastifyPluginAsync<CloudDeps> = async (app, { db, queue }) => {
  const notifications = runNotifications(db)
  const streams = new Set<{ stop(): void }>()
  // Open streams would keep the server from closing.
  app.addHook('preClose', async () => {
    for (const s of streams) s.stop()
  })
  app.addHook('onClose', () => notifications.close())

  /** What a run would execute, where and when. Queues nothing. */
  app.post('/runs/preview', async (req) =>
    previewRun(db, queue, req.project.id, start.parse(req.body)),
  )

  /** Start a run. Testers and admins only; for a rerun or failures of an earlier run the role is
   * read again just before queueing, so a tester demoted meanwhile cannot start it. */
  app.post('/runs', { preHandler: allow('tester') }, async (req, reply) => {
    const project = req.project.id
    const body = start.parse(req.body)
    const r = await resolveScope(db, project, body)
    if (body.rerun || body.failures) await requireRole(db, req.user.id, project, 'tester')
    const id = await queue.enqueue({
      project,
      items: r.items,
      scope: r.scope,
      sourceRun: r.sourceRun,
      target: r.target,
      environmentId: r.environmentId,
      environmentRevision: r.environmentRevision,
      workerPool: r.workerPool,
      concurrency: body.concurrency,
      diagnostic: body.diagnostic,
      bodyExcerpts: r.bodyExcerpts,
    })
    return reply.code(201).send(await loadRun(db, project, id))
  })

  app.get('/runs', async (req) => {
    const { limit } = z
      .object({ limit: z.coerce.number().int().min(1).max(100).default(25) })
      .parse(req.query)
    return listRuns(db, req.project.id, limit)
  })

  async function find(project: string, params: unknown) {
    const parsed = runId.safeParse(params)
    const run = parsed.success && (await loadRun(db, project, parsed.data.id))
    if (!run) throw notFound('Run')
    return run
  }

  app.get('/runs/:id', async (req) => find(req.project.id, req.params))

  /**
   * Cancel a run, or some of its items: queued attempts are cancelled at once, running ones stop
   * before their next step and keep the evidence collected so far (cloud/cancel.ts). Finished
   * items are left as they are. Returns the run and what was cancelled.
   */
  app.post('/runs/:id/cancel', { preHandler: allow('tester') }, async (req) => {
    const run = await find(req.project.id, req.params)
    const { itemIds } = z
      .object({ itemIds: z.array(z.uuid()).min(1).max(500).optional() })
      .parse(req.body ?? {})
    const ids = new Set(run.items.map((i) => i.id))
    if (itemIds?.some((i) => !ids.has(i))) throw new HttpError(400, 'Choose tests of this run')
    const result = await cancelRun(db, req.project.id, run.id, itemIds)
    return { ...result, run: await loadRun(db, req.project.id, run.id) }
  })

  /** Live progress as server-sent events until the run is final. See cloud/events.ts. */
  app.get('/runs/:id/events', async (req, reply) => {
    // Watch for the client leaving while the run loads: its close event would come before the
    // stream listens for it, leaving the stream open.
    // The socket may already be closed by then (e.g. during authentication).
    let gone = req.raw.socket.destroyed
    const leave = () => (gone = true)
    reply.raw.once('close', leave)
    const run = await find(req.project.id, req.params)
    reply.raw.off('close', leave)
    reply.hijack()
    if (gone || req.raw.socket.destroyed) return void reply.raw.destroy()
    const stream = streamRun({ db, notifications, project: req.project.id, run, res: reply.raw })
    streams.add(stream)
    reply.raw.on('close', () => streams.delete(stream))
  })
}
