import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bootCloud } from '../cloud/testing.ts'
import { createQueue, type Job } from '../cloud/queue.ts'
import { canTransition, isFinal } from '../cloud/attempts.ts'
import { startWorker, type Worker } from '../cloud/worker.ts'
import { dbBackend } from '../cloud/dbbackend.ts'
import { projectSecretVar } from '../cloud/secrets.ts'
import { timeouts } from '../server/engine.ts'
import { SCHEMA_VERSION, createStep, type StepDraft } from '../src/definition.ts'

// Failing checks wait for their step timeout; keep it short here.
timeouts.step = 800

/** A small app: /store reports whether this browser context saw it before; /slow answers late. */
async function site() {
  const server = createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://x')
    const page = (body: string) => res.writeHead(200, { 'content-type': 'text/html' }).end(body)
    if (u.pathname === '/store')
      return page(`<p id="out"></p><script>
const seen = document.cookie.includes('seen=1') || localStorage.getItem('seen')
document.cookie = 'seen=1; path=/'; localStorage.setItem('seen', '1')
out.textContent = seen ? 'Reused' : 'Fresh'</script>`)
    if (u.pathname === '/form')
      return page(`<label>Greeting <input id="g"></label><label>User <input></label><p id="m"></p>
<script>g.oninput = () => (m.textContent = g.value === 'pinned-secret' ? 'Matched' : 'Other')</script>`)
    if (u.pathname === '/slow')
      return void setTimeout(() => page('<p>Slow done</p>'), Number(u.searchParams.get('ms')))
    page('<h1>Hello</h1>')
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const { port } = server.address() as { port: number }
  return { url: 'http://127.0.0.1:' + port + '/', close: () => server.close() }
}

const open = (target: string) => createStep({ action: 'Open', target, value: '' })
const definitions: Record<string, StepDraft[]> = {
  fresh: [
    open('store'),
    { action: 'Check text', target: { by: 'css', value: '#out' }, value: 'Fresh' },
  ],
  hello: [
    open('.'),
    { action: 'Check visible', target: { by: 'text', value: 'Hello' }, value: '' },
  ],
  missing: [
    open('.'),
    { action: 'Check visible', target: { by: 'text', value: 'Missing' }, value: '' },
  ],
  greet: [
    open('form'),
    { action: 'Fill', target: { by: 'label', value: 'Greeting' }, value: '{{greeting}}' },
    { action: 'Fill', target: { by: 'label', value: 'User' }, value: '{{user}}' },
    { action: 'Check text', target: { by: 'css', value: '#m' }, value: 'Matched' },
    { action: 'Check value', target: { by: 'label', value: 'User' }, value: 'ada' },
  ],
  slow1: [
    open('slow?ms=1000'),
    { action: 'Check visible', target: { by: 'text', value: 'Slow done' }, value: '' },
  ],
  slow4: [
    open('slow?ms=4000'),
    { action: 'Check visible', target: { by: 'text', value: 'Slow done' }, value: '' },
  ],
}

async function setup(t: { after(fn: () => unknown): void }) {
  const cloud = await bootCloud()
  const app = await site()
  const root = mkdtempSync(join(tmpdir(), 'mellow-worker-test-'))
  const workers: Worker[] = []
  t.after(async () => {
    await Promise.all(workers.map((w) => w.stop()))
    await cloud.close()
    app.close()
    rmSync(root, { recursive: true, force: true })
  })
  async function upload(name: string, token = cloud.token) {
    const steps = definitions[name].map((s) => ('id' in s ? s : createStep(s)))
    const res = await cloud.call('/v1/tests/' + name + '/versions/1', {
      method: 'PUT',
      token,
      body: {
        schema: SCHEMA_VERSION,
        name,
        steps,
        test: name,
        number: 1,
        summary: 'First',
        created: Date.now(),
        revision: 1,
      },
    })
    assert.ok([200, 201].includes(res.status), JSON.stringify(res.body))
  }
  async function start(testId: string, extra: object = {}, token = cloud.token) {
    const res = await cloud.call('/v1/runs', {
      token,
      body: { testId, target: { baseUrl: app.url }, ...extra },
    })
    assert.equal(res.status, 201, JSON.stringify(res.body))
    return res.body.id as string
  }
  const run = async (id: string, token = cloud.token) =>
    (await cloud.call('/v1/runs/' + id, { token })).body
  async function settle(id: string, token = cloud.token) {
    for (let i = 0; i < 300; i++) {
      const r = await run(id, token)
      if (isFinal(r.status)) return r
      await new Promise((done) => setTimeout(done, 50))
    }
    throw Error('Run ' + id + ' did not finish')
  }
  const worker = (options: Partial<Parameters<typeof startWorker>[0]> = {}) => {
    const w = startWorker({ backend: dbBackend(cloud), root, pollMs: 30, ...options })
    workers.push(w)
    return w
  }
  return { cloud, app, root, upload, start, run, settle, worker }
}

const until = async (check: () => boolean | Promise<boolean>, ms = 10_000) => {
  for (const end = Date.now() + ms; Date.now() < end;)
    if (await check()) return
    else await new Promise((done) => setTimeout(done, 25))
  throw Error('Timed out')
}

test('attempt states change only along explicit transitions', () => {
  assert.ok(canTransition('queued', 'running'))
  assert.ok(canTransition('running', 'interrupted'))
  assert.ok(!canTransition('passed', 'failed'))
  assert.ok(!canTransition('interrupted', 'running'))
  assert.ok(!canTransition('queued', 'passed'))
  assert.ok(isFinal('infrastructure_error') && !isFinal('running'))
})

test('workers run queued tests in fresh browser contexts and delete their temp evidence', async (t) => {
  const { cloud, root, upload, start, settle, worker } = await setup(t)
  for (const name of ['fresh', 'missing']) await upload(name)
  const other = await cloud.project('Other team')
  await upload('fresh', other.token)
  assert.equal(
    (await cloud.call('/v1/runs', { body: { testId: 'nope', target: { baseUrl: 'http://x/' } } }))
      .status,
    404,
  )
  assert.equal(
    (
      await cloud.call('/v1/runs', {
        body: { testId: 'fresh', version: 9, target: { baseUrl: 'http://x/' } },
      })
    ).status,
    400,
  )
  const ids = [await start('fresh'), await start('fresh'), await start('missing')]
  const foreign = await start('fresh', {}, other.token)
  // Runs are project scoped.
  assert.equal((await cloud.call('/v1/runs/' + foreign)).status, 404)
  assert.equal((await cloud.call('/v1/runs/not-a-uuid')).status, 404)

  const evidence: string[][] = []
  worker({
    deps: {
      async collect(_job: Job, _run, dir) {
        evidence.push(readdirSync(dir))
      },
    },
  })
  const [a, b, failed] = [await settle(ids[0]), await settle(ids[1]), await settle(ids[2])]
  // Both runs of `fresh` saw no cookie or storage from the other, so each had a fresh context.
  assert.equal(a.status, 'passed', JSON.stringify(a))
  assert.equal(b.status, 'passed', JSON.stringify(b))
  assert.equal((await settle(foreign, other.token)).status, 'passed')
  assert.equal(failed.status, 'failed')
  const attempt = a.attempts[0]
  assert.equal(attempt.testVersion, 1)
  assert.match(attempt.runnerVersion, /^mellow\/[\d.]+ chromium\/\d+/)
  assert.deepEqual(
    attempt.result.steps.map((s: { status: string }) => s.status),
    ['passed', 'passed'],
  )
  assert.equal(failed.attempts.length, 1)
  assert.equal(failed.attempts[0].result.steps[1].status, 'failed')
  assert.match(failed.attempts[0].error ?? failed.attempts[0].result.steps[1].error, /Missing/)
  assert.ok(evidence.length >= 4)
  assert.ok(
    evidence.every(
      (files) => files.includes('report.json') && files.some((f) => f.endsWith('.jpg')),
    ),
  )
  await until(() => readdirSync(root).length === 0)
})

test('per-environment concurrency limit counts running attempts per project', async (t) => {
  const { cloud, app, upload } = await setup(t)
  await upload('hello')
  const other = await cloud.project('Other team')
  await upload('hello', other.token)
  const queue = createQueue(cloud.db, { concurrency: 1 })
  const target = { baseUrl: app.url }
  const enqueue = (environmentId: string | null, project = cloud.projectId) =>
    queue.enqueue({ project, test: 'hello', version: 1, target, environmentId })
  const staging1 = await enqueue('staging')
  const staging2 = await enqueue('staging')
  const production = await enqueue('production')
  const otherStaging = await enqueue('staging', other.project.id)
  const runOf = async (job?: Job) => job?.runId
  const first = await queue.claim('w1', 'test')
  assert.equal(await runOf(first), staging1)
  assert.equal(await runOf(await queue.claim('w2', 'test')), production)
  // The same environment ID in another project is another environment.
  assert.equal(await runOf(await queue.claim('w3', 'test')), otherStaging)
  assert.equal(await queue.claim('w4', 'test'), undefined)
  assert.ok(await queue.finish(first!, 'w1', 'passed'))
  assert.equal(await runOf(await queue.claim('w4', 'test')), staging2)
  // Without an environment, runs against the same origin share a limit.
  const adhoc = [await enqueue(null), await enqueue(null)]
  assert.equal(await runOf(await queue.claim('w5', 'test')), adhoc[0])
  assert.equal(await queue.claim('w6', 'test'), undefined)
})

test('missed heartbeat interrupts the attempt; dispatch is retried only before a step started', async (t) => {
  const { cloud, app, upload, run } = await setup(t)
  await upload('hello')
  const queue = createQueue(cloud.db, { maxDispatches: 3 })
  const expire = () =>
    cloud.db.query(
      `UPDATE jobs SET lease_until = now() - interval '1 second' WHERE state = 'claimed'`,
    )
  const id = await queue.enqueue({
    project: cloud.projectId,
    test: 'hello',
    version: 1,
    target: { baseUrl: app.url },
  })

  const first = (await queue.claim('ghost', 'test'))!
  assert.equal(await queue.reap(), 0, 'a live lease is not reaped')
  assert.ok(await queue.heartbeat(first.id, 'ghost'))
  assert.ok(!(await queue.heartbeat(first.id, 'someone else')))
  await expire()
  assert.equal(await queue.reap(), 1)
  let r = await run(id)
  assert.deepEqual(
    r.attempts.map((a: { state: string; dispatch: number }) => [a.state, a.dispatch]),
    [
      ['interrupted', 1],
      ['queued', 2],
    ],
  )
  assert.match(r.attempts[0].error, /stopped responding/)
  assert.equal(r.status, 'queued')
  // The ghost worker comes back too late: its lease and its result are gone.
  assert.ok(!(await queue.heartbeat(first.id, 'ghost')))
  assert.ok(!(await queue.finish(first, 'ghost', 'passed')))

  const second = (await queue.claim('ghost', 'test'))!
  assert.equal(second.attempt, 2)
  assert.ok(await queue.stepStarted(second, 'ghost'))
  await expire()
  assert.equal(await queue.reap(), 1)
  r = await run(id)
  assert.deepEqual(
    r.attempts.map((a: { state: string }) => a.state),
    ['interrupted', 'interrupted'],
  )
  assert.equal(r.status, 'interrupted')
  assert.ok(r.attempts[1].stepStarted)

  // Dispatch retries are bounded.
  const bounded = await queue.enqueue({
    project: cloud.projectId,
    test: 'hello',
    version: 1,
    target: { baseUrl: app.url },
  })
  for (let i = 0; i < 5; i++) {
    if (!(await queue.claim('ghost', 'test'))) break
    await expire()
    await queue.reap()
  }
  assert.equal((await run(bounded)).attempts.length, 3)

  // An infrastructure error retries only before execution began.
  const infra = await queue.enqueue({
    project: cloud.projectId,
    test: 'hello',
    version: 1,
    target: { baseUrl: app.url },
  })
  const a = (await queue.claim('w', 'test'))!
  await queue.finish(a, 'w', 'infrastructure_error', { error: 'Browser failed to start' })
  const b = (await queue.claim('w', 'test'))!
  assert.equal(b.runId, infra)
  assert.ok(await queue.stepStarted(b, 'w'))
  await queue.finish(b, 'w', 'infrastructure_error', { error: 'Browser crashed' })
  assert.deepEqual(
    (await run(infra)).attempts.map((x: { state: string }) => x.state),
    ['infrastructure_error', 'infrastructure_error'],
  )
})

test('heartbeats keep a slow attempt; a lost lease stops it and removes its temp dir', async (t) => {
  const { cloud, root, upload, start, settle, run, worker } = await setup(t)
  for (const name of ['slow1', 'slow4']) await upload(name)
  const queue = createQueue(cloud.db, { leaseMs: 300 })
  // A reaper running all the time: the 1 s step outlives the lease but the heartbeat extends it.
  const reaper = setInterval(() => void queue.reap().catch(() => {}), 50)
  t.after(() => clearInterval(reaper))
  const w = worker({ backend: dbBackend({ ...cloud, queue }), heartbeatMs: 60 })
  const slow = await settle(await start('slow1'))
  assert.equal(slow.status, 'passed')
  assert.equal(slow.attempts.length, 1)
  clearInterval(reaper)

  // The worker misses heartbeats (its lease is expired by hand) while a step runs.
  const id = await start('slow4')
  let dir = ''
  await until(async () => {
    const current = w.current()
    if (!current || !(await run(id)).attempts[0].stepStarted) return false
    dir = join(root, current.projectId, current.attemptId)
    return existsSync(dir)
  })
  const began = Date.now()
  await cloud.db.query(`UPDATE jobs SET lease_until = now() - interval '1 second'`)
  assert.equal(await queue.reap(), 1)
  // The worker notices at its next heartbeat, abandons the 4 s step and deletes the temp dir.
  await until(() => !existsSync(dir) && !w.current())
  assert.ok(Date.now() - began < 3000)
  const r = await run(id)
  assert.equal(r.status, 'interrupted')
  assert.equal(r.attempts.length, 1, 'a step had started, so no retry')
})

test('a worker reaped before its first step executes nothing; only the retry runs', async (t) => {
  const { cloud, upload, start, settle, worker } = await setup(t)
  await upload('hello')
  const requests: Record<string, string[]> = {}
  let reaped = false
  worker({
    heartbeatMs: 60_000,
    deps: {
      async prepareContext(context, job) {
        const urls: string[] = (requests[job.attemptId] = [])
        context.on('request', (r) => void urls.push(r.url()))
        if (reaped) return
        reaped = true
        // The lease runs out before the first step and the reaper interrupts the attempt.
        await cloud.db.query(`UPDATE jobs SET lease_until = now() - interval '1 second'`)
        assert.equal(await cloud.queue.reap(), 1)
      },
    },
  })
  const r = await settle(await start('hello'))
  assert.equal(r.status, 'passed', JSON.stringify(r.attempts))
  assert.deepEqual(
    r.attempts.map((a: { state: string; stepStarted: number | null }) => [
      a.state,
      !!a.stepStarted,
    ]),
    [
      ['interrupted', false],
      ['passed', true],
    ],
  )
  const [stale, retry] = r.attempts.map((a: { id: string }) => requests[a.id])
  assert.deepEqual(stale, [], 'the stale worker sent nothing to the site')
  assert.ok(retry.length > 0)
})

test('worker recovery removes leftover temp dirs and runs the retried attempt', async (t) => {
  const { cloud, app, root, upload, settle, worker } = await setup(t)
  await upload('hello')
  // A worker that crashed: it holds a claimed attempt and left two temp dirs behind.
  const id = await cloud.queue.enqueue({
    project: cloud.projectId,
    test: 'hello',
    version: 1,
    target: { baseUrl: 'http://127.0.0.1:1/' },
  })
  const ghost = (await cloud.queue.claim('crashed', 'test'))!
  const held = join(root, ghost.projectId, ghost.attemptId)
  const stale = join(root, ghost.projectId, '00000000-0000-4000-8000-000000000000')
  for (const dir of [held, stale]) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'a.jpg'), 'x')
  }
  // Unknown to this database and untouched for over a day (younger ones may be another
  // instance's sharing the temp root; see the sweep test in cancel.test.ts).
  const old = (Date.now() - 25 * 60 * 60 * 1000) / 1000
  utimesSync(stale, old, old)
  // The stored target is unreachable; resolveTarget (#19) supplies the real one at execution.
  worker({ deps: { resolveTarget: () => ({ baseUrl: app.url }) } })
  await until(() => !existsSync(stale))
  assert.ok(existsSync(held), 'a running attempt keeps its temp dir')
  await cloud.db.query(`UPDATE jobs SET lease_until = now() - interval '1 second'`)
  const r = await settle(id)
  assert.equal(r.status, 'passed')
  assert.deepEqual(
    r.attempts.map((a: { state: string }) => a.state),
    ['interrupted', 'passed'],
  )
  await until(() => !existsSync(held) && readdirSync(root).length === 0)
})

test('a failing temp-dir sweep does not stop the worker claiming jobs', async (t) => {
  const { cloud, upload, start, settle, worker } = await setup(t)
  await upload('hello')
  // Every sweep fails (e.g. the database is briefly unreachable during recovery).
  const states = t.mock.method(cloud.queue, 'states', async () => {
    throw Error('sweep failed')
  })
  t.mock.method(console, 'error', () => {})
  worker()
  assert.equal((await settle(await start('hello'))).status, 'passed')
  assert.ok(states.mock.callCount() > 0, 'the sweep ran and failed')
})

test('runs against an environment pin its revision and resolve secrets on the worker', async (t) => {
  const { cloud, app, upload, settle, worker } = await setup(t)
  process.env.MELLOW_FINGERPRINT_KEY = 'test-fingerprint-key-0123'
  const greeting = projectSecretVar(cloud.projectId, 'GREETING')
  const other = projectSecretVar(cloud.projectId, 'OTHER')
  process.env[greeting] = 'pinned-secret'
  process.env[other] = 'changed-secret'
  t.after(() => {
    delete process.env[greeting]
    delete process.env[other]
  })
  await upload('greet')
  const env = {
    name: 'Local',
    baseUrl: app.url,
    allowedHosts: [],
    variables: { user: 'ada' },
    secrets: { greeting: 'env:GREETING' },
    testData: null,
  }
  const created = await cloud.call('/v1/environments', { body: env })
  assert.equal(created.status, 201, JSON.stringify(created.body))
  const res = await cloud.call('/v1/runs', {
    body: { testId: 'greet', environment: { id: created.body.id } },
  })
  assert.equal(res.status, 201, JSON.stringify(res.body))
  assert.equal(res.body.environmentRevision, 1)
  assert.deepEqual(res.body.target.allowedHosts, ['127.0.0.1'])
  // A later edit makes revision 2; the queued run still executes revision 1.
  const edited = await cloud.call('/v1/environments/' + created.body.id, {
    method: 'PUT',
    body: { ...env, secrets: { greeting: 'env:OTHER' } },
  })
  assert.equal(edited.body.revision, 2)
  worker()
  const done = await settle(res.body.id)
  assert.equal(done.status, 'passed', JSON.stringify(done.attempts))
  assert.ok(!JSON.stringify(done).includes('pinned-secret'), 'secret values never leave the worker')
  const missing = await cloud.call('/v1/runs', { body: { testId: 'greet' } })
  assert.equal(missing.status, 400)
})
