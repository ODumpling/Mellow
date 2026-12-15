import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserContext } from 'playwright'
import { bootCloud } from '../cloud/testing.ts'
import { createQueue } from '../cloud/queue.ts'
import { isFinal } from '../cloud/attempts.ts'
import { evidenceCollector } from '../cloud/evidence.ts'
import { startWorker, sweep, type Worker, type WorkerDeps } from '../cloud/worker.ts'
import { start as startLocal } from '../server/index.ts'
import { memoryStore } from '../server/cloud.ts'
import { timeouts } from '../server/engine.ts'
import { SCHEMA_VERSION, createStep, type StepDraft } from '../src/definition.ts'
import type { CloudRun } from '../src/cloud.ts'

// The slow step must outlive the cancel, not time out first.
timeouts.step = 8000

const open = (target: string) => createStep({ action: 'Open', target, value: '' })
const see = (text: string): StepDraft => ({
  action: 'Check visible',
  target: { by: 'text', value: text },
  value: '',
})
const definitions: Record<string, StepDraft[]> = {
  hello: [open('.'), see('Hello')],
  // Two quick steps, then a page that answers after 5 s, then two steps that must never run.
  slow: [open('.'), see('Hello'), open('slow'), see('Slow done'), see('Slow done')],
}

async function setup(t: { after(fn: () => unknown): void }) {
  const cloud = await bootCloud()
  const slow = { requested: 0, answered: 0 }
  const server = createServer((req, res) => {
    const page = (body: string) => res.writeHead(200, { 'content-type': 'text/html' }).end(body)
    if (req.url === '/slow') {
      slow.requested++
      const timer = setTimeout(() => (slow.answered++, page('<p>Slow done</p>')), 5000)
      req.on('close', () => clearTimeout(timer))
      return
    }
    page('<h1>Hello</h1>')
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const site = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/'
  const root = mkdtempSync(join(tmpdir(), 'mellow-cancel-test-'))
  const workers: Worker[] = []
  t.after(async () => {
    await Promise.all(workers.map((w) => w.stop()))
    await cloud.close()
    server.closeAllConnections()
    server.close()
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
  async function start(body: object, token = cloud.token): Promise<CloudRun> {
    const res = await cloud.call('/v1/runs', {
      token,
      body: { target: { baseUrl: site }, ...body },
    })
    assert.equal(res.status, 201, JSON.stringify(res.body))
    return res.body
  }
  const get = async (id: string): Promise<CloudRun> => (await cloud.call('/v1/runs/' + id)).body
  const cancel = (id: string, body: object = {}, token = cloud.token) =>
    cloud.call('/v1/runs/' + id + '/cancel', { body, token })
  async function settle(id: string) {
    for (let i = 0; i < 400; i++) {
      const r = await get(id)
      if (isFinal(r.status)) return r
      await new Promise((done) => setTimeout(done, 25))
    }
    throw Error('Run ' + id + ' did not finish')
  }
  const collect = evidenceCollector({ db: cloud.db, store: cloud.store })
  const worker = (deps: Partial<WorkerDeps> = {}) => {
    const w = startWorker({
      db: cloud.db,
      queue: cloud.queue,
      root,
      pollMs: 30,
      deps: { collect, ...deps },
    })
    workers.push(w)
    return w
  }
  return { cloud, site, slow, root, upload, start, get, cancel, settle, worker }
}

const until = async (check: () => boolean | Promise<boolean>, ms = 10_000) => {
  for (const end = Date.now() + ms; Date.now() < end;)
    if (await check()) return
    else await new Promise((done) => setTimeout(done, 20))
  throw Error('Timed out')
}

test('cancelling queued items cancels them at once; they never run', async (t) => {
  const { cloud, upload, start, get, cancel, worker } = await setup(t)
  await upload('hello')
  await upload('slow')
  const suite = await cloud.call('/v1/suites', {
    body: { name: 'Both', tests: [{ test: 'hello' }, { test: 'slow' }] },
  })
  assert.equal(suite.status, 201, JSON.stringify(suite.body))
  const run = await start({ suiteId: suite.body.id })
  const [first, second] = run.items

  // One item only: the other stays queued.
  const one = await cancel(run.id, { itemIds: [first.id] })
  assert.equal(one.status, 200, JSON.stringify(one.body))
  assert.deepEqual([one.body.cancelled, one.body.stopping], [1, 0])
  assert.deepEqual(
    one.body.run.items.map((i: { status: string }) => i.status),
    ['cancelled', 'queued'],
  )
  assert.equal(one.body.run.items[0].attempts[0].error, 'Cancelled before it started')

  // The rest of the run.
  const all = await cancel(run.id)
  assert.deepEqual([all.body.cancelled, all.body.stopping], [1, 0])
  assert.equal(all.body.run.status, 'cancelled')
  const [{ jobs }] = await cloud.db.query<{ jobs: number }>(
    'SELECT count(*)::int AS jobs FROM jobs',
  )
  assert.equal(jobs, 0, 'cancelled attempts leave the queue')

  // A worker finds nothing to run.
  const w = worker()
  let claimed = false
  const watch = setInterval(() => (claimed ||= !!w.current()), 5)
  await new Promise((done) => setTimeout(done, 400))
  clearInterval(watch)
  assert.equal(claimed, false)
  const after = await get(run.id)
  assert.deepEqual(
    after.items.map((i) => [i.status, i.attempts.length, i.attempts[0].stepStarted]),
    [
      ['cancelled', 1, null],
      ['cancelled', 1, null],
    ],
  )
  assert.equal(second.attempts.length, 1)
})

test('cancelling a running attempt stops before the next step, closes the context and keeps partial evidence', async (t) => {
  const { cloud, slow, start, upload, get, cancel, settle, worker } = await setup(t)
  await upload('slow')
  let context: BrowserContext | undefined
  let closed = false
  worker({
    async prepareContext(c) {
      context = c
      c.once('close', () => (closed = true))
    },
  })
  const run = await start({ testId: 'slow' })
  // Wait until the third step (the slow page) is executing.
  await until(async () => {
    const steps = (await get(run.id)).items[0].attempts.at(-1)?.progress?.steps ?? []
    return steps.length === 3 && steps[2].status === 'running' && slow.requested === 1
  })
  assert.ok(context && !closed)

  const began = Date.now()
  const res = await cancel(run.id)
  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.deepEqual([res.body.cancelled, res.body.stopping], [0, 1])
  assert.ok(res.body.run.items[0].attempts[0].cancelRequested > 0)
  const r = await settle(run.id)
  assert.ok(Date.now() - began < 3000, 'stopped well before the slow page answered')
  assert.equal(r.status, 'cancelled')
  const attempt = r.items[0].attempts[0]
  assert.equal(r.items[0].attempts.length, 1, 'never retried')
  assert.equal(attempt.state, 'cancelled')
  assert.equal(attempt.error, null)
  assert.ok(closed, 'the browser context was closed')
  assert.equal(slow.answered, 0)
  // Steps 1 and 2 passed, 3 was interrupted, 4 and 5 never ran.
  assert.deepEqual(
    attempt.result!.steps.map((s) => s.status),
    ['passed', 'passed', 'interrupted'],
  )

  // The evidence collected so far is kept, focused on the interrupted step.
  const m = (await cloud.call(`/v1/runs/${r.id}/attempts/${attempt.id}/evidence`)).body
  assert.equal(m.detailed, true)
  assert.equal(m.reason, 'cancelled')
  assert.equal(m.index.status, 'Cancelled')
  assert.equal(m.index.frames.length, 3)
  assert.equal(m.index.frames[2].interrupted, true)
  assert.equal(m.index.focus, 2)
  assert.ok(m.index.evidence['0'].objects.image, 'screenshot of an executed step')
  assert.ok(m.index.evidence['2'].objects.requests, 'requests of the interrupted step')
  const slowRequest = JSON.parse(
    await (
      await fetch(
        m.objects.find((o: { name: string }) => o.name === m.index.evidence['2'].objects.requests)
          .url,
      )
    ).text(),
  ).requests.find((q: { url: string }) => q.url.endsWith('/slow'))
  assert.equal(slowRequest.interrupted, true, 'the in-flight request is shown as interrupted')

  // Cancelling again changes nothing.
  const again = await cancel(r.id)
  assert.equal(again.status, 200)
  assert.deepEqual([again.body.cancelled, again.body.stopping], [0, 0])
  assert.equal(again.body.run.status, 'cancelled')
})

test('cancel is idempotent on finished runs and scoped to the project', async (t) => {
  const { cloud, upload, start, cancel, settle, worker } = await setup(t)
  await upload('hello')
  worker()
  const run = await settle((await start({ testId: 'hello' })).id)
  assert.equal(run.status, 'passed')
  for (let i = 0; i < 2; i++) {
    const res = await cancel(run.id)
    assert.equal(res.status, 200)
    assert.deepEqual([res.body.cancelled, res.body.stopping], [0, 0])
    assert.equal(res.body.run.status, 'passed')
  }

  const other = await cloud.project('Other')
  assert.equal((await cancel(run.id, {}, other.token)).status, 404)
  assert.equal((await cancel(crypto.randomUUID())).status, 404)
  assert.equal((await cancel('not-a-run')).status, 404)
  const foreign = await cancel(run.id, { itemIds: [crypto.randomUUID()] })
  assert.equal(foreign.status, 400)
})

test('a cancel requested from a worker that then vanishes ends cancelled, without a retry', async (t) => {
  const { cloud, upload, start, cancel, get } = await setup(t)
  await upload('hello')
  const run = await start({ testId: 'hello' })
  await cloud.queue.claim('crashed', 'test') // no step started, which normally means a retry
  assert.equal((await cancel(run.id)).body.stopping, 1)
  await cloud.db.query(`UPDATE jobs SET lease_until = now() - interval '1 second'`)
  assert.equal(await cloud.queue.reap(), 1)
  const r = await get(run.id)
  assert.equal(r.status, 'cancelled')
  assert.equal(r.items[0].attempts.length, 1)
})

test('the desktop service passes cancel through to the cloud', async (t) => {
  const { cloud, upload, start } = await setup(t)
  await upload('hello')
  const run = await start({ testId: 'hello' })
  const dir = mkdtempSync(join(tmpdir(), 'mellow-cancel-local-'))
  const credentials = memoryStore()
  await credentials.save({ url: cloud.url.replace(/\/$/, ''), token: cloud.token })
  const local = await startLocal(0, dir, { credentials })
  t.after(async () => {
    await local.app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const res = await fetch(local.origin + '/api/cloud/runs/' + run.id + '/cancel', {
    method: 'POST',
    headers: { 'x-mellow': '1', 'content-type': 'application/json' },
    body: '{}',
  })
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.cancelled, 1)
  assert.equal(body.run.status, 'cancelled')
})

test('sweep keeps temp dirs of attempts another instance may own', async (t) => {
  const { cloud, upload, start, root } = await setup(t)
  await upload('hello')
  const queue = createQueue(cloud.db)
  const running = (await start({ testId: 'hello' })).items[0].attempts[0].id
  await queue.claim('w', 'test')
  const second = await start({ testId: 'hello' })
  const finished = second.items[0].attempts[0].id
  await cloud.call('/v1/runs/' + second.id + '/cancel', { body: {} })
  const project = join(root, cloud.projectId)
  const foreign = join(root, crypto.randomUUID(), crypto.randomUUID()) // another instance's
  const stale = join(root, crypto.randomUUID(), crypto.randomUUID())
  const dirs = {
    running: join(project, running),
    finished: join(project, finished),
    foreign,
    stale,
  }
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true })
  const old = (Date.now() - 25 * 60 * 60 * 1000) / 1000
  utimesSync(stale, old, old)

  await sweep(queue, root)
  assert.ok(existsSync(dirs.running), 'running attempt of this database')
  assert.ok(!existsSync(dirs.finished), 'finished attempt of this database')
  assert.ok(existsSync(dirs.foreign), 'unknown attempt, recently touched: another instance')
  assert.ok(!existsSync(dirs.stale), 'unknown attempt untouched for over a day')
})
