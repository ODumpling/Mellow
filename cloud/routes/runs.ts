import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { environment } from '../../src/model.ts'
import type { AttemptState } from '../attempts.ts'
import type { CloudDeps } from '../app.ts'
import { HttpError, notFound } from '../errors.ts'
import { loadRevision } from '../environments.ts'
import type { RunTarget } from '../queue.ts'

// Runs of one published test version. Starting a run queues its first attempt; workers
// (cloud/worker.ts) execute it. A run's status is the state of its latest attempt.

const host = z
  .string()
  .regex(/^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)*$/i, 'Use a host name such as app.example.com')
const start = z.object({
  testId: z.string().min(1).max(100),
  /** Published version to run. Default: the latest. */
  version: z.number().int().min(1).optional(),
  /** Ad-hoc destination. Required unless `environment` is given. */
  target: z
    .object({
      baseUrl: environment.shape.url,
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
})

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const runRoutes: FastifyPluginAsync<CloudDeps> = async (app, { db, queue }) => {
  app.post('/runs', async (req, reply) => {
    const body = start.parse(req.body)
    const project = req.project.id
    const [latest] = await db.query<{ n: number | null }>(
      'SELECT max(number) AS n FROM versions WHERE project_id = $1 AND test_id = $2',
      [project, body.testId],
    )
    const version = body.version ?? latest?.n
    if (!version) throw notFound('Published test ' + body.testId)
    let target = body.target
    let environmentRevision: number | undefined
    if (body.environment) {
      // Pin the revision now so later edits to the environment never change this run. Secret
      // references stay references; the worker resolves them when the attempt executes.
      const snapshot = await loadRevision(
        db,
        project,
        body.environment.id,
        body.environment.revision,
      )
      environmentRevision = snapshot.revision
      target = {
        baseUrl: snapshot.baseUrl,
        variables: snapshot.variables,
        allowedHosts: snapshot.allowedHosts,
      }
    }
    if (!target) throw new HttpError(400, 'Choose an environment or a target')
    const id = await queue.enqueue({
      project,
      test: body.testId,
      version,
      target,
      environmentId: body.environment?.id,
      environmentRevision,
      diagnostic: body.diagnostic,
    })
    return reply.code(201).send(await findRun(project, id))
  })

  app.get<{ Params: { id: string } }>('/runs/:id', async (req) => {
    const run = uuid.test(req.params.id) && (await findRun(req.project.id, req.params.id))
    if (!run) throw notFound('Run')
    return run
  })

  async function findRun(project: string, id: string) {
    const [run] = await db.query<{
      id: string
      testId: string
      version: number
      environmentId: string | null
      environmentRevision: number | null
      target: RunTarget
      diagnostic: boolean
      created: number
    }>(
      `SELECT id::text, test_id AS "testId", version, environment_id AS "environmentId",
 environment_revision AS "environmentRevision", target, diagnostic,
 round(extract(epoch FROM created_at) * 1000)::float8 AS created
 FROM runs WHERE project_id = $1 AND id = $2`,
      [project, id],
    )
    if (!run) return undefined
    const attempts = await db.query<{ state: AttemptState }>(
      `SELECT id::text, number, dispatch, state, test_version AS "testVersion",
 runner_version AS "runnerVersion", worker_id AS worker, error, result,
 round(extract(epoch FROM created_at) * 1000)::float8 AS created,
 round(extract(epoch FROM step_started_at) * 1000)::float8 AS "stepStarted",
 round(extract(epoch FROM finished_at) * 1000)::float8 AS finished
 FROM attempts WHERE run_id = $1 AND project_id = $2 ORDER BY number`,
      [id, project],
    )
    // Variable values never leave the service; their names show what the run resolves.
    const { variables, ...target } = run.target
    return {
      ...run,
      target: { ...target, variables: Object.keys(variables ?? {}) },
      status: attempts.at(-1)?.state ?? 'queued',
      attempts,
    }
  }
}
