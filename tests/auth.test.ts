import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { createProject, createToken, hashToken, requireRole } from '../cloud/auth.ts'
import { openDb } from '../cloud/db.ts'
import { dbBackend } from '../cloud/dbbackend.ts'
import { migrate, migrationsDir } from '../cloud/migrate.ts'
import { bootCloud } from '../cloud/testing.ts'
import { startWorker, type Worker } from '../cloud/worker.ts'
import { start as startLocal } from '../server/index.ts'
import { memoryStore } from '../server/cloud.ts'
import { timeouts } from '../server/engine.ts'
import { SCHEMA_VERSION, createStep, type Step } from '../src/definition.ts'
import { stepLinkHash, type CloudRun } from '../src/cloud.ts'

timeouts.step = 800

const steps: Step[] = [
  createStep({ action: 'Open', target: '.', value: '' }),
  createStep({ action: 'Check visible', target: { by: 'text', value: 'Hello' }, value: '' }),
  createStep({ action: 'Check visible', target: { by: 'text', value: 'Missing' }, value: '' }),
]

async function setup(t: { after(fn: () => unknown): void }) {
  const cloud = await bootCloud()
  const site = createServer((_, res) =>
    res.writeHead(200, { 'content-type': 'text/html' }).end('<h1>Hello</h1>'),
  )
  await new Promise<void>((done) => site.listen(0, '127.0.0.1', done))
  const baseUrl = 'http://127.0.0.1:' + (site.address() as { port: number }).port + '/'
  const root = mkdtempSync(join(tmpdir(), 'mellow-auth-test-'))
  const workers: Worker[] = []
  t.after(async () => {
    await Promise.all(workers.map((w) => w.stop()))
    await cloud.close()
    site.close()
    rmSync(root, { recursive: true, force: true })
  })
  const upload = (token: string, number = 1) =>
    cloud.call('/v1/tests/basket/versions/' + number, {
      method: 'PUT',
      token,
      body: {
        schema: SCHEMA_VERSION,
        name: 'Basket',
        steps,
        test: 'basket',
        number,
        summary: 'Version ' + number,
        created: Date.now(),
        revision: number,
      },
    })
  async function settle(id: string): Promise<CloudRun> {
    for (let i = 0; i < 300; i++) {
      const r: CloudRun = (await cloud.call('/v1/runs/' + id)).body
      if (!['queued', 'running'].includes(r.status)) return r
      await new Promise((done) => setTimeout(done, 50))
    }
    throw Error('Run did not finish')
  }
  /** Add a member with the admin token and sign them in. */
  async function member(email: string, role: string) {
    const added = await cloud.call('/v1/members', { body: { email, role } })
    assert.equal(added.status, 201, JSON.stringify(added.body))
    const signedIn = await cloud.call('/v1/sign-in', {
      token: '',
      body: { email, password: added.body.password },
    })
    assert.equal(signedIn.status, 200, JSON.stringify(signedIn.body))
    return { ...signedIn.body, password: added.body.password as string }
  }
  const startWorkers = () =>
    workers.push(startWorker({ backend: dbBackend(cloud), root, pollMs: 30 }))
  return { cloud, baseUrl, upload, settle, member, startWorkers }
}

test('users sign in; passwords and tokens are stored as hashes', async (t) => {
  const { cloud } = await setup(t)
  const { project, password, token } = await createProject(cloud.db, 'Shop', {
    email: 'Ada@Example.com',
  })
  assert.ok(password && password.length >= 20)
  const signIn = (body: object) => cloud.call('/v1/sign-in', { token: '', body })

  assert.equal((await signIn({ email: 'ada@example.com', password: 'wrong' })).status, 401)
  const unknown = await signIn({ email: 'nobody@example.com', password })
  assert.equal(unknown.status, 401)
  assert.equal(unknown.body.message, 'Wrong email or password')
  // A user without a password (a project's token-only owner) cannot sign in.
  const ok = await signIn({ email: 'ADA@example.com', password })
  assert.equal(ok.status, 200, JSON.stringify(ok.body))
  assert.match(ok.body.token, /^mlw_/)
  assert.deepEqual([ok.body.project, ok.body.role], [project, 'admin'])
  const me = await cloud.call('/v1/me', { token: ok.body.token })
  assert.deepEqual(me.body, {
    user: { id: ok.body.user.id, email: 'ada@example.com', name: 'ada@example.com' },
    project,
    role: 'admin',
  })
  assert.notEqual(ok.body.token, token)

  const [user] = await cloud.db.query<{ password_hash: string }>(
    "SELECT password_hash FROM users WHERE email = 'ada@example.com'",
  )
  assert.match(user.password_hash, /^scrypt\$/)
  assert.ok(!user.password_hash.includes(password))
  const tokens = await cloud.db.query<{ token_hash: string }>(
    'SELECT token_hash FROM api_tokens WHERE project_id = $1',
    [project.id],
  )
  assert.ok(tokens.some((r) => r.token_hash === hashToken(ok.body.token)))
  assert.ok(!JSON.stringify(tokens).includes(ok.body.token))

  await t.test('a user of several projects chooses one', async () => {
    const other = await cloud.call('/v1/members', {
      token,
      body: { email: 'grace@example.com', role: 'viewer' },
    })
    const second = await createProject(cloud.db, 'Admin console', { email: 'grace@example.com' })
    assert.equal(second.password, undefined, 'an existing user keeps their password')
    const ambiguous = await signIn({ email: 'grace@example.com', password: other.body.password })
    assert.equal(ambiguous.status, 409)
    assert.deepEqual(
      ambiguous.body.projects.map((p: { name: string; role: string }) => [p.name, p.role]),
      [
        ['Admin console', 'admin'],
        ['Shop', 'viewer'],
      ],
    )
    const chosen = await signIn({
      email: 'grace@example.com',
      password: other.body.password,
      project: project.id,
    })
    assert.equal(chosen.body.role, 'viewer')
    const foreign = await signIn({
      email: 'grace@example.com',
      password: other.body.password,
      project: cloud.projectId,
    })
    assert.equal(foreign.status, 409)
  })

  await t.test('signing out revokes the token; passwords can be changed', async () => {
    const s = (await signIn({ email: 'ada@example.com', password })).body.token
    const change = (current: string, next: string) =>
      cloud.call('/v1/me/password', { token: s, body: { current, password: next } })
    assert.equal((await change('wrong', 'a much longer password')).status, 403)
    assert.equal((await change(password, 'short')).status, 400)
    assert.equal((await change(password, 'a much longer password')).status, 200)
    assert.equal((await signIn({ email: 'ada@example.com', password })).status, 401)
    assert.equal(
      (await signIn({ email: 'ada@example.com', password: 'a much longer password' })).status,
      200,
    )
    assert.equal((await cloud.call('/v1/sign-out', { token: s, body: {} })).status, 200)
    assert.equal((await cloud.call('/v1/me', { token: s })).status, 401)
  })
})

test('roles are enforced by the API; admins manage members', async (t) => {
  const { cloud, upload, member } = await setup(t)
  const viewer = await member('viewer@example.com', 'viewer')
  const tester = await member('tester@example.com', 'tester')
  const admin = cloud.token
  const env = {
    name: 'Staging',
    baseUrl: 'https://staging.example.com/',
    allowedHosts: [],
    variables: {},
    secrets: {},
    testData: null,
  }
  const status = async (token: string, path: string, method = 'GET', body?: unknown) =>
    (await cloud.call(path, { token, method, body: body ?? (method === 'GET' ? undefined : {}) }))
      .status

  // Viewers read but change nothing.
  assert.equal((await upload(viewer.token)).status, 403)
  assert.equal((await upload(tester.token)).status, 201)
  for (const path of ['/v1/tests', '/v1/tests/basket/versions/1', '/v1/suites', '/v1/runs'])
    assert.equal(await status(viewer.token, path), 200, path)
  const refused = await cloud.call('/v1/suites', {
    token: viewer.token,
    body: { name: 'Smoke', tests: [{ test: 'basket' }] },
  })
  assert.deepEqual(
    [refused.status, refused.body.message],
    [403, 'Only project testers and admins can do this'],
  )
  const run = { testId: 'basket', target: { baseUrl: 'https://shop.example.com/' } }
  assert.equal(await status(viewer.token, '/v1/runs', 'POST', run), 403)
  assert.equal(await status(viewer.token, '/v1/runs/preview', 'POST', run), 200)

  // Testers author and run tests; environments, worker tokens and access are for admins.
  const suite = await cloud.call('/v1/suites', {
    token: tester.token,
    body: { name: 'Smoke', tests: [{ test: 'basket' }] },
  })
  assert.equal(suite.status, 201)
  const started = await cloud.call('/v1/runs', { token: tester.token, body: run })
  assert.equal(started.status, 201)
  assert.equal(await status(viewer.token, '/v1/runs/' + started.body.id + '/cancel', 'POST'), 403)
  assert.equal(await status(tester.token, '/v1/runs/' + started.body.id + '/cancel', 'POST'), 200)
  for (const token of [viewer.token, tester.token]) {
    assert.equal(await status(token, '/v1/environments', 'POST', env), 403)
    assert.equal(await status(token, '/v1/worker-tokens'), 403)
    assert.equal(await status(token, '/v1/worker-tokens', 'POST', { pool: 'onprem' }), 403)
    assert.equal(await status(token, '/v1/members'), 403)
    assert.equal(
      await status(token, '/v1/members', 'POST', { email: 'x@example.com', role: 'admin' }),
      403,
    )
  }
  const created = await cloud.call('/v1/environments', { token: admin, body: env })
  assert.equal(created.status, 201)
  assert.equal(await status(viewer.token, '/v1/environments/' + created.body.id), 200)
  for (const method of ['PUT', 'DELETE'])
    assert.equal(
      await status(tester.token, '/v1/environments/' + created.body.id, method, env),
      403,
    )
  assert.equal(await status(admin, '/v1/worker-tokens', 'POST', { pool: 'onprem' }), 201)

  await t.test('admins change roles; the next request uses the new role', async () => {
    const members = (await cloud.call('/v1/members')).body
    assert.deepEqual(
      members.map((m: { email: string; role: string }) => [m.email, m.role]),
      [
        [null, 'admin'],
        ['viewer@example.com', 'viewer'],
        ['tester@example.com', 'tester'],
      ],
    )
    const promote = await cloud.call('/v1/members/' + viewer.user.id, {
      method: 'PUT',
      body: { role: 'tester' },
    })
    assert.equal(promote.body.role, 'tester')
    assert.equal((await upload(viewer.token, 2)).status, 201)
    // Adding an existing user by email changes their role and creates no password.
    const again = await cloud.call('/v1/members', {
      body: { email: 'viewer@example.com', role: 'viewer' },
    })
    assert.deepEqual(
      [again.status, again.body.password, again.body.member.role],
      [200, undefined, 'viewer'],
    )
    assert.equal((await upload(viewer.token, 3)).status, 403)
  })

  await t.test('a project keeps an admin; removed members lose access at once', async () => {
    const owner = (await cloud.call('/v1/me')).body.user.id
    const self = await cloud.call('/v1/members/' + owner, {
      method: 'PUT',
      body: { role: 'tester' },
    })
    assert.equal(self.status, 409)
    assert.equal((await cloud.call('/v1/members/' + owner, { method: 'DELETE' })).status, 409)
    const removed = await cloud.call('/v1/members/' + tester.user.id, { method: 'DELETE' })
    assert.equal(removed.status, 200)
    assert.equal((await cloud.call('/v1/tests', { token: tester.token })).status, 401)
    const [{ n }] = await cloud.db.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM api_tokens WHERE user_id = $1',
      [tester.user.id],
    )
    assert.equal(n, 0)
    // Signing in again finds no project.
    const back = await cloud.call('/v1/sign-in', {
      token: '',
      body: { email: 'tester@example.com', password: tester.password },
    })
    assert.equal(back.status, 409)
    assert.deepEqual(back.body.projects, [])
  })

  await t.test('requireRole reads the role from the database', async () => {
    const { project, user } = { project: cloud.projectId, user: viewer.user.id }
    assert.equal(await requireRole(cloud.db, user, project, 'viewer'), 'viewer')
    await assert.rejects(requireRole(cloud.db, user, project, 'tester'), { status: 403 })
    const other = await cloud.project('Other')
    await assert.rejects(requireRole(cloud.db, user, other.project.id, 'viewer'), { status: 404 })
  })
})

test('reruns and evidence re-check the role; step links open for members only', async (t) => {
  const { cloud, baseUrl, upload, settle, member, startWorkers } = await setup(t)
  const tester = await member('tester@example.com', 'tester')
  const viewer = await member('viewer@example.com', 'viewer')
  assert.equal((await upload(cloud.token)).status, 201)
  startWorkers()
  const started = await cloud.call('/v1/runs', { body: { testId: 'basket', target: { baseUrl } } })
  const failed = await settle(started.body.id)
  assert.equal(failed.status, 'failed')
  const attempt = failed.items[0].attempts[0].id
  const evidence = `/v1/runs/${failed.id}/attempts/${attempt}/evidence`
  const rerun = { rerun: { runId: failed.id } }

  await t.test('a demoted tester cannot start a rerun', async () => {
    const first = await cloud.call('/v1/runs', { token: tester.token, body: rerun })
    assert.equal(first.status, 201, JSON.stringify(first.body))
    await settle(first.body.id)
    await cloud.call('/v1/members/' + tester.user.id, { method: 'PUT', body: { role: 'viewer' } })
    for (const body of [rerun, { failures: { runId: failed.id } }]) {
      const again = await cloud.call('/v1/runs', { token: tester.token, body })
      assert.equal(again.status, 403, JSON.stringify(body))
    }
  })

  await t.test('evidence is fetched by members only', async () => {
    const m = await cloud.call(evidence, { token: viewer.token })
    assert.equal(m.status, 200)
    assert.ok(m.body.objects.length > 0)
    const other = await cloud.project('Other team')
    assert.equal((await cloud.call(evidence, { token: other.token })).status, 404)
    // The demoted tester still reads it as a viewer; once removed they get nothing.
    assert.equal((await cloud.call(evidence, { token: tester.token })).status, 200)
    await cloud.call('/v1/members/' + tester.user.id, { method: 'DELETE' })
    assert.equal((await cloud.call(evidence, { token: tester.token })).status, 401)
    const object = await cloud.call(evidence + '/' + m.body.objects[0].name, {
      token: tester.token,
    })
    assert.equal(object.status, 401)
  })

  await t.test('the desktop app signs in and opens a shared step link', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mellow-auth-local-'))
    const credentials = memoryStore()
    const local = await startLocal(0, dir, { credentials })
    const browser = await chromium.launch()
    t.after(async () => {
      await browser.close()
      await local.app.close()
      rmSync(dir, { recursive: true, force: true })
    })
    const api = async (path: string, body?: unknown, method = body ? 'POST' : 'GET') => {
      const r = await fetch(local.origin + '/api/' + path, {
        method,
        headers: { 'x-mellow': '1', ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      return { status: r.status, body: (await r.json()) as any }
    }
    const url = cloud.url.replace(/\/$/, '')
    const p = await browser.newPage()
    p.setDefaultTimeout(7500)
    const errors: string[] = []
    p.on('pageerror', (e) => errors.push(e.message))
    // Step 2 ran and passed; the report would otherwise open at the failure, step 3.
    const link = stepLinkHash({ runId: failed.id, attemptId: attempt, stepId: steps[1].id })

    // Not connected: the app asks to sign in first.
    await p.goto(local.origin + '/' + link)
    await p.getByText('Sign in to open the shared report step.').waitFor()

    // Signing in through the app; a wrong password is refused.
    const wrong = await api('cloud/sign-in', {
      url,
      email: 'viewer@example.com',
      password: 'nope',
    })
    assert.equal(wrong.status, 401)
    await p.getByLabel('Cloud API URL').fill(url)
    await p.getByLabel('Email').fill('viewer@example.com')
    await p.getByLabel('Password').fill(viewer.password)
    await p.getByRole('button', { name: 'Sign in', exact: true }).click()
    await p.getByText('as viewer@example.com · viewer').waitFor()
    const status = (await api('cloud')).body
    assert.deepEqual([status.project, status.role], ['Test project', 'viewer'])
    const session = (await credentials.load())!
    assert.equal(session.session, true)

    // Signed in, the link opens the report at its step.
    const report = p.getByLabel('Attempt report')
    const current = report.locator('[aria-current="step"]')
    await current.getByText(/2\. Check visible/).waitFor()
    await report.getByAltText('After step 2').waitFor()
    // Sharing the step selected now gives a link to it.
    await report.getByRole('button', { name: /3\. Check visible/ }).click()
    await report.getByRole('button', { name: 'Share step 3' }).click()
    assert.equal(
      await report.getByLabel('Step link').inputValue(),
      local.origin +
        '/' +
        stepLinkHash({ runId: failed.id, attemptId: attempt, stepId: steps[2].id }),
    )

    // Another project's member gets no report.
    await credentials.save({ url, token: (await cloud.project('Elsewhere')).token })
    await p.goto('about:blank')
    await p.goto(local.origin + '/' + link)
    await p.getByText('You cannot open the shared step: Run not found').waitFor()
    assert.equal(await p.getByLabel('Attempt report').count(), 0)

    // Disconnecting a signed-in session signs it out in the cloud.
    await credentials.save(session)
    assert.equal((await api('cloud', undefined, 'DELETE')).status, 200)
    assert.equal((await cloud.call('/v1/me', { token: session.token })).status, 401)
    assert.deepEqual(errors, [])
  })
})

test('tokens created before users act for an admin owner after migrating', async (t) => {
  // Migrate a database to just before #25, create a project token the old way, then finish.
  const before = mkdtempSync(join(tmpdir(), 'mellow-migrations-'))
  const db = await openDb()
  t.after(async () => {
    await db.close()
    rmSync(before, { recursive: true, force: true })
  })
  for (const f of readdirSync(migrationsDir))
    if (f < '0250') cpSync(join(migrationsDir, f), join(before, f))
  await migrate(db, before)
  const [{ id }] = await db.query<{ id: string }>(
    "INSERT INTO projects (name) VALUES ('Legacy') RETURNING id::text",
  )
  await db.query(
    "INSERT INTO api_tokens (project_id, name, token_hash, prefix) VALUES ($1, 'Old', $2, 'mlw_old')",
    [id, hashToken('mlw_old_token')],
  )
  assert.ok((await migrate(db)).includes('0250_auth'))
  const [owner] = await db.query<{ user: string; role: string }>(
    `SELECT m.user_id::text AS user, m.role FROM api_tokens t
 JOIN project_members m ON m.project_id = t.project_id AND m.user_id = t.user_id`,
  )
  assert.equal(owner.role, 'admin')
  assert.equal(await requireRole(db, owner.user, id, 'admin'), 'admin')
  // New tokens need a member.
  await assert.rejects(createToken(db, id, crypto.randomUUID()))
})
