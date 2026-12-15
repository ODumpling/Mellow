import { randomBytes } from 'node:crypto'
import type { WorkerToken } from '../src/cloud.ts'
import { hashToken } from './auth.ts'
import type { Queryable } from './db.ts'
import type { WorkerPool } from './queue.ts'

// Worker tokens (#39): customer-hosted workers authenticate with these instead of project API
// tokens. Each is scoped to one project and one worker pool. Like API tokens, a value is shown
// once when created and only its SHA-256 hash is kept. The two kinds live in separate tables, so a
// worker token never authenticates the project API and an API token never claims jobs.

const ms = (col: string) => `round(extract(epoch FROM ${col}) * 1000)::float8`
const columns = `id::text, name, pool, prefix, ${ms('created_at')} AS created,
 ${ms('last_used_at')} AS "lastUsed", ${ms('revoked_at')} AS revoked`

/** Create a token for a project's worker pool. Returns it with its value, which is never stored. */
export async function createWorkerToken(
  db: Queryable,
  project: string,
  pool: string,
  name: string,
) {
  const token = 'mlwk_' + randomBytes(32).toString('base64url')
  const [row] = await db.query<WorkerToken>(
    `INSERT INTO worker_tokens (project_id, pool, name, token_hash, prefix)
 VALUES ($1, $2, $3, $4, $5) RETURNING ${columns}`,
    [project, pool, name, hashToken(token), token.slice(0, 11)],
  )
  return { ...row, token }
}

/** A project's worker tokens, newest first, revoked ones included. Never their values. */
export function listWorkerTokens(db: Queryable, project: string) {
  return db.query<WorkerToken>(
    `SELECT ${columns} FROM worker_tokens WHERE project_id = $1 ORDER BY created_at DESC, id`,
    [project],
  )
}

/** Revoke a token of the project. False when there is no such unrevoked token. */
export async function revokeWorkerToken(db: Queryable, project: string, id: string) {
  const rows = await db.query(
    `UPDATE worker_tokens SET revoked_at = now()
 WHERE project_id = $1 AND id = $2 AND revoked_at IS NULL RETURNING id`,
    [project, id],
  )
  return rows.length > 0
}

/** The project and pool a worker token is for, or undefined when it is unknown or revoked. */
export async function authenticateWorker(
  db: Queryable,
  token: string,
): Promise<WorkerPool | undefined> {
  const [row] = await db.query<WorkerPool>(
    `UPDATE worker_tokens SET last_used_at = now() WHERE token_hash = $1 AND revoked_at IS NULL
 RETURNING project_id::text AS project, pool`,
    [hashToken(token)],
  )
  return row
}
