import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { atLeast, type CloudMember, type Role } from '../src/cloud.ts'
import type { Db, Queryable } from './db.ts'
import { HttpError } from './errors.ts'

// Users, project members and their API tokens (#25). A user signs in with email and password and
// receives a token for one project; the token acts for that user with their current role there.
// Tokens are shown once; the database keeps only a SHA-256 hash (tokens are 256 random bits, so a
// fast hash is sufficient) and a display prefix. Passwords are kept as salted scrypt hashes.
// Worker tokens (cloud/workertokens.ts) are a separate credential and never reach these routes.

export type Project = { id: string; name: string }
export type User = { id: string; email: string | null; name: string }
export { roles, atLeast, type Role } from '../src/cloud.ts'

declare module 'fastify' {
  interface FastifyRequest {
    /** The project the request's API token belongs to. Set on every authenticated route. */
    project: Project
    /** The user the token acts for. */
    user: User
    /** The user's role on `project`, read from the database for this request. */
    role: Role
  }
}

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex')

const derive = promisify(scrypt) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>
export async function hashPassword(password: string) {
  const salt = randomBytes(16)
  return (
    'scrypt$' +
    salt.toString('base64url') +
    '$' +
    (await derive(password, salt, 32)).toString('base64url')
  )
}
/** Constant work whether or not the user exists, so sign-in does not reveal registered emails. */
const decoy = hashPassword(randomBytes(16).toString('hex'))
export async function verifyPassword(password: string, stored: string | null) {
  const [scheme, salt, hash] = (stored ?? (await decoy)).split('$')
  const key = await derive(password, Buffer.from(salt, 'base64url'), 32)
  return !!stored && scheme === 'scrypt' && timingSafeEqual(key, Buffer.from(hash, 'base64url'))
}
/** A generated password, shown once to whoever created the user. */
export const newPassword = () => randomBytes(18).toString('base64url')

/** Create a token for a member of a project and return it in plain text, once. */
export async function createToken(
  db: Queryable,
  project: string,
  user: string,
  name = 'Desktop app',
) {
  const token = 'mlw_' + randomBytes(32).toString('base64url')
  await db.query(
    'INSERT INTO api_tokens (project_id, user_id, name, token_hash, prefix) VALUES ($1, $2, $3, $4, $5)',
    [project, user, name, hashToken(token), token.slice(0, 10)],
  )
  return token
}

/** Member columns as CloudMember. */
const memberColumns = `u.id::text AS "userId", u.email, u.name, m.role,
 round(extract(epoch FROM m.created_at) * 1000)::float8 AS added`

/**
 * Add a user to a project with a role, or change the role of an existing member. A user is
 * created when no user has the email; then a generated password is returned, once. Without an
 * email a token-only user is created.
 */
export async function addMember(
  db: Queryable,
  project: string,
  input: { email?: string; name?: string; role: Role },
): Promise<{ member: CloudMember; password?: string }> {
  const email = input.email?.trim().toLowerCase()
  let [user] = email
    ? await db.query<{ id: string }>('SELECT id::text FROM users WHERE email = $1', [email])
    : []
  let password: string | undefined
  if (!user) {
    password = email ? newPassword() : undefined
    ;[user] = await db.query<{ id: string }>(
      'INSERT INTO users (email, name, password_hash) VALUES ($1, $2, $3) RETURNING id::text',
      [
        email ?? null,
        input.name || email || 'Project owner',
        password ? await hashPassword(password) : null,
      ],
    )
  }
  await db.query(
    `INSERT INTO project_members (project_id, user_id, role) VALUES ($1, $2, $3)
 ON CONFLICT (project_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
    [project, user.id, input.role],
  )
  const [member] = await listMembers(db, project, user.id)
  return { member, password }
}

/** A project's members, oldest first; or one of them. */
export function listMembers(db: Queryable, project: string, user?: string) {
  return db.query<CloudMember>(
    `SELECT ${memberColumns} FROM project_members m JOIN users u ON u.id = m.user_id
 WHERE m.project_id = $1 AND ($2::uuid IS NULL OR m.user_id = $2::uuid)
 ORDER BY m.created_at, u.id`,
    [project, user ?? null],
  )
}

/**
 * Create a project with its first admin and a token for them. With an email the admin can also
 * sign in; a new user's generated password is returned, once.
 */
export async function createProject(
  db: Db,
  name: string,
  owner: { email?: string; name?: string } = {},
) {
  return db.transaction(async (tx) => {
    const [project] = await tx.query<Project>(
      'INSERT INTO projects (name) VALUES ($1) RETURNING id::text, name',
      [name],
    )
    const { member, password } = await addMember(tx, project.id, { ...owner, role: 'admin' })
    const token = await createToken(tx, project.id, member.userId)
    return { project, user: member, password, token }
  })
}

/** The user's current role on a project, from the database; undefined when not a member. */
export async function memberRole(db: Queryable, user: string, project: string) {
  const [row] = await db.query<{ role: Role }>(
    'SELECT role FROM project_members WHERE project_id = $1 AND user_id = $2',
    [project, user],
  )
  return row?.role
}

/**
 * Require role `min` (or higher) for a user on a project, read from the database now, so a role
 * changed or removed a moment ago applies. Returns the current role. Throws 404 when the user is
 * not a member (the project's existence is not disclosed) and 403 when their role is lower.
 * Reuse this for any project-scoped permission, including checks outside a request.
 */
export async function requireRole(db: Queryable, user: string, project: string, min: Role) {
  const role = await memberRole(db, user, project)
  if (!role) throw new HttpError(404, 'Project not found')
  if (!atLeast(role, min)) throw forbidden(min)
  return role
}
const forbidden = (min: Role) =>
  new HttpError(
    403,
    min === 'admin'
      ? 'Only project admins can do this'
      : 'Only project ' + min + 's and admins can do this',
  )

/**
 * Route option for the signed-in member's project: `app.post(path, { preHandler: allow('tester') },
 * handler)`. Uses the role read when this request was authenticated.
 */
export const allow = (min: Role) => async (req: FastifyRequest) => {
  if (!atLeast(req.role, min)) throw forbidden(min)
}

/**
 * Fastify onRequest hook: resolve `Authorization: Bearer <token>` to its project, user and the
 * user's current role there, or reply 401. A token stops working when it is revoked or its user
 * leaves the project.
 */
export function authenticate(db: Db) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '')
    const [row] = m
      ? await db.query<
          Project & { userId: string; email: string | null; userName: string; role: Role }
        >(
          `UPDATE api_tokens t SET last_used_at = now()
 FROM projects p, project_members m, users u
 WHERE t.token_hash = $1 AND t.revoked_at IS NULL AND p.id = t.project_id
 AND m.project_id = t.project_id AND m.user_id = t.user_id AND u.id = t.user_id
 RETURNING p.id::text, p.name, u.id::text AS "userId", u.email, u.name AS "userName", m.role`,
          [hashToken(m[1])],
        )
      : []
    if (!row)
      return reply
        .code(401)
        .header('WWW-Authenticate', 'Bearer')
        .send({ message: m ? 'This API token is not valid' : 'Send an API token' })
    req.project = { id: row.id, name: row.name }
    req.user = { id: row.userId, email: row.email, name: row.userName }
    req.role = row.role
  }
}

/**
 * Check an email and password and issue a token for one of the user's projects: `project`, or
 * the only one. Throws 401 for a wrong email or password, and 409 listing the user's projects
 * when there are several and none was chosen.
 */
export async function signIn(
  db: Queryable,
  input: { email: string; password: string; project?: string },
) {
  const [user] = await db.query<User & { hash: string | null }>(
    'SELECT id::text, email, name, password_hash AS hash FROM users WHERE email = $1',
    [input.email.trim().toLowerCase()],
  )
  if (!(await verifyPassword(input.password, user?.hash ?? null)))
    throw new HttpError(401, 'Wrong email or password')
  const projects = await db.query<Project & { role: Role }>(
    `SELECT p.id::text, p.name, m.role FROM project_members m JOIN projects p ON p.id = m.project_id
 WHERE m.user_id = $1 ORDER BY p.name, p.id`,
    [user.id],
  )
  const chosen = input.project
    ? projects.find((p) => p.id === input.project)
    : projects.length === 1
      ? projects[0]
      : undefined
  if (!chosen)
    throw new HttpError(
      409,
      projects.length ? 'Choose one of your projects' : 'You are not a member of any project',
      { projects },
    )
  const token = await createToken(db, chosen.id, user.id, 'Signed in')
  return {
    token,
    user: { id: user.id, email: user.email, name: user.name },
    project: { id: chosen.id, name: chosen.name },
    role: chosen.role,
  }
}
