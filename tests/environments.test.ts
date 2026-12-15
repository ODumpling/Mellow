import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { bootCloud } from '../cloud/testing.ts'
import { loadRevision } from '../cloud/environments.ts'
import {
  envSecrets,
  fingerprint,
  projectSecretVar,
  resolveSecrets,
  SecretError,
} from '../cloud/secrets.ts'
import { egressProxy, guardHosts, hostMatches, urlAllowed } from '../cloud/hostguard.ts'
import { memoryStore } from '../server/cloud.ts'
import { start } from '../server/index.ts'
import type { CloudEnvironment, EnvironmentInput, ResolvedDestination } from '../src/cloud.ts'

const staging: EnvironmentInput = {
  name: 'Staging',
  baseUrl: 'https://staging.example.com/shop',
  allowedHosts: ['api.example.com', '*.cdn.example.com'],
  variables: { username: 'ada' },
  secrets: { password: 'env:STAGING_PASSWORD' },
  testData: { name: 'Seeded shop', data: { customer: 'ada@example.com' } },
  workerPool: null,
}
const key = 'test-fingerprint-key-0123456789'

test('cloud environments: CRUD, revisions, secret references and the resolved destination', async (t) => {
  const cloud = await bootCloud()
  t.after(() => cloud.close())
  const { call } = cloud
  let env: CloudEnvironment

  await t.test('create writes revision 1; updates write new revisions', async () => {
    const created = await call('/v1/environments', { body: staging })
    assert.equal(created.status, 201, JSON.stringify(created.body))
    env = created.body
    assert.deepEqual(
      [env.revision, env.secrets, env.testData?.name],
      [1, staging.secrets, 'Seeded shop'],
    )
    // Identical input is not a change.
    const same = await call('/v1/environments/' + env.id, { method: 'PUT', body: staging })
    assert.equal(same.body.revision, 1)
    const moved = { ...staging, baseUrl: 'https://staging2.example.com', variables: {} }
    const updated = await call('/v1/environments/' + env.id, { method: 'PUT', body: moved })
    assert.equal(updated.status, 200, JSON.stringify(updated.body))
    assert.equal(updated.body.revision, 2)
    const history = (await call('/v1/environments/' + env.id + '/revisions')).body
    assert.deepEqual(
      history.map((r: CloudEnvironment) => [r.revision, r.baseUrl]),
      [
        [2, 'https://staging2.example.com'],
        [1, 'https://staging.example.com/shop'],
      ],
    )
    assert.equal((await call('/v1/environments')).body.length, 1)
    assert.equal((await call('/v1/environments/' + env.id)).body.revision, 2)
    // Revisions are immutable in the table itself.
    await assert.rejects(
      cloud.db.query("UPDATE environment_revisions SET name = 'x'"),
      /cannot be changed/,
    )
    const dup = await call('/v1/environments', { body: { ...staging, name: 'staging' } })
    assert.equal(dup.status, 409)
  })

  await t.test('secret values are refused; only references are stored', async () => {
    for (const secrets of [
      { password: 'hunter2' },
      { password: 'Sup3r secret!' },
      { password: 'env:not a name' },
    ]) {
      const r = await call('/v1/environments', { body: { ...staging, name: 'X', secrets } })
      assert.equal(r.status, 400, JSON.stringify(secrets))
      assert.match(r.body.message, /secret reference/)
    }
    // Unknown fields such as a values map are refused too.
    const extra = await call('/v1/environments', {
      body: { ...staging, name: 'X', secretValues: { password: 'hunter2' } },
    })
    assert.equal(extra.status, 400)
    const clash = await call('/v1/environments', {
      body: { ...staging, name: 'X', variables: { password: 'x' } },
    })
    assert.equal(clash.status, 400)
    const host = await call('/v1/environments', {
      body: { ...staging, name: 'X', allowedHosts: ['https://api.example.com'] },
    })
    assert.equal(host.status, 400)
    const stored = await cloud.db.query('SELECT secret_refs FROM environment_revisions')
    assert.ok(!JSON.stringify(stored).includes('hunter2'))
  })

  await t.test('resolved destination lists names and references, never values', async () => {
    const secretVar = projectSecretVar(cloud.projectId, 'STAGING_PASSWORD')
    process.env[secretVar] = 'never-shown'
    t.after(() => delete process.env[secretVar])
    const now: ResolvedDestination = (await call('/v1/environments/' + env.id + '/resolved')).body
    assert.deepEqual(now, {
      environment: env.id,
      name: 'Staging',
      revision: 2,
      current: true,
      baseUrl: 'https://staging2.example.com',
      allowedHosts: ['staging2.example.com', 'api.example.com', '*.cdn.example.com'],
      variables: [],
      secrets: [{ name: 'password', ref: 'env:STAGING_PASSWORD', resolved: 'at execution' }],
      testData: 'Seeded shop',
      workerPool: null,
    })
    const first = (await call('/v1/environments/' + env.id + '/resolved?revision=1')).body
    assert.deepEqual([first.revision, first.current, first.variables], [1, false, ['username']])
    assert.equal((await call('/v1/environments/' + env.id + '/resolved?revision=9')).status, 404)
    for (const path of ['', '/revisions', '/resolved'])
      assert.ok(
        !JSON.stringify((await call('/v1/environments/' + env.id + path)).body).includes(
          'never-shown',
        ),
      )
  })

  await t.test('projects are isolated', async () => {
    const other = await cloud.project('Other')
    assert.deepEqual((await call('/v1/environments', { token: other.token })).body, [])
    for (const path of ['', '/revisions', '/resolved'])
      assert.equal(
        (await call('/v1/environments/' + env.id + path, { token: other.token })).status,
        404,
      )
    const put = await call('/v1/environments/' + env.id, {
      method: 'PUT',
      body: staging,
      token: other.token,
    })
    assert.equal(put.status, 404)
    await assert.rejects(loadRevision(cloud.db, other.project.id, env.id), /not found/)
  })

  await t.test('worker snapshot and secret resolution', async () => {
    const snap = await loadRevision(cloud.db, cloud.projectId, env.id, 1)
    assert.deepEqual(snap, {
      environmentId: env.id,
      revision: 1,
      name: 'Staging',
      baseUrl: 'https://staging.example.com/shop',
      allowedHosts: ['staging.example.com', 'api.example.com', '*.cdn.example.com'],
      variables: { username: 'ada' },
      secretRefs: { password: 'env:STAGING_PASSWORD' },
      testData: { name: 'Seeded shop', data: { customer: 'ada@example.com' } },
      workerPool: null,
    })
    assert.equal((await loadRevision(cloud.db, cloud.projectId, env.id)).revision, 2)
    const staging = (value?: string) =>
      envSecrets(cloud.projectId, {
        [projectSecretVar(cloud.projectId, 'STAGING_PASSWORD')]: value,
      })
    const a = await resolveSecrets(snap, staging('pw-1'), key)
    assert.deepEqual(a.values, { password: 'pw-1' })
    assert.equal(a.fingerprints.password, fingerprint(key, 'env:STAGING_PASSWORD', 'pw-1'))
    assert.match(a.fingerprints.password, /^[0-9a-f]{64}$/)
    assert.ok(!a.fingerprints.password.includes('pw-1'))
    const same = await resolveSecrets(snap, staging('pw-1'), key)
    const changed = await resolveSecrets(snap, staging('pw-2'), key)
    assert.equal(same.fingerprints.password, a.fingerprints.password)
    assert.notEqual(changed.fingerprints.password, a.fingerprints.password)
    await assert.rejects(resolveSecrets(snap, staging(), key), (e: Error) => {
      assert.ok(e instanceof SecretError)
      assert.match(e.message, /env:STAGING_PASSWORD is not available/)
      return true
    })
    await assert.rejects(resolveSecrets(snap, staging('x'), undefined), /MELLOW_FINGERPRINT_KEY/)
    // Secrets resolve on the worker only: nothing the API serves imports the resolver.
    const served = ['cloud/app.ts', ...readdirSync('cloud/routes').map((f) => 'cloud/routes/' + f)]
    for (const f of served) assert.doesNotMatch(readFileSync(f, 'utf8'), /secrets\.ts/, f)
  })

  await t.test("env secrets resolve only the project's own prefixed variables", async () => {
    const a = crypto.randomUUID()
    const b = crypto.randomUUID()
    const workerEnv = {
      DATABASE_URL: 'postgres://worker-credentials',
      [projectSecretVar(a, 'PASSWORD')]: 'secret-of-a',
      [projectSecretVar(b, 'PASSWORD')]: 'secret-of-b',
    }
    assert.match(projectSecretVar(a, 'PASSWORD'), /^MELLOW_SECRET_[0-9A-F]{32}__PASSWORD$/)
    const resolveA = (ref: string) =>
      resolveSecrets({ secretRefs: { s: ref } }, envSecrets(a, workerEnv), key)
    assert.deepEqual((await resolveA('env:PASSWORD')).values, { s: 'secret-of-a' })
    for (const ref of [
      'env:DATABASE_URL',
      'env:' + projectSecretVar(b, 'PASSWORD'),
      'env:' + projectSecretVar(a, 'PASSWORD'),
    ])
      await assert.rejects(resolveA(ref), /is not available on this worker/, ref)
  })

  await t.test('deleting hides the environment but keeps its revisions loadable', async () => {
    assert.equal((await call('/v1/environments/' + env.id, { method: 'DELETE' })).status, 200)
    assert.deepEqual((await call('/v1/environments')).body, [])
    assert.equal((await call('/v1/environments/' + env.id + '/resolved')).status, 404)
    assert.equal((await loadRevision(cloud.db, cloud.projectId, env.id, 2)).revision, 2)
    await assert.rejects(loadRevision(cloud.db, cloud.projectId, env.id), /not found/)
    // The name is free again.
    assert.equal((await call('/v1/environments', { body: staging })).status, 201)
  })
})

test('desktop app passes cloud environments through', async (t) => {
  const cloud = await bootCloud()
  const dir = mkdtempSync(join(tmpdir(), 'mellow-envs-'))
  const app = await start(0, dir, { credentials: memoryStore() })
  t.after(async () => {
    await app.app.close()
    await cloud.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const api = async (path: string, body?: unknown, method = body ? 'POST' : 'GET') => {
    const r = await fetch(app.origin + '/api/' + path, {
      method,
      headers: { 'x-mellow': '1', ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: r.status, body: (await r.json()) as any }
  }
  assert.match((await api('cloud/environments')).body.message, /Connect to the cloud first/)
  assert.equal((await api('cloud', { url: cloud.url, token: cloud.token })).status, 200)
  const created = await api('cloud/environments', staging)
  assert.equal(created.status, 200, JSON.stringify(created.body))
  const edited = await api(
    'cloud/environments/' + created.body.id,
    { ...staging, allowedHosts: [] },
    'PUT',
  )
  assert.equal(edited.body.revision, 2)
  const d = await api('cloud/environments/' + created.body.id + '/resolved?revision=1')
  assert.deepEqual([d.body.revision, d.body.allowedHosts.length], [1, 3])
  assert.equal((await api('cloud/environments')).body.length, 1)
  const refused = await api('cloud/environments', {
    ...staging,
    name: 'B',
    secrets: { p: 'hunter2' },
  })
  assert.equal(refused.status, 400)
  assert.match(refused.body.message, /secret reference/)
})

test('host guard: patterns and a real browser blocked from off-list hosts', async (t) => {
  assert.ok(hostMatches('a.cdn.example.com', ['*.cdn.example.com']))
  assert.ok(!hostMatches('cdn.example.com', ['*.cdn.example.com']))
  assert.ok(!hostMatches('evilexample.com', ['*.example.com']))
  assert.ok(hostMatches('API.example.com', ['api.example.com']))
  assert.ok(urlAllowed('data:text/plain,hi', []))
  assert.ok(urlAllowed('about:blank', []))
  assert.ok(!urlAllowed('file:///etc/passwd', ['localhost']))

  // Two local servers: 127.0.0.1 is allowed, localhost is not.
  const hits: string[] = []
  const listen = (body: (port: number) => string) =>
    new Promise<Server>((resolve) => {
      const s = createServer((req, res) => {
        hits.push(req.headers.host + req.url!)
        res.setHeader('content-type', 'text/html')
        res.end(body((s.address() as AddressInfo).port))
      })
      s.listen(0, '127.0.0.1', () => resolve(s))
    })
  const outside = await listen(() => '<p>outside</p>')
  const offPort = (outside.address() as AddressInfo).port
  const inside = await listen(
    () =>
      `<p>inside</p><img src="http://localhost:${offPort}/pixel.png">
<script>new WebSocket('ws://localhost:${offPort}/ws').onclose = (e) => window.wsClosed = e.code
fetch('http://localhost:${offPort}/api').then(() => document.title = 'leaked', () => document.title = 'blocked')</script>`,
  )
  const onPort = (inside.address() as AddressInfo).port
  const browser = await chromium.launch()
  t.after(async () => {
    await browser.close()
    inside.close()
    outside.close()
  })
  const context = await browser.newContext({ serviceWorkers: 'block' })
  const blocked: string[] = []
  await guardHosts(context, ['127.0.0.1'], (url) => blocked.push(url))
  const page = await context.newPage()
  await page.goto(`http://127.0.0.1:${onPort}/`)
  await page.waitForFunction(() => document.title)
  assert.equal(await page.title(), 'blocked')
  const ws = await page.waitForFunction(() => (window as any).wsClosed)
  assert.equal(await ws.jsonValue(), 1008)
  assert.ok(blocked.includes(`ws://localhost:${offPort}/ws`), blocked.join())
  await assert.rejects(page.goto(`http://localhost:${offPort}/`), /ERR_BLOCKED_BY_CLIENT/)
  assert.ok(blocked.includes(`http://localhost:${offPort}/api`), blocked.join())
  assert.ok(blocked.includes(`http://localhost:${offPort}/`), blocked.join())
  assert.ok(blocked.includes(`http://localhost:${offPort}/pixel.png`), blocked.join())
  // The off-list server never saw a request.
  assert.deepEqual(
    hits.filter((h) => h.startsWith('localhost')),
    [],
  )
  assert.ok(hits.includes(`127.0.0.1:${onPort}/`))
})

test('the egress proxy refuses redirect hops to hosts outside the list', async (t) => {
  // Routing never sees redirect hops: 127.0.0.1 is allowed and redirects to localhost, which is not.
  const hits: string[] = []
  const listen = (handle: (url: string, res: ServerResponse) => void) =>
    new Promise<Server>((resolve) => {
      const s = createServer((req, res) => {
        hits.push(req.headers.host + req.url!)
        handle(req.url!, res)
      })
      s.listen(0, '127.0.0.1', () => resolve(s))
    })
  const outside = await listen((_, res) => res.end('outside'))
  const offPort = (outside.address() as AddressInfo).port
  const inside = await listen((url, res) =>
    url === '/go'
      ? res.writeHead(302, { location: `http://localhost:${offPort}/secret` }).end()
      : res.writeHead(200, { 'content-type': 'text/html' }).end('<p>inside</p>'),
  )
  const onPort = (inside.address() as AddressInfo).port
  const proxy = await egressProxy(['127.0.0.1'])
  const browser = await chromium.launch()
  t.after(async () => {
    await browser.close()
    await proxy.close()
    inside.close()
    outside.close()
  })
  const context = await browser.newContext({
    serviceWorkers: 'block',
    proxy: { server: proxy.server },
  })
  await guardHosts(context, ['127.0.0.1'])
  const page = await context.newPage()
  await page.goto(`http://127.0.0.1:${onPort}/`)
  assert.equal(await page.textContent('p'), 'inside')
  const hop = await page.goto(`http://127.0.0.1:${onPort}/go`).catch((e: Error) => e)
  // The refused hop fails the navigation, so an Open step on it fails too.
  assert.ok(hop instanceof Error, String(hop))
  assert.ok(hits.includes(`127.0.0.1:${onPort}/go`), hits.join())
  assert.deepEqual(
    hits.filter((h) => h.startsWith('localhost')),
    [],
  )
})
