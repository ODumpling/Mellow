import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { start } from '../server/index.ts'
import { electronStore, memoryStore, type Port } from '../server/cloud.ts'
import { memorySecretStore, type SecretStore } from '../server/secrets.ts'
import type { Env, Run } from '../src/model.ts'
import type { Test } from '../src/definition.ts'

// Projects are separate workspaces: tests, environments, runs, images, settings and secret
// variables of one never show up in another, and runs of both go on at the same time.

async function service(t: TestContext, dir: string, options: Parameters<typeof start>[2] = {}) {
  const s = await start(0, dir, { headless: true, ...options })
  t.after(() => s.app.close())
  const call = async <T = any>(project: string | undefined, url: string, data?: unknown) => {
    const res = await fetch(s.origin + '/api/' + url, {
      method: data === undefined ? 'GET' : 'POST',
      headers: {
        'x-mellow': '1',
        ...(project ? { 'x-mellow-project': project } : {}),
        ...(data !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: data === undefined ? undefined : JSON.stringify(data),
    })
    const body = await res.json()
    if (!res.ok) throw Object.assign(Error(body.message), { status: res.status })
    return body as T
  }
  return { ...s, call }
}

async function settle(call: (url: string) => Promise<Run>, id: string) {
  for (let i = 0; i < 200; i++) {
    const run = await call('runs/' + id)
    if (!['Queued', 'Running'].includes(run.status)) return run
    await delay(100)
  }
  throw Error('Run did not finish')
}

test('each project keeps its own tests, environments, runs and images', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mellow-projects-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const secrets = new Map<string, SecretStore>()
  const { origin, call } = await service(t, dir, {
    credentials: () => memoryStore(),
    secrets: (project) => {
      const store = memorySecretStore()
      secrets.set(project, store)
      return store
    },
  })

  assert.deepEqual(await call(undefined, 'projects'), [{ id: 'default', name: 'Default' }])
  const shop = await call(undefined, 'projects', { name: ' Shop ' })
  assert.equal(shop.name, 'Shop')
  await assert.rejects(call(undefined, 'projects', { name: 'shop' }), /already exists/)
  await assert.rejects(call(undefined, 'projects', { name: ' ' }), /Enter a project name/)

  // The default project has the demo; a new project starts empty.
  const main = await call(undefined, 'state')
  assert.ok(main.tests.length > 0)
  assert.ok(main.envs.some((e: Env) => e.id === 'fixed'))
  const fresh = await call(shop.id, 'state')
  assert.deepEqual([fresh.tests, fresh.envs, fresh.runs], [[], [], []])

  // An environment with a secret, and a test, saved in the new project only.
  const env = await call<Env>(shop.id, 'envs', {
    name: 'Shop staging',
    url: origin + '/fixed/',
    secrets: ['token'],
    secretValues: { token: 'shop-secret' },
  })
  const saved = await call<Test>(shop.id, 'tests', {
    name: 'Shop opens',
    steps: [{ action: 'Open', target: '.', value: '' }],
  })
  const later = await call(undefined, 'state')
  assert.ok(!later.tests.some((x: Test) => x.id === saved.id))
  assert.ok(!later.envs.some((e: Env) => e.id === env.id))
  assert.deepEqual(await secrets.get(shop.id)!.load(), { [env.id]: { token: 'shop-secret' } })
  assert.equal(await secrets.get('default')!.load(), undefined)
  // Another project cannot reach them by ID either.
  await assert.rejects(call(undefined, 'runs', { test: saved.id, env: env.id }), /deleted/)

  // Both projects run at once; each lists only its own runs.
  const [mine, theirs] = await Promise.all([
    call<Run>(shop.id, 'runs', { test: saved.id, env: env.id }),
    call<Run>(undefined, 'runs', { test: main.tests[0].id, env: 'fixed' }),
  ])
  const done = await settle((url) => call(shop.id, url), mine.id)
  await settle((url) => call(undefined, url), theirs.id)
  assert.equal(done.status, 'Passed')
  assert.deepEqual(
    (await call(shop.id, 'state')).runs.map((r: Run) => r.id),
    [mine.id],
  )
  assert.ok(!(await call(undefined, 'state')).runs.some((r: Run) => r.id === mine.id))
  await assert.rejects(call(undefined, 'runs/' + mine.id), /no longer exists/)

  // Images are served from their own project.
  const image = done.frames.find((f) => f.image)!.image!
  const picture = (project?: string) =>
    fetch(origin + '/images/' + image + (project ? '?project=' + project : ''), {
      headers: { 'x-mellow': '1' },
    })
  assert.equal((await picture(shop.id)).status, 200)
  assert.ok(existsSync(join(dir, 'projects', shop.id, 'images', image)))

  // Unknown projects are refused, not created.
  await assert.rejects(call('nope', 'state'), (e: Error & { status: number }) => e.status === 404)
  assert.equal((await picture('nope')).status, 404)

  // Renaming checks names the same way.
  await assert.rejects(call(undefined, 'projects/' + shop.id, { name: 'default' }), /exists/)
  assert.deepEqual(await call(undefined, 'projects/' + shop.id, { name: 'Shop v2' }), {
    id: shop.id,
    name: 'Shop v2',
  })
})

test('projects and their data survive a restart', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mellow-projects-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const first = await start(0, dir, { headless: true })
  const res = await fetch(first.origin + '/api/projects', {
    method: 'POST',
    headers: { 'x-mellow': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Admin' }),
  })
  const admin = await res.json()
  const saved = await fetch(first.origin + '/api/tests', {
    method: 'POST',
    headers: {
      'x-mellow': '1',
      'x-mellow-project': admin.id,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      name: 'Admin login',
      steps: [{ action: 'Open', target: '.', value: '' }],
    }),
  }).then((r) => r.json())
  await first.app.close()

  const { call } = await service(t, dir)
  assert.deepEqual(
    (await call(undefined, 'projects')).map((p: { name: string }) => p.name),
    ['Default', 'Admin'],
  )
  assert.deepEqual(
    (await call(admin.id, 'state')).tests.map((x: Test) => x.id),
    [saved.id],
  )
})

test('Electron keeps each project’s values apart and matches replies across stores', async () => {
  const port = new EventEmitter() as EventEmitter & Port
  const sent: any[] = []
  // The main process answers in reverse order, as a slow disk might.
  port.postMessage = (message: any) => sent.push(message)
  const a = electronStore(port, 'test', 'secrets', 'default')
  const b = electronStore(port, 'test', 'secrets', '6c3a1f0e-1111-4222-8333-944455556666')
  const loads = [a.load(), b.load()]
  assert.deepEqual(
    sent.map((m) => m.secrets.project),
    ['default', '6c3a1f0e-1111-4222-8333-944455556666'],
  )
  assert.notEqual(sent[0].secrets.id, sent[1].secrets.id)
  for (const m of sent.slice().reverse())
    port.emit('message', { data: { secrets: { id: m.secrets.id, value: m.secrets.project } } })
  assert.deepEqual(await Promise.all(loads), ['default', '6c3a1f0e-1111-4222-8333-944455556666'])
})
