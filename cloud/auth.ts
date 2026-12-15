import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { atLeast, type CloudMember, type Role } from '../src/cloud.ts'
import type { ApiTokenInfo, AuthConfig, SignUpInput, UserProject } from '../src/integrations.ts'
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
 * created when no user has the email; if `password` is supplied it is used as the new user's
 * initial password (refused with 409 if the account already exists), otherwise a generated
 * password is returned, once. Without an email a token-only user is created.
 */
export async function addMember(
  db: Queryable,
  project: string,
  input: { email?: string; name?: string; role: Role; password?: string },
): Promise<{ member: CloudMember; password?: string; created?: boolean }> {
  const email = input.email?.trim().toLowerCase()
  let [user] = email
    ? await db.query<{ id: string }>('SELECT id::text FROM users WHERE email = $1', [email])
    : []
  if (user && input.password !== undefined)
    throw new HttpError(409, 'An account with this email already exists')
  let password: string | undefined
  let created = false
  if (!user) {
    created = true
    const chosenPassword = input.password
    password = chosenPassword ? undefined : email ? newPassword() : undefined
    const rawPassword = chosenPassword ?? password
    ;[user] = await db.query<{ id: string }>(
      'INSERT INTO users (email, name, password_hash) VALUES ($1, $2, $3) RETURNING id::text',
      [
        email ?? null,
        input.name || email || 'Project owner',
        rawPassword ? await hashPassword(rawPassword) : null,
      ],
    )
  }
  await db.query(
    `INSERT INTO project_members (project_id, user_id, role) VALUES ($1, $2, $3)
 ON CONFLICT (project_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
    [project, user.id, input.role],
  )
  const [member] = await listMembers(db, project, user.id)
  return { member, ...(password ? { password } : {}), ...(created ? { created: true } : {}) }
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

/** Public auth configuration: whether self-registration is currently open. */
export async function getAuthConfig(db: Queryable): Promise<AuthConfig> {
  const lockedByEnv = process.env.CLOUD_ALLOW_SIGNUP === '0'
  if (lockedByEnv) return { allowRegistration: false, lockedByEnv: true }
  const [row] = await db.query<{ value: unknown }>(
    "SELECT value FROM server_settings WHERE key = 'allow_registration'",
  )
  const allowRegistration = row ? row.value !== false : true
  return { allowRegistration, lockedByEnv: false }
}

/** Enable or disable public self-registration (admin only). */
export async function setAllowRegistration(
  db: Queryable,
  allowRegistration: boolean,
): Promise<AuthConfig> {
  if (process.env.CLOUD_ALLOW_SIGNUP === '0')
    throw new HttpError(409, 'Self-registration is locked off by CLOUD_ALLOW_SIGNUP=0')
  await db.query(
    `INSERT INTO server_settings (key, value, updated_at) VALUES ('allow_registration', $1::jsonb, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [JSON.stringify(allowRegistration)],
  )
  return { allowRegistration, lockedByEnv: false }
}

/** Register a new user with their first project as admin and return a signed-in session token. */
export async function signUp(db: Db, input: SignUpInput) {
  const email = input.email.trim().toLowerCase()
  return db.transaction(async (tx) => {
    const existing = await tx.query('SELECT 1 FROM users WHERE email = $1', [email])
    if (existing.length) throw new HttpError(409, 'An account with this email already exists')
    const [user] = await tx.query<User>(
      `INSERT INTO users (email, name, password_hash) VALUES ($1, $2, $3)
 RETURNING id::text, email, name`,
      [email, input.name.trim(), await hashPassword(input.password)],
    )
    const [project] = await tx.query<Project>(
      'INSERT INTO projects (name) VALUES ($1) RETURNING id::text, name',
      [input.projectName.trim()],
    )
    await tx.query(
      "INSERT INTO project_members (project_id, user_id, role) VALUES ($1, $2, 'admin')",
      [project.id, user.id],
    )
    const token = await createToken(tx, project.id, user.id, 'Web session')
    return { token, user, project, role: 'admin' as Role }
  })
}

/** Projects a user belongs to, ordered by name. */
export function listUserProjects(db: Queryable, userId: string): Promise<UserProject[]> {
  return db.query<UserProject>(
    `SELECT p.id::text, p.name, m.role FROM project_members m JOIN projects p ON p.id = m.project_id
 WHERE m.user_id = $1 ORDER BY lower(p.name), p.id`,
    [userId],
  )
}

/** Issue a token for another project the signed-in user belongs to. */
export async function switchProject(db: Queryable, user: User, projectId: string) {
  const [chosen] = await db.query<Project & { role: Role }>(
    `SELECT p.id::text, p.name, m.role FROM project_members m JOIN projects p ON p.id = m.project_id
 WHERE m.user_id = $1 AND m.project_id = $2`,
    [user.id, projectId],
  )
  if (!chosen) throw new HttpError(404, 'Project not found')
  const token = await createToken(db, chosen.id, user.id, 'Web session')
  return {
    token,
    user,
    project: { id: chosen.id, name: chosen.name },
    role: chosen.role,
  }
}

/** Personal/CI API tokens of a user on a project, newest first. */
export function listApiTokens(
  db: Queryable,
  projectId: string,
  userId: string,
): Promise<ApiTokenInfo[]> {
  return db.query<ApiTokenInfo>(
    `SELECT id::text, name, prefix,
 round(extract(epoch FROM created_at) * 1000)::float8 AS created,
 round(extract(epoch FROM last_used_at) * 1000)::float8 AS "lastUsed",
 round(extract(epoch FROM revoked_at) * 1000)::float8 AS revoked
 FROM api_tokens WHERE project_id = $1 AND user_id = $2 ORDER BY created_at DESC, id`,
    [projectId, userId],
  )
}

/** Create a named API token for a project member and return it once. */
export async function createNamedApiToken(
  db: Queryable,
  projectId: string,
  userId: string,
  name: string,
): Promise<ApiTokenInfo & { token: string }> {
  const token = 'mlw_' + randomBytes(32).toString('base64url')
  const [row] = await db.query<ApiTokenInfo>(
    `INSERT INTO api_tokens (project_id, user_id, name, token_hash, prefix)
 VALUES ($1, $2, $3, $4, $5)
 RETURNING id::text, name, prefix,
 round(extract(epoch FROM created_at) * 1000)::float8 AS created,
 round(extract(epoch FROM last_used_at) * 1000)::float8 AS "lastUsed",
 round(extract(epoch FROM revoked_at) * 1000)::float8 AS revoked`,
    [projectId, userId, name, hashToken(token), token.slice(0, 10)],
  )
  return { ...row, token }
}

/** Revoke one of a user's API tokens on a project. */
export async function revokeApiToken(
  db: Queryable,
  projectId: string,
  userId: string,
  tokenId: string,
) {
  const rows = await db.query(
    `UPDATE api_tokens SET revoked_at = now()
 WHERE project_id = $1 AND user_id = $2 AND id = $3 AND revoked_at IS NULL RETURNING id`,
    [projectId, userId, tokenId],
  )
  return rows.length > 0
}
