import type {
  CloudEnvironment,
  EnvironmentInput,
  EnvironmentRevision,
  ResolvedDestination,
} from '../src/cloud.ts'
import type { Queryable } from './db.ts'
import { notFound } from './errors.ts'

// Environment revisions as stored in Postgres, and the views of them a run needs: the snapshot a
// worker executes against and the destination shown before a run starts. Pure data; no secrets.

/** Everything a worker needs from one environment revision. Secrets are references only. */
export type EnvironmentSnapshot = {
  environmentId: string
  revision: number
  name: string
  baseUrl: string
  timeZone?: string
  /** Effective allow list: the base URL's host first, then the configured hosts. */
  allowedHosts: string[]
  variables: Record<string, string>
  secretRefs: Record<string, string>
  testData: { name: string; data?: unknown } | null
  /** The worker pool that runs it; null for hosted workers. */
  workerPool: string | null
}

type Row = {
  id: string
  revision: number
  current: number
  name: string
  base_url: string
  time_zone: string | null
  allowed_hosts: string[]
  variables: Record<string, string>
  secret_refs: Record<string, string>
  test_data: EnvironmentInput['testData']
  worker_pool: string | null
  created: number
}

const select = `SELECT e.id::text, r.number AS revision, e.revision AS current, r.name, r.base_url, r.time_zone,
 r.allowed_hosts, r.variables, r.secret_refs, r.test_data, r.worker_pool,
 round(extract(epoch FROM r.created_at) * 1000)::float8 AS created
 FROM environments e JOIN environment_revisions r ON r.environment_id = e.id`

/** The base URL's host plus the allowed hosts, without duplicates. */
export const effectiveHosts = (baseUrl: string, allowed: string[]) => [
  ...new Set([new URL(baseUrl).hostname.toLowerCase(), ...allowed]),
]

const toRevision = (r: Row): EnvironmentRevision => ({
  name: r.name,
  baseUrl: r.base_url,
  ...(r.time_zone && { timeZone: r.time_zone }),
  allowedHosts: r.allowed_hosts,
  variables: r.variables,
  secrets: r.secret_refs,
  testData: r.test_data,
  workerPool: r.worker_pool,
  revision: r.revision,
  created: r.created,
})

/** Current revisions of a project's live environments, or one of them. */
export async function listEnvironments(db: Queryable, project: string, id?: string) {
  const rows = await db.query<Row>(
    `${select} AND r.number = e.revision
 WHERE e.project_id = $1 AND e.deleted_at IS NULL AND ($2::uuid IS NULL OR e.id = $2)
 ORDER BY lower(e.name)`,
    [project, id ?? null],
  )
  return rows.map((r): CloudEnvironment => ({ id: r.id, ...toRevision(r) }))
}

/** All revisions of a live environment, newest first. */
export async function listRevisions(db: Queryable, project: string, id: string) {
  const rows = await db.query<Row>(
    `${select} WHERE e.project_id = $1 AND e.id = $2 AND e.deleted_at IS NULL
 ORDER BY r.number DESC`,
    [project, id],
  )
  if (!rows.length) throw notFound('Environment')
  return rows.map(toRevision)
}

async function loadRow(db: Queryable, project: string, id: string, revision?: number) {
  // A named revision stays loadable after the environment is deleted, e.g. for a rerun.
  const [row] = await db.query<Row>(
    `${select} WHERE e.project_id = $1 AND e.id = $2
 AND r.number = coalesce($3::int, e.revision) AND ($3::int IS NOT NULL OR e.deleted_at IS NULL)`,
    [project, id, revision ?? null],
  )
  if (!row) throw notFound(revision ? 'Environment revision' : 'Environment')
  return row
}

/**
 * The snapshot a run executes against: the given revision, or the current one. Throws a 404
 * HttpError when the environment or revision does not exist in the project.
 */
export async function loadRevision(
  db: Queryable,
  projectId: string,
  environmentId: string,
  revision?: number,
): Promise<EnvironmentSnapshot> {
  const r = await loadRow(db, projectId, environmentId, revision)
  return {
    environmentId: r.id,
    revision: r.revision,
    name: r.name,
    baseUrl: r.base_url,
    ...(r.time_zone && { timeZone: r.time_zone }),
    allowedHosts: effectiveHosts(r.base_url, r.allowed_hosts),
    variables: r.variables,
    secretRefs: r.secret_refs,
    testData: r.test_data,
    workerPool: r.worker_pool,
  }
}

/** Where a run of this revision goes. Secret references are listed; values never exist here. */
export async function resolveDestination(
  db: Queryable,
  project: string,
  id: string,
  revision?: number,
): Promise<ResolvedDestination> {
  const row = await loadRow(db, project, id, revision)
  return {
    environment: row.id,
    name: row.name,
    revision: row.revision,
    current: row.revision === row.current,
    baseUrl: row.base_url,
    ...(row.time_zone && { timeZone: row.time_zone }),
    allowedHosts: effectiveHosts(row.base_url, row.allowed_hosts),
    variables: Object.keys(row.variables).sort(),
    secrets: Object.entries(row.secret_refs)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, ref]) => ({ name, ref, resolved: 'at execution' })),
    testData: row.test_data?.name ?? null,
    workerPool: row.worker_pool,
  }
}

/** Write revision `number` of an environment. */
export async function insertRevision(
  db: Queryable,
  project: string,
  id: string,
  number: number,
  e: EnvironmentInput,
) {
  await db.query(
    `INSERT INTO environment_revisions (environment_id, project_id, number, name, base_url,
 allowed_hosts, variables, secret_refs, test_data, worker_pool, time_zone)
 VALUES ($1, $2, $3, $4, $5, $6::text::jsonb, $7::text::jsonb, $8::text::jsonb, $9::text::jsonb,
 $10, $11)`,
    [
      id,
      project,
      number,
      e.name,
      e.baseUrl,
      JSON.stringify(e.allowedHosts),
      JSON.stringify(e.variables),
      JSON.stringify(e.secrets),
      e.testData === null ? null : JSON.stringify(e.testData),
      e.workerPool,
      e.timeZone ?? null,
    ],
  )
}

/** Key-order independent JSON, to tell whether an update changes anything. */
export const canonical = (v: unknown): string =>
  v && typeof v === 'object'
    ? Array.isArray(v)
      ? '[' + v.map(canonical).join(',') + ']'
      : '{' +
        Object.keys(v)
          .sort()
          .map((k) => JSON.stringify(k) + ':' + canonical((v as Record<string, unknown>)[k]))
          .join(',') +
        '}'
    : JSON.stringify(v ?? null)
