import { createHash, randomBytes } from 'node:crypto'
import type { FastifyReply, FastifyRequest } from 'fastify'
import type { Db, Queryable } from './db.ts'

// Project-scoped bearer tokens. A token is shown once when created; the database keeps only its
// SHA-256 hash (tokens are 256 random bits, so a fast hash is sufficient) and a display prefix.

export type Project = { id: string; name: string }

declare module 'fastify' {
  interface FastifyRequest {
    /** The project the request's API token belongs to. Set on every authenticated route. */
    project: Project
  }
}

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex')

/** Create a project-scoped token and return it in plain text, once. */
export async function createToken(db: Queryable, project: string, name = 'Desktop app') {
  const token = 'mlw_' + randomBytes(32).toString('base64url')
  await db.query(
    'INSERT INTO api_tokens (project_id, name, token_hash, prefix) VALUES ($1, $2, $3, $4)',
    [project, name, hashToken(token), token.slice(0, 10)],
  )
  return token
}

/** Create a project with its first token. */
export async function createProject(db: Db, name: string) {
  return db.transaction(async (tx) => {
    const [project] = await tx.query<Project>(
      'INSERT INTO projects (name) VALUES ($1) RETURNING id::text, name',
      [name],
    )
    return { project, token: await createToken(tx, project.id) }
  })
}

/** Fastify onRequest hook: resolve `Authorization: Bearer <token>` to its project or reply 401. */
export function authenticate(db: Db) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '')
    const [row] = m
      ? await db.query<Project>(
          `UPDATE api_tokens t SET last_used_at = now() FROM projects p
 WHERE t.token_hash = $1 AND t.revoked_at IS NULL AND p.id = t.project_id
 RETURNING p.id::text, p.name`,
          [hashToken(m[1])],
        )
      : []
    if (!row)
      return reply
        .code(401)
        .header('WWW-Authenticate', 'Bearer')
        .send({ message: m ? 'This API token is not valid' : 'Send an API token' })
    req.project = row
  }
}
