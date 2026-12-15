import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import type { CloudDeps } from '../app.ts'
import { notFound } from '../errors.ts'
import { attemptsOf, compareAttempts } from '../reruns.ts'

// Compare two attempts side by side, e.g. a rerun with the attempt it re-ran. Both must belong to
// the token's project; inputs list variable and secret names only. See cloud/reruns.ts.

export const compareRoutes: FastifyPluginAsync<CloudDeps> = async (app, { db }) => {
  /** Inputs of both, what changed from a to b, and per-step outcomes aligned by step ID. */
  app.get('/compare', async (req) => {
    const q = z.object({ a: z.string(), b: z.string() }).parse(req.query)
    const ids = z.object({ a: z.uuid(), b: z.uuid() }).safeParse(q)
    const c = ids.success && (await compareAttempts(db, req.project.id, q.a, q.b))
    if (!c) throw notFound('Attempt')
    return c
  })

  /** Recent attempts of a test, newest first, to choose two to compare. A test of another project
   * is not found. */
  app.get('/compare/attempts', async (req) => {
    const { testId, limit, caseId } = z
      .object({
        caseId: z.string().min(1).max(64).optional(),
        testId: z.string().min(1).max(100),
        limit: z.coerce.number().int().min(1).max(200).default(50),
      })
      .parse(req.query)
    const [test] = await db.query('SELECT 1 FROM tests WHERE project_id = $1 AND id = $2', [
      req.project.id,
      testId,
    ])
    if (!test) throw notFound('Test')
    return attemptsOf(db, req.project.id, testId, limit, caseId)
  })
}
