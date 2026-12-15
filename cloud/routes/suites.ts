import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { suiteInput, type Suite } from '../../src/cloud.ts'
import type { CloudDeps } from '../app.ts'
import { allow } from '../auth.ts'
import type { Queryable } from '../db.ts'
import { HttpError, notFound } from '../errors.ts'

// Suites: named, ordered lists of a project's tests. A member pins a published version or, without
// one, follows the test's latest version when a run is scoped (see #21).

type Row = { id: string; name: string; created: number; updated: number }
const columns = `id::text, name, round(extract(epoch FROM created_at) * 1000)::float8 AS created,
 round(extract(epoch FROM updated_at) * 1000)::float8 AS updated`
const suiteId = z.object({ id: z.uuid() })

async function load(db: Queryable, project: string, id?: string): Promise<Suite[]> {
  const suites = await db.query<Row>(
    `SELECT ${columns} FROM suites WHERE project_id = $1 AND ($2::uuid IS NULL OR id = $2)
 ORDER BY lower(name)`,
    [project, id ?? null],
  )
  const members = await db.query<{ suite: string; test: string; version: number | null }>(
    `SELECT suite_id::text AS suite, test_id AS test, version FROM suite_tests
 WHERE project_id = $1 AND ($2::uuid IS NULL OR suite_id = $2) ORDER BY position`,
    [project, id ?? null],
  )
  return suites.map((s) => ({
    ...s,
    tests: members
      .filter((m) => m.suite === s.id)
      .map(({ test, version }) => (version ? { test, version } : { test })),
  }))
}

async function setMembers(db: Queryable, project: string, suite: string, body: Suite['tests']) {
  // A deleted test (#28) is refused like one that does not exist.
  const deleted = await db.query(
    'SELECT 1 FROM tests WHERE project_id = $1 AND id = ANY($2::text[]) AND deleted_at IS NOT NULL',
    [project, body.map((m) => m.test)],
  )
  if (deleted.length) throw new HttpError(400, 'Unknown test or version')
  await db.query('DELETE FROM suite_tests WHERE suite_id = $1', [suite])
  for (const [i, m] of body.entries())
    await db.query(
      `INSERT INTO suite_tests (suite_id, project_id, test_id, position, version)
 VALUES ($1, $2, $3, $4, $5)`,
      [suite, project, m.test, i, m.version ?? null],
    )
}

export const suiteRoutes: FastifyPluginAsync<CloudDeps> = async (app, { db }) => {
  app.get('/suites', async (req) => load(db, req.project.id))

  app.get('/suites/:id', async (req) => {
    const { id } = suiteId.parse(req.params)
    const [suite] = await load(db, req.project.id, id)
    if (!suite) throw notFound('Suite')
    return suite
  })

  app.post('/suites', { preHandler: allow('tester') }, async (req, reply) => {
    const body = suiteInput.parse(req.body)
    const project = req.project.id
    const suite = await db.transaction(async (tx) => {
      const [{ id }] = await tx.query<{ id: string }>(
        'INSERT INTO suites (project_id, name) VALUES ($1, $2) RETURNING id::text',
        [project, body.name],
      )
      await setMembers(tx, project, id, body.tests)
      return (await load(tx, project, id))[0]
    })
    return reply.code(201).send(suite)
  })

  /** Replace a suite's name and members. */
  app.put('/suites/:id', { preHandler: allow('tester') }, async (req) => {
    const { id } = suiteId.parse(req.params)
    const body = suiteInput.parse(req.body)
    const project = req.project.id
    return db.transaction(async (tx) => {
      const updated = await tx.query(
        `UPDATE suites SET name = $3, updated_at = now() WHERE project_id = $1 AND id = $2
 RETURNING id`,
        [project, id, body.name],
      )
      if (!updated.length) throw notFound('Suite')
      await setMembers(tx, project, id, body.tests)
      return (await load(tx, project, id))[0]
    })
  })

  /** Delete a suite. Existing runs of the suite keep their snapshots. */
  app.delete('/suites/:id', { preHandler: allow('tester') }, async (req) => {
    const { id } = suiteId.parse(req.params)
    const rows = await db.query(
      'DELETE FROM suites WHERE project_id = $1 AND id = $2 RETURNING id',
      [req.project.id, id],
    )
    if (!rows.length) throw notFound('Suite')
    return { deleted: true }
  })
}
