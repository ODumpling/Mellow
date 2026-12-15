import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { roles, signIn as signInInput, type CloudMe } from '../../src/cloud.ts'
import { adminSettingsInput, createApiTokenInput, signUpInput } from '../../src/integrations.ts'
import type { CloudDeps } from '../app.ts'
import {
  addMember,
  allow,
  createNamedApiToken,
  getAuthConfig,
  hashPassword,
  hashToken,
  listApiTokens,
  listMembers,
  revokeApiToken,
  setAllowRegistration,
  signIn,
  signUp,
  verifyPassword,
} from '../auth.ts'
import type { Queryable } from '../db.ts'
import { HttpError, notFound } from '../errors.ts'

// The signed-in user, their project and its members. Admins manage access: they add members
// (a new user gets a generated password, shown once), change roles and remove members, whose
// tokens for the project stop working at once. A project always keeps at least one admin.

const role = z.enum(roles)
const userId = z.object({ userId: z.uuid() })

export const projectRoutes: FastifyPluginAsync<CloudDeps> = async (app, { db }) => {
  /** The project the token belongs to. The desktop app calls this to verify a token. */
  app.get('/project', async (req) => req.project)

  /** Who the token acts for and their role. */
  app.get('/me', async (req): Promise<CloudMe> => ({
    user: req.user,
    project: req.project,
    role: req.role,
  }))

  /** Revoke the token of this request. */
  app.post('/sign-out', async (req) => {
    const token = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '')![1]
    await db.query('UPDATE api_tokens SET revoked_at = now() WHERE token_hash = $1', [
      hashToken(token),
    ])
    return { signedOut: true }
  })

  /** Change the signed-in user's password. */
  app.post('/me/password', async (req) => {
    const body = z
      .object({ current: z.string().max(200), password: z.string().min(12).max(200) })
      .parse(req.body)
    const [u] = await db.query<{ hash: string | null }>(
      'SELECT password_hash AS hash FROM users WHERE id = $1',
      [req.user.id],
    )
    if (!(await verifyPassword(body.current, u?.hash ?? null)))
      throw new HttpError(403, 'The current password is wrong')
    await db.query('UPDATE users SET password_hash = $2 WHERE id = $1', [
      req.user.id,
      await hashPassword(body.password),
    ])
    return { changed: true }
  })

  app.get('/members', { preHandler: allow('admin') }, async (req) =>
    listMembers(db, req.project.id),
  )

  /** Add a member by email (optionally creating a new account with a chosen password), or change an existing member's role. */
  app.post('/members', { preHandler: allow('admin') }, async (req, reply) => {
    const body = z
      .object({
        email: z.email().trim().toLowerCase(),
        name: z.string().trim().max(150).optional(),
        role,
        password: z.string().min(12, 'Use at least 12 characters').max(200).optional(),
      })
      .strict()
      .parse(req.body)
    const r = await db.transaction(async (tx) => {
      await keepAnAdmin(tx, req.project.id, body.email, body.role)
      return addMember(tx, req.project.id, body)
    })
    return reply.code(r.created ? 201 : 200).send(r)
  })

  app.put('/members/:userId', { preHandler: allow('admin') }, async (req) => {
    const { userId: user } = userId.parse(req.params)
    const body = z.object({ role }).strict().parse(req.body)
    return db.transaction(async (tx) => {
      const [m] = await listMembers(tx, req.project.id, user)
      if (!m) throw notFound('Member')
      await keepAnAdmin(tx, req.project.id, user, body.role)
      await tx.query(
        'UPDATE project_members SET role = $3 WHERE project_id = $1 AND user_id = $2',
        [req.project.id, user, body.role],
      )
      return (await listMembers(tx, req.project.id, user))[0]
    })
  })

  /** Remove a member. Their tokens for this project are deleted with the membership. */
  app.delete('/members/:userId', { preHandler: allow('admin') }, async (req) => {
    const { userId: user } = userId.parse(req.params)
    return db.transaction(async (tx) => {
      await keepAnAdmin(tx, req.project.id, user)
      const rows = await tx.query(
        'DELETE FROM project_members WHERE project_id = $1 AND user_id = $2 RETURNING user_id',
        [req.project.id, user],
      )
      if (!rows.length) throw notFound('Member')
      return { removed: true }
    })
  })

  /** The signed-in member's own API tokens for this project. */
  app.get('/tokens', async (req) => listApiTokens(db, req.project.id, req.user.id))

  /** Create a named API token (e.g. for GitHub Actions or Azure Pipelines). Shown once. */
  app.post('/tokens', async (req, reply) => {
    const { name } = createApiTokenInput.parse(req.body)
    return reply.code(201).send(await createNamedApiToken(db, req.project.id, req.user.id, name))
  })

  /** Revoke one of the signed-in member's API tokens for this project. */
  app.delete('/tokens/:id', async (req) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params)
    if (!(await revokeApiToken(db, req.project.id, req.user.id, id))) throw notFound('API token')
    return { revoked: true }
  })

  /** Admin server settings (e.g. toggle public self-registration). */
  app.get('/admin/settings', { preHandler: allow('admin') }, async () => getAuthConfig(db))

  app.put('/admin/settings', { preHandler: allow('admin') }, async (req) => {
    const { allowRegistration } = adminSettingsInput.parse(req.body)
    return setAllowRegistration(db, allowRegistration)
  })
}

/** Unauthenticated auth routes: auth config, sign-in, and self-registration. */
export const signInRoutes: FastifyPluginAsync<CloudDeps> = async (app, { db }) => {
  app.get('/auth-config', async () => getAuthConfig(db))
  app.post('/sign-in', async (req) => signIn(db, signInInput.parse(req.body)))
  app.post('/sign-up', async (req, reply) => {
    const cfg = await getAuthConfig(db)
    if (!cfg.allowRegistration)
      throw new HttpError(403, 'Self-registration is disabled by an administrator')
    return reply.code(201).send(await signUp(db, signUpInput.parse(req.body)))
  })
}

/**
 * Refuse a change that would leave the project without an admin: `who` (a user ID or email)
 * losing admin, or leaving when `role` is undefined. Locks the project's admins first, so two
 * admins demoting each other at once cannot both succeed.
 */
async function keepAnAdmin(tx: Queryable, project: string, who: string, role?: string) {
  if (role === 'admin') return
  const admins = await tx.query<{ id: string; email: string | null }>(
    `SELECT u.id::text, u.email FROM project_members m JOIN users u ON u.id = m.user_id
 WHERE m.project_id = $1 AND m.role = 'admin' FOR UPDATE OF m`,
    [project],
  )
  const id = who.toLowerCase()
  if (admins.length === 1 && (admins[0].id === id || admins[0].email === who))
    throw new HttpError(409, 'A project needs at least one admin')
}
