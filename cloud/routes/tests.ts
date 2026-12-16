import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { validateCases } from '../../src/cases.ts'
import { parseDefinition, upgrade } from '../../src/definition.ts'
import { sameDefinition, type Version, type VersionInfo } from '../../src/publishing.ts'
import { uploadedVersion, type CloudTest } from '../../src/cloud.ts'
import type { CloudDeps } from '../app.ts'
import { allow } from '../auth.ts'
import type { Queryable } from '../db.ts'
import { HttpError, notFound } from '../errors.ts'

// Tests and their immutable published versions. Uploading is idempotent: resending a version the
// cloud already has with the same content succeeds; a different version under the same number is
// refused (409), so two desktops that published diverging histories never overwrite each other.
// Deleting a test removes it from suites and future runs; its runs and reports stay until retention
// removes them (cloud/retention.ts). Publishing a version of a deleted test restores it.

const columns = `test_id AS test, number, summary, revision, base,
 round(extract(epoch FROM published_at) * 1000)::float8 AS created`
type Row = Omit<VersionInfo, 'steps' | 'base' | 'schema' | 'name'> & {
  base: number | null
  definition: Version
}

const toVersion = ({ definition, base, ...r }: Row): Version => ({
  ...parseDefinition(definition),
  ...r,
  ...(base ? { base } : {}),
})
const toInfo = ({ steps, ...v }: Version): VersionInfo => ({ ...v, steps: steps.length })

/** One published version of a project's test. */
export async function findVersion(
  db: Queryable,
  project: string,
  test: string,
  n: number,
  itemId?: string,
) {
  const [row] = await db.query<Row>(
    `SELECT ${columns}, coalesce((SELECT compiled FROM run_items WHERE project_id = $1 AND test_id = $2 AND version = $3 AND id = $4), definition) AS definition FROM versions
 WHERE project_id = $1 AND test_id = $2 AND number = $3`,
    [project, test, n, itemId ?? null],
  )
  return row && toVersion(row)
}

const params = z.object({ id: z.string().min(1).max(100), n: z.coerce.number().int().min(1) })

export const testRoutes: FastifyPluginAsync<CloudDeps> = async (app, { db }) => {
  async function versions(project: string, test?: string) {
    const rows = await db.query<Row>(
      `SELECT ${columns}, definition FROM versions v WHERE project_id = $1
 AND ($2::text IS NULL OR test_id = $2) AND EXISTS (SELECT 1 FROM tests t
 WHERE t.project_id = v.project_id AND t.id = v.test_id AND t.deleted_at IS NULL)
 ORDER BY test_id, number DESC`,
      [project, test ?? null],
    )
    return rows.map((r) => toInfo(toVersion(r)))
  }

  /** Every test in the project with its versions, newest first. */
  app.get('/tests', async (req) => {
    const tests = await db.query<{ id: string; name: string }>(
      `SELECT id, name FROM tests WHERE project_id = $1 AND deleted_at IS NULL
 ORDER BY lower(name), id`,
      [req.project.id],
    )
    const all = await versions(req.project.id)
    return tests.map((t): CloudTest => {
      const list = all.filter((v) => v.test === t.id)
      return { ...t, latest: list[0]?.number ?? 0, versions: list }
    })
  })

  /** A test's versions, newest first. A test of another project is not found. */
  app.get<{ Params: { id: string } }>('/tests/:id/versions', async (req) => {
    const list = await versions(req.project.id, req.params.id)
    if (!list.length) throw notFound('Test')
    return list
  })

  app.get('/tests/:id/versions/:n', async (req) => {
    const { id, n } = params.parse(req.params)
    const [test] = await db.query(
      'SELECT 1 FROM tests WHERE project_id = $1 AND id = $2 AND deleted_at IS NULL',
      [req.project.id, id],
    )
    const v = test && (await findVersion(db, req.project.id, id, n))
    if (!v) throw notFound('Version ' + n)
    return v
  })

  /** Delete a test: it leaves its suites and cannot be run again; its reports follow retention.
   * Runs already queued or running finish. */
  app.delete<{ Params: { id: string } }>(
    '/tests/:id',
    { preHandler: allow('tester') },
    async (req) =>
      db.transaction(async (tx) => {
        const [test] = await tx.query(
          `UPDATE tests SET deleted_at = now(), updated_at = now()
 WHERE project_id = $1 AND id = $2 AND deleted_at IS NULL RETURNING id`,
          [req.project.id, req.params.id],
        )
        if (!test) throw notFound('Test')
        await tx.query('DELETE FROM suite_tests WHERE project_id = $1 AND test_id = $2', [
          req.project.id,
          req.params.id,
        ])
        return { deleted: true }
      }),
  )

  app.put('/tests/:id/versions/:n', { preHandler: allow('tester') }, async (req, reply) => {
    const { id, n } = params.parse(req.params)
    // Keep ordinary uploads from schema 3 clients working after the case format bump, and
    // schema 4 and 5 uploads after frame paths and the Hover, Upload file and Drag steps were
    // added (neither has them).
    const raw = req.body
    const sent = raw && typeof raw === 'object' && 'schema' in raw ? raw.schema : undefined
    const body = uploadedVersion.parse(
      (sent === 3 && !('cases' in (raw as object))) || sent === 4 || sent === 5
        ? upgrade(raw as object)
        : raw,
    )
    if (body.test !== id || body.number !== n)
      throw new HttpError(400, 'The version does not match its URL')
    const definition = parseDefinition(body)
    try {
      validateCases(definition)
    } catch (error) {
      throw new HttpError(400, (error as Error).message)
    }
    const project = req.project.id
    const result = await db.transaction(async (tx) => {
      // Upserting the test row first also locks it, serialising uploads of the same test.
      await tx.query(
        `INSERT INTO tests (project_id, id, name) VALUES ($1, $2, $3)
 ON CONFLICT (project_id, id) DO UPDATE SET updated_at = now()`,
        [project, id, definition.name],
      )
      const existing = await findVersion(tx, project, id, n)
      if (existing) {
        if (existing.summary === body.summary && sameDefinition(existing, definition))
          return { status: 'exists' as const, version: existing }
        throw new HttpError(
          409,
          'The cloud already has a different v' + n + ' of this test. Pull it first.',
        )
      }
      await tx.query(
        `INSERT INTO versions (project_id, test_id, number, summary, revision, base, published_at,
 definition) VALUES ($1, $2, $3, $4, $5, $6, to_timestamp($7::float8 / 1000), $8::text::jsonb)`,
        [
          project,
          id,
          n,
          body.summary,
          body.revision,
          body.base ?? null,
          body.created,
          JSON.stringify(definition),
        ],
      )
      // The test takes the name of its latest version. A new version restores a deleted test;
      // a retried upload of an existing one does not.
      await tx.query(
        `UPDATE tests t SET name = v.definition->>'name', deleted_at = NULL FROM versions v
 WHERE t.project_id = $1 AND t.id = $2 AND v.project_id = t.project_id AND v.test_id = t.id
 AND v.number = (SELECT max(number) FROM versions WHERE project_id = $1 AND test_id = $2)`,
        [project, id],
      )
      return { status: 'uploaded' as const, version: (await findVersion(tx, project, id, n))! }
    })
    // Schema 4 and 5 clients check the acknowledged schema against their own; the stored
    // version is the same definition upgraded.
    const info = toInfo(result.version)
    return reply.code(result.status === 'uploaded' ? 201 : 200).send({
      status: result.status,
      version: sent === 4 || sent === 5 ? { ...info, schema: sent } : info,
    })
  })
}
