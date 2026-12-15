import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { execFileSync } from 'node:child_process'
import { start } from '../server/index.ts'
import { electronStore, fileStore, memoryStore, type CredentialStore } from '../server/cloud.ts'
import { bootCloud } from '../cloud/testing.ts'
import { migrate, migrationFiles } from '../cloud/migrate.ts'
import { hashToken } from '../cloud/auth.ts'
import { SCHEMA_VERSION, createStep, type Test } from '../src/definition.ts'
import type { Version } from '../src/publishing.ts'
import type { CloudListing, CloudStatus } from '../src/cloud.ts'

const open = createStep({ action: 'Open', target: '.', value: '' })
const check = (value: string) =>
  createStep({ action: 'Check visible', target: { by: 'text', value }, value: '' })
const linen = check('Linen notebook')
const version = (n: number, name = 'Basket', extra: Partial<Version> = {}): Version => ({
  schema: SCHEMA_VERSION,
  name,
  steps: [open, linen],
  test: 'test-1',
  number: n,
  summary: 'Version ' + n,
  created: 1_760_000_000_000 + n,
  revision: n,
  ...(n > 1 ? { base: n - 1 } : {}),
  ...extra,
})

test('migrations are numbered by issue and apply once', async () => {
  const files = migrationFiles()
  assert.ok(files.length >= 1)
  assert.ok(files.every((f) => /^\d{4}_[a-z0-9_]+$/.test(f.id)))
  assert.equal(files[0].id, '0180_core')
  const dir = mkdtempSync(join(tmpdir(), 'mellow-migrations-'))
  try {
    writeFileSync(join(dir, '0190_a.sql'), 'SELECT 1')
    writeFileSync(join(dir, '0190_b.sql'), 'SELECT 1')
    assert.throws(() => migrationFiles(dir), /share a number/)
    rmSync(join(dir, '0190_b.sql'))
    writeFileSync(join(dir, '190-bad.sql'), 'SELECT 1')
    assert.throws(() => migrationFiles(dir), /NNNN_slug/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  const cloud = await bootCloud()
  try {
    // bootCloud already migrated; a second run applies nothing.
    assert.deepEqual(await migrate(cloud.db), [])
    const applied = await cloud.db.query<{ id: string }>('SELECT id FROM schema_migrations')
    assert.deepEqual(
      applied.map((r) => r.id),
      files.map((f) => f.id),
    )
  } finally {
    await cloud.close()
  }
})

test('cloud API: token auth, versions and suites in Postgres', async (t) => {
  const cloud = await bootCloud()
  t.after(() => cloud.close())
  const { call } = cloud

  await t.test('rejects missing, unknown and revoked tokens', async () => {
    assert.deepEqual((await call('/health', { token: '' })).body, { ok: true, database: 'pglite' })
    const none = await call('/v1/project', { token: '' })
    assert.equal(none.status, 401)
    assert.equal((await call('/v1/tests', { token: 'mlw_nope' })).status, 401)
    assert.equal((await call('/v1/project')).body.name, 'Test project')
    // Only a hash is stored.
    const rows = await cloud.db.query<{ token_hash: string; prefix: string }>(
      'SELECT token_hash, prefix FROM api_tokens',
    )
    assert.deepEqual(rows, [
      { token_hash: hashToken(cloud.token), prefix: cloud.token.slice(0, 10) },
    ])
    assert.ok(!JSON.stringify(rows).includes(cloud.token))
    const other = await cloud.project('Revoked')
    await cloud.db.query('UPDATE api_tokens SET revoked_at = now() WHERE project_id = $1', [
      other.project.id,
    ])
    assert.equal((await call('/v1/project', { token: other.token })).status, 401)
  })

  await t.test('stores immutable versions and accepts identical re-uploads', async () => {
    const put = (v: Version) =>
      call('/v1/tests/' + v.test + '/versions/' + v.number, { method: 'PUT', body: v })
    const first = await put(version(1))
    assert.equal(first.status, 201, JSON.stringify(first.body))
    assert.deepEqual([first.body.status, first.body.version.steps], ['uploaded', 2])
    assert.equal((await put(version(1))).body.status, 'exists')
    const diverged = await put(version(1, 'Basket', { summary: 'Other' }))
    assert.equal(diverged.status, 409)
    assert.match(diverged.body.message, /different v1/)
    assert.equal((await put(version(2, 'Basket v2'))).status, 201)
    assert.equal((await put({ ...version(3), steps: [] })).status, 400)
    assert.equal(
      (await call('/v1/tests/test-1/versions/4', { method: 'PUT', body: version(3) })).status,
      400,
    )
    const got = await call('/v1/tests/test-1/versions/1')
    assert.deepEqual(got.body, version(1))
    assert.equal((await call('/v1/tests/test-1/versions/9')).status, 404)
    const list = await call('/v1/tests')
    assert.deepEqual(
      list.body.map((x: CloudListing) => [x.id, x.name, x.latest, x.versions.map((v) => v.number)]),
      [['test-1', 'Basket v2', 2, [2, 1]]],
    )
    // The table itself refuses changes.
    await assert.rejects(
      cloud.db.query("UPDATE versions SET summary = 'x'"),
      /Published versions cannot be changed/,
    )
  })

  await t.test('projects are isolated', async () => {
    const other = await cloud.project('Other')
    assert.deepEqual((await call('/v1/tests', { token: other.token })).body, [])
    assert.equal((await call('/v1/tests/test-1/versions/1', { token: other.token })).status, 404)
  })

  await t.test('suites keep ordered members and pinned versions', async () => {
    const created = await call('/v1/suites', {
      body: { name: 'Smoke', tests: [{ test: 'test-1', version: 1 }] },
    })
    assert.equal(created.status, 201, JSON.stringify(created.body))
    assert.deepEqual(created.body.tests, [{ test: 'test-1', version: 1 }])
    const updated = await call('/v1/suites/' + created.body.id, {
      method: 'PUT',
      body: { name: 'Smoke tests', tests: [{ test: 'test-1' }] },
    })
    assert.deepEqual([updated.body.name, updated.body.tests], ['Smoke tests', [{ test: 'test-1' }]])
    assert.equal((await call('/v1/suites')).body.length, 1)
    const unknown = await call('/v1/suites', { body: { name: 'Bad', tests: [{ test: 'nope' }] } })
    assert.equal(unknown.status, 400)
    const unpublished = await call('/v1/suites', {
      body: { name: 'Bad', tests: [{ test: 'test-1', version: 7 }] },
    })
    assert.equal(unpublished.status, 400)
    assert.equal((await call('/v1/suites/' + crypto.randomUUID())).status, 404)
  })
})

test('desktop publishing uploads to the cloud; another workspace lists and pulls', async (t) => {
  const cloud = await bootCloud()
  const dirs = [0, 1].map(() => mkdtempSync(join(tmpdir(), 'mellow-cloud-')))
  const stores = [memoryStore(), memoryStore()]
  const [a, b] = await Promise.all(dirs.map((d, i) => start(0, d, { credentials: stores[i] })))
  t.after(async () => {
    await a.app.close()
    await b.app.close()
    await cloud.close()
    for (const d of dirs) rmSync(d, { recursive: true, force: true })
  })
  const client = (origin: string) => {
    const call = async (path: string, body?: unknown, method = body ? 'POST' : 'GET') => {
      const r = await fetch(origin + '/api/' + path, {
        method,
        headers: { 'x-mellow': '1', ...(body ? { 'content-type': 'application/json' } : {}) },
        body: JSON.stringify(body),
      })
      return { status: r.status, body: (await r.json()) as any }
    }
    const api = async (path: string, body?: unknown, method?: string) => {
      const r = await call(path, body, method)
      assert.equal(r.status, 200, JSON.stringify(r.body))
      return r.body
    }
    const listed = async (id: string) =>
      (await api('state')).tests.find((x: Test) => x.id === id) as Test & { changed?: boolean }
    return { call, api, listed }
  }
  const A = client(a.origin),
    B = client(b.origin)
  const connect = (c: typeof A, token = cloud.token) => c.call('cloud', { url: cloud.url, token })

  const draft: Test = await A.api('tests', {
    schema: SCHEMA_VERSION,
    name: 'Notebook',
    steps: [open, check('Linen notebook')],
  })
  const id = draft.id

  await t.test('publishing without a connection stays local', async () => {
    const status: CloudStatus = await A.api('cloud')
    assert.deepEqual(status, { store: stores[0].label, secure: false })
    const r = await A.api('tests/' + id + '/publish', { summary: 'First', version: draft.version })
    assert.equal(r.cloud, undefined)
    assert.equal(r.version.number, 1)
  })

  await t.test('connecting verifies the token before storing it', async () => {
    const bad = await connect(A, 'mlw_wrong')
    assert.equal(bad.status, 400)
    assert.match(bad.body.message, /not valid/)
    assert.equal(await stores[0].load(), undefined)
    const ok = await connect(A)
    assert.equal(ok.status, 200)
    assert.deepEqual(ok.body, {
      url: cloud.url.replace(/\/$/, ''),
      project: 'Test project',
      user: 'Project owner',
      role: 'admin',
      store: stores[0].label,
      secure: false,
    })
    // The token is kept by the credential store and never sent to the UI.
    assert.equal((await stores[0].load())?.token, cloud.token)
    assert.ok(!JSON.stringify(await A.api('cloud')).includes(cloud.token))
  })

  await t.test('publish uploads the version; push uploads earlier ones', async () => {
    const x = await A.listed(id)
    const edited = await A.api('tests', { ...x, name: 'Notebook v2' })
    const r = await A.api('tests/' + id + '/publish', {
      summary: 'Rename',
      version: edited.version,
      base: 1,
    })
    assert.deepEqual(r.cloud, { ok: true, status: 'uploaded' })
    // v1 was published before connecting.
    assert.deepEqual(
      (await cloud.call('/v1/tests/' + id + '/versions')).body.map((v: Version) => v.number),
      [2],
    )
    assert.deepEqual(await A.api('cloud/push', { test: id }), { uploaded: 1, exists: 1 })
    const v2 = (await cloud.call('/v1/tests/' + id + '/versions/2')).body
    assert.deepEqual(v2, await A.api('tests/' + id + '/versions/2'))
  })

  await t.test('another workspace lists cloud versions and pulls them', async () => {
    await connect(B)
    const listing: CloudListing[] = await B.api('cloud/tests')
    const mine = listing.find((x) => x.id === id)!
    assert.deepEqual(
      [mine.name, mine.latest, mine.local, mine.pulled, mine.versions.map((v) => v.number)],
      ['Notebook v2', 2, undefined, [], [2, 1]],
    )
    // Pulling an older version first creates the test at that version.
    const first = await B.api('cloud/pull', { test: id, number: 1 })
    assert.deepEqual([first.added, first.test.name, first.test.published], [true, 'Notebook', 1])
    const second = await B.api('cloud/pull', { test: id, number: 2 })
    assert.deepEqual(
      [
        second.added,
        second.test.name,
        second.test.published,
        second.test.base,
        second.test.changed,
      ],
      [true, 'Notebook v2', 2, 2, false],
    )
    assert.deepEqual(
      await B.api('tests/' + id + '/versions/2'),
      await A.api('tests/' + id + '/versions/2'),
    )
    // Pulling again changes nothing.
    assert.equal((await B.api('cloud/pull', { test: id, number: 2 })).added, false)
    const after: CloudListing[] = await B.api('cloud/tests')
    assert.deepEqual([after[0].local, after[0].pulled], [2, [2, 1]])
    // A pulled version runs like a local one.
    const run = await B.api('runs', { test: id, env: 'demo' })
    assert.equal(run.published, 2)
  })

  await t.test('pulling keeps a draft with local changes', async () => {
    const mine = await B.listed(id)
    await B.api('tests', { ...mine, name: 'Local edit' })
    const x = await A.listed(id)
    const edited = await A.api('tests', { ...x, steps: [open, check('Basket')] })
    const r = await A.api('tests/' + id + '/publish', {
      summary: 'Check basket',
      version: edited.version,
      base: 2,
    })
    assert.equal(r.cloud.status, 'uploaded')
    const pulled = await B.api('cloud/pull', { test: id, number: 3 })
    assert.deepEqual(
      [pulled.test.name, pulled.test.published, pulled.test.base, pulled.test.changed],
      ['Local edit', 3, 2, true],
    )
    // Publishing that draft is now flagged as based on an older version.
    const stale = await B.call('tests/' + id + '/publish', {
      summary: 'Mine',
      version: pulled.test.version,
      base: 2,
    })
    assert.equal(stale.status, 409)
    assert.equal(stale.body.conflict.kind, 'stale')
  })

  await t.test('diverging versions are refused, never overwritten', async () => {
    // B publishes its own v4 on top of v3; A publishes a different v4.
    const mine = await B.listed(id)
    const bv4 = await B.api('tests/' + id + '/publish', {
      summary: 'From B',
      version: mine.version,
      base: 3,
    })
    assert.equal(bv4.cloud.status, 'uploaded')
    const x = await A.listed(id)
    const edited = await A.api('tests', { ...x, name: 'From A' })
    const av4 = await A.api('tests/' + id + '/publish', {
      summary: 'From A',
      version: edited.version,
      base: 3,
    })
    // Publishing stays local and reports the failed upload.
    assert.equal(av4.version.number, 4)
    assert.equal(av4.cloud.ok, false)
    assert.match(av4.cloud.message, /different v4/)
    const pull = await A.call('cloud/pull', { test: id, number: 4 })
    assert.equal(pull.status, 400)
    assert.match(pull.body.message, /different v4/)
  })

  await t.test('an unreachable cloud never blocks publishing', async () => {
    await stores[1].save({ url: 'http://127.0.0.1:9', token: cloud.token })
    const mine = await B.listed(id)
    const edited = await B.api('tests', { ...mine, name: 'Offline' })
    const r = await B.api('tests/' + id + '/publish', {
      summary: 'Offline',
      version: edited.version,
      base: 4,
    })
    assert.equal(r.version.number, 5)
    assert.equal(r.cloud.ok, false)
    assert.match(r.cloud.message, /Cannot reach the cloud/)
    const listing = await B.call('cloud/tests')
    assert.equal(listing.status, 400)
  })

  await t.test('disconnecting forgets the credentials', async () => {
    const status = await B.api('cloud', undefined, 'DELETE')
    assert.deepEqual(status, { store: stores[1].label, secure: false })
    assert.equal(await stores[1].load(), undefined)
    assert.match((await B.call('cloud/tests')).body.message, /Connect to the cloud first/)
  })
})

test('a restarted desktop app shows who the saved token acts for, or signs out', async (t) => {
  const cloud = await bootCloud()
  const dir = mkdtempSync(join(tmpdir(), 'mellow-restart-'))
  t.after(async () => {
    await cloud.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const status = async () => {
    // Each call is a fresh service on the same workspace, like the app after a restart.
    const local = await start(0, dir)
    try {
      const r = await fetch(local.origin + '/api/cloud', { headers: { 'x-mellow': '1' } })
      return (await r.json()) as CloudStatus
    } finally {
      await local.app.close()
    }
  }
  const saved = fileStore(join(dir, 'cloud-credentials.json'))
  const url = cloud.url.replace(/\/$/, '')
  await saved.save({ url, token: cloud.token })
  const restarted = await status()
  assert.deepEqual([restarted.url, restarted.role, restarted.user], [url, 'admin', 'Project owner'])

  // A revoked token is signed out and forgotten.
  await cloud.db.query('UPDATE api_tokens SET revoked_at = now()')
  assert.deepEqual(await status(), { store: saved.label, secure: false })
  assert.equal(await saved.load(), undefined)
})

test('a stale 401 never clears credentials a concurrent connect just saved', async (t) => {
  const cloud = await bootCloud()
  const dir = mkdtempSync(join(tmpdir(), 'mellow-stale-401-'))
  const inner = memoryStore()
  // Clearing waits until released, so a connect can land between the check and the clear.
  let release = () => {}
  let clearing: Promise<void> | undefined
  const store: CredentialStore = {
    ...inner,
    clear: () => (clearing = new Promise<void>((r) => (release = r)).then(() => inner.clear())),
  }
  const local = await start(0, dir, { credentials: store })
  t.after(async () => {
    await local.app.close()
    await cloud.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const url = cloud.url.replace(/\/$/, '')
  const call = (method: string, body?: unknown) =>
    fetch(local.origin + '/api/cloud', {
      method,
      headers: { 'x-mellow': '1', ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    }).then((r) => r.json() as Promise<CloudStatus>)
  await inner.save({ url, token: 'revoked' })
  const stale = call('GET')
  while (!clearing) await new Promise((r) => setTimeout(r, 5))
  const other = await cloud.project('Other')
  const connected = call('POST', { url, token: other.token })
  await new Promise((r) => setTimeout(r, 50))
  release()
  await stale
  assert.equal((await connected).role, 'admin')
  assert.equal((await inner.load())?.token, other.token)
})

test('credential stores: labelled fallbacks and the Electron bridge', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mellow-credentials-'))
  try {
    const file = join(dir, 'cloud-credentials.json')
    const store = fileStore(file)
    assert.equal(store.secure, false)
    assert.match(store.label, /not the OS credential store/)
    assert.match(memoryStore().label, /not the OS credential store/)
    await store.save({ url: 'http://x', token: 't' })
    if (process.platform === 'win32') {
      // File modes do nothing on Windows: the ACL grants the current user alone, nothing inherited.
      const acl = execFileSync(join(process.env.SystemRoot!, 'System32', 'icacls.exe'), [file], {
        encoding: 'utf8',
      })
      assert.equal(acl.match(/:\(/g)?.length, 1, acl)
      assert.doesNotMatch(acl, /\(I\)/, acl)
    } else assert.equal(statSync(file).mode & 0o777, 0o600)
    assert.deepEqual(await store.load(), { url: 'http://x', token: 't' })
    await store.clear()
    assert.equal(await store.load(), undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  // The Electron store asks the main process, which encrypts with safeStorage.
  const port = new EventEmitter() as EventEmitter & { postMessage(m: any): void }
  const kept = new Map<string, unknown>()
  port.postMessage = ({ credentials: { id, op, value } }) => {
    if (op === 'save') kept.set('c', value)
    if (op === 'clear') kept.delete('c')
    const reply = op === 'load' ? { id, value: kept.get('c') ?? null } : { id }
    setImmediate(() => port.emit('message', { data: { credentials: reply } }))
  }
  const bridged: CredentialStore = electronStore(port, 'macOS Keychain (Electron safeStorage)')
  assert.equal(bridged.secure, true)
  assert.equal(await bridged.load(), undefined)
  await bridged.save({ url: 'http://x', token: 'secret' })
  assert.deepEqual(await bridged.load(), { url: 'http://x', token: 'secret' })
  await bridged.clear()
  assert.equal(await bridged.load(), undefined)
  // Errors from the main process, e.g. no OS credential store, reach the caller.
  port.postMessage = ({ credentials: { id } }) =>
    setImmediate(() =>
      port.emit('message', { data: { credentials: { id, error: 'unavailable' } } }),
    )
  await assert.rejects(bridged.save({ url: 'http://x', token: 't' }), /unavailable/)
})
