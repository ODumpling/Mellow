import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bootCloud } from '../cloud/testing.ts'
import { startWorker, type Worker } from '../cloud/worker.ts'
import { dbBackend } from '../cloud/dbbackend.ts'
import { memoryStore } from '../server/cloud.ts'
import { start as startApp } from '../server/index.ts'
import { timeouts } from '../server/engine.ts'
import { SCHEMA_VERSION, createStep, type StepDraft } from '../src/definition.ts'
import {
  readEvents,
  runStatus,
  type CloudRun,
  type RunEvent,
  type RunPreview,
} from '../src/cloud.ts'

timeouts.step = 800

const open = (target: string) => createStep({ action: 'Open', target, value: '' })
const definitions: Record<string, StepDraft[]> = {
  hello: [
    open('.'),
    { action: 'Check visible', target: { by: 'text', value: 'Hello' }, value: '' },
  ],
  missing: [
    open('.'),
    { action: 'Check visible', target: { by: 'text', value: 'Missing' }, value: '' },
  ],
  slow: [
    open('slow'),
    { action: 'Check visible', target: { by: 'text', value: 'Slow done' }, value: '' },
    { action: 'Check visible', target: { by: 'text', value: 'Slow done' }, value: '' },
  ],
}

async function setup(t: { after(fn: () => unknown): void }) {
  const cloud = await bootCloud()
  const server = createServer((req, res) => {
    const page = (body: string) => res.writeHead(200, { 'content-type': 'text/html' }).end(body)
    if (req.url === '/slow') return void setTimeout(() => page('<p>Slow done</p>'), 400)
    page('<h1>Hello</h1>')
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const site = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/'
  const root = mkdtempSync(join(tmpdir(), 'mellow-runs-test-'))
  const workers: Worker[] = []
  t.after(async () => {
    await Promise.all(workers.map((w) => w.stop()))
    await cloud.close()
    server.close()
    rmSync(root, { recursive: true, force: true })
  })
  async function upload(name: string, number = 1, token = cloud.token) {
    const steps = definitions[name].map((s) => ('id' in s ? s : createStep(s)))
    const res = await cloud.call('/v1/tests/' + name + '/versions/' + number, {
      method: 'PUT',
      token,
      body: {
        schema: SCHEMA_VERSION,
        name: name[0].toUpperCase() + name.slice(1) + (number > 1 ? ' v' + number : ''),
        steps,
        test: name,
        number,
        summary: 'Version ' + number,
        created: Date.now(),
        revision: number,
        ...(number > 1 ? { base: number - 1 } : {}),
      },
    })
    assert.ok([200, 201].includes(res.status), JSON.stringify(res.body))
  }
  const target = { target: { baseUrl: site } }
  async function startRun(body: object, token = cloud.token): Promise<CloudRun> {
    const res = await cloud.call('/v1/runs', { token, body: { ...target, ...body } })
    assert.equal(res.status, 201, JSON.stringify(res.body))
    return res.body
  }
  const get = async (id: string): Promise<CloudRun> => (await cloud.call('/v1/runs/' + id)).body
  async function settle(id: string) {
    for (let i = 0; i < 300; i++) {
      const r = await get(id)
      if (!['queued', 'running'].includes(r.status)) return r
      await new Promise((done) => setTimeout(done, 50))
    }
    throw Error('Run ' + id + ' did not finish')
  }
  const worker = () => {
    const w = startWorker({ backend: dbBackend(cloud), root, pollMs: 30 })
    workers.push(w)
    return w
  }
  return { cloud, site, upload, startRun, get, settle, worker }
}

/** Collect a run's server-sent events until the stream ends. */
async function events(url: string, token: string) {
  const res = await fetch(url, { headers: { authorization: 'Bearer ' + token } })
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-type')!, /text\/event-stream/)
  const seen: RunEvent[] = []
  const done = readEvents(res.body!, (e) => seen.push(e)).then(() => seen)
  return { seen, done }
}

test('run status derives from item statuses', () => {
  assert.equal(runStatus([]), 'queued')
  assert.equal(runStatus(['queued', 'queued']), 'queued')
  assert.equal(runStatus(['passed', 'queued']), 'running')
  assert.equal(runStatus(['passed', 'passed']), 'passed')
  assert.equal(runStatus(['passed', 'interrupted', 'failed']), 'failed')
  assert.equal(runStatus(['failed', 'cancelled']), 'cancelled')
  assert.equal(runStatus(['passed', 'infrastructure_error']), 'infrastructure_error')
})

test('scope: one test, a suite and selected failures resolve to items at start time', async (t) => {
  const { cloud, upload, startRun, settle, worker, site } = await setup(t)
  for (const name of ['hello', 'missing', 'slow']) await upload(name)
  await upload('hello', 2)

  // One test: latest by default, or a pinned version.
  const latest = await startRun({ testId: 'hello' })
  assert.deepEqual(
    latest.items.map((i) => [i.testId, i.version, i.position]),
    [['hello', 2, 0]],
  )
  assert.deepEqual(latest.scope, { kind: 'test' })
  assert.equal(latest.status, 'queued')
  assert.equal((await startRun({ testId: 'hello', version: 1 })).items[0].version, 1)
  const both = await cloud.call('/v1/runs', {
    body: { testId: 'hello', suiteId: crypto.randomUUID(), target: { baseUrl: site } },
  })
  assert.equal(both.status, 400)

  // A suite: members in order, each at its pinned or latest version.
  const suite = await cloud.call('/v1/suites', {
    body: { name: 'Smoke', tests: [{ test: 'missing' }, { test: 'hello', version: 1 }] },
  })
  const fromSuite = await startRun({ suiteId: suite.body.id })
  assert.deepEqual(fromSuite.scope, { kind: 'suite', suiteId: suite.body.id, name: 'Smoke' })
  assert.deepEqual(
    fromSuite.items.map((i) => [i.testId, i.version, i.name]),
    [
      ['missing', 1, 'Missing'],
      ['hello', 1, 'Hello v2'],
    ],
  )
  assert.equal(fromSuite.attempts.length, 2)
  const empty = await cloud.call('/v1/suites', { body: { name: 'Empty', tests: [] } })
  assert.equal(
    (
      await cloud.call('/v1/runs', {
        body: { suiteId: empty.body.id, ...{ target: { baseUrl: site } } },
      })
    ).status,
    400,
  )
  const other = await cloud.project('Other team')
  assert.equal(
    (
      await cloud.call('/v1/runs', {
        token: other.token,
        body: { suiteId: suite.body.id, target: { baseUrl: site } },
      })
    ).status,
    404,
  )

  worker()
  const done = await settle(fromSuite.id)
  assert.equal(done.status, 'failed')
  assert.deepEqual(
    done.items.map((i) => i.status),
    ['failed', 'passed'],
  )
  await settle(latest.id)

  // Selected failures: the failed items again, at the versions they ran, linked to the source.
  await upload('missing', 2)
  const passedRun = await cloud.call('/v1/runs', { body: { failures: { runId: latest.id } } })
  assert.equal(passedRun.status, 400)
  assert.match(passedRun.body.message, /no failed tests/)
  const again: CloudRun = (
    await cloud.call('/v1/runs', { body: { failures: { runId: fromSuite.id } } })
  ).body
  assert.deepEqual(again.scope, { kind: 'failures', runId: fromSuite.id })
  assert.equal(again.sourceRunId, fromSuite.id)
  assert.deepEqual(
    again.items.map((i) => [i.testId, i.version, i.sourceItemId]),
    [['missing', 1, fromSuite.items[0].id]],
  )
  assert.equal(again.target.baseUrl, site, 'the earlier destination is reused')
  // Only failed items can be selected.
  const wrong = await cloud.call('/v1/runs', {
    body: { failures: { runId: fromSuite.id, itemIds: [fromSuite.items[1].id] } },
  })
  assert.equal(wrong.status, 400)
})

test('selected failures include infrastructure errors and interruptions', async (t) => {
  const { cloud, upload, site } = await setup(t)
  for (const name of ['hello', 'missing', 'slow']) await upload(name)
  const { queue } = cloud
  const id = await queue.enqueue({
    project: cloud.projectId,
    items: ['hello', 'missing', 'slow'].map((test) => ({ test, version: 1 })),
    target: { baseUrl: site },
  })
  const jobs = [await queue.claim('w', 'mellow/test'), await queue.claim('w', 'mellow/test')]
  for (const j of jobs) assert.ok(await queue.stepStarted(j!, 'w'))
  await queue.finish(jobs[0]!, 'w', 'infrastructure_error', { error: 'Browser crashed' })
  await queue.interrupt(jobs[1]!, 'w')
  const third = await queue.claim('w', 'mellow/test')
  await queue.finish(third!, 'w', 'passed')
  const source: CloudRun = (await cloud.call('/v1/runs/' + id)).body
  assert.deepEqual(
    source.items.map((i) => i.status),
    ['infrastructure_error', 'interrupted', 'passed'],
  )
  assert.equal(source.status, 'infrastructure_error')
  const again = await cloud.call('/v1/runs', { body: { failures: { runId: id } } })
  assert.equal(again.status, 201, JSON.stringify(again.body))
  assert.deepEqual(
    again.body.items.map((i: { testId: string; sourceItemId: string }) => [
      i.testId,
      i.sourceItemId,
    ]),
    [
      ['hello', source.items[0].id],
      ['missing', source.items[1].id],
    ],
  )
  const one = await cloud.call('/v1/runs', {
    body: { failures: { runId: id, itemIds: [source.items[1].id] } },
  })
  assert.deepEqual(
    one.body.items.map((i: { testId: string }) => i.testId),
    ['missing'],
  )
})

test('preview shows versions, browser, environment and queue position without queuing', async (t) => {
  const { cloud, upload, startRun, settle, worker, site } = await setup(t)
  await upload('hello')
  await upload('missing')
  const env = await cloud.call('/v1/environments', {
    body: {
      name: 'Local',
      baseUrl: site,
      allowedHosts: ['api.example.com'],
      variables: { user: 'ada' },
      secrets: { password: 'env:LOCAL_PASSWORD' },
    },
  })
  assert.equal(env.status, 201, JSON.stringify(env.body))
  const preview = async (body: object, token = cloud.token) => {
    const res = await cloud.call('/v1/runs/preview', { token, body })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    return res.body as RunPreview
  }
  const first = await preview({ testId: 'hello', environment: { id: env.body.id } })
  assert.deepEqual(first.items, [
    { testId: 'hello', name: 'Hello', version: 1, latest: 1, pinned: false },
  ])
  assert.deepEqual(first.browser, { name: 'chromium', version: null, runner: null })
  assert.equal(first.environment?.name, 'Local')
  assert.equal(first.environment?.revision, 1)
  assert.deepEqual(
    first.environment?.secrets.map((s) => s.name),
    ['password'],
  )
  assert.deepEqual(first.target.allowedHosts, ['127.0.0.1', 'api.example.com'])
  assert.deepEqual(first.target.variables, ['user'])
  assert.deepEqual(first.queue, { ahead: 0, running: 0, concurrency: 2, position: 1 })
  assert.equal((await cloud.call('/v1/runs')).body.length, 0, 'preview queues nothing')

  // Two queued runs in the environment are ahead of the next one; other destinations are not.
  await startRun({ testId: 'hello', environment: { id: env.body.id } })
  await startRun({ testId: 'missing', environment: { id: env.body.id } })
  const busy = await preview({ testId: 'hello', environment: { id: env.body.id } })
  assert.deepEqual(busy.queue, { ahead: 2, running: 0, concurrency: 2, position: 3 })
  assert.equal((await preview({ testId: 'hello', target: { baseUrl: site } })).queue.ahead, 0)
  // Ad-hoc targets store the hosts the preview shows, the base URL's host included.
  for (const allowedHosts of [undefined, ['api.example.com']]) {
    const target = { baseUrl: site, allowedHosts }
    const shown = (await preview({ testId: 'hello', target })).target.allowedHosts
    const stored = await cloud.db.query<{ hosts: string[] }>(
      `SELECT target->'allowedHosts' AS hosts FROM runs WHERE id = $1`,
      [(await startRun({ testId: 'hello', target })).id],
    )
    assert.deepEqual(stored[0].hosts, shown)
    assert.equal(shown[0], '127.0.0.1')
  }
  const other = await cloud.project('Other team')
  await upload('hello', 1, other.token)
  const theirs = await preview({ testId: 'hello', target: { baseUrl: site } }, other.token)
  assert.equal(theirs.queue.ahead, 0)
  assert.equal(theirs.environment, null)
  assert.equal(
    (
      await cloud.call('/v1/runs/preview', {
        token: other.token,
        body: { testId: 'missing', target: { baseUrl: site } },
      })
    ).status,
    404,
  )

  // The queued run shows its position too.
  const third = await startRun({ testId: 'hello', environment: { id: env.body.id } })
  assert.equal(third.items[0].queueAhead, 2)

  // Once a worker ran something, the browser version is known.
  worker()
  await settle(third.id)
  const after = await preview({ testId: 'hello', environment: { id: env.body.id } })
  assert.match(after.browser.version ?? '', /^\d+\./)
  assert.match(after.browser.runner ?? '', /^mellow\//)
  const list = (await cloud.call('/v1/runs')).body
  assert.equal(list.length, 5)
  assert.equal(list[0].id, third.id)
  assert.deepEqual(list[0].tests, ['Hello'])
  assert.equal(list[0].environmentName, 'Local')
})

test('SSE streams queued → running → final states and step progress from a real worker', async (t) => {
  const { cloud, upload, startRun, worker } = await setup(t)
  await upload('slow')
  await upload('missing')
  const run = await startRun({ testId: 'slow' })
  const stream = await events(cloud.url + '/v1/runs/' + run.id + '/events', cloud.token)
  worker()
  const seen = await stream.done
  assert.equal(seen[0].event, 'run')
  assert.equal((seen[0].data as CloudRun).status, 'queued')
  const states = seen.filter((e) => e.event === 'state').map((e) => e.data.state)
  assert.deepEqual(states, ['running', 'passed'])
  const progress = seen.filter((e) => e.event === 'progress')
  assert.ok(progress.length >= 2, 'step progress is streamed')
  assert.ok(
    progress.some((e) => e.data.progress.steps.some((s) => s.status === 'running')),
    'a running step is reported',
  )
  const statuses = seen.filter((e) => e.event === 'run').map((e) => (e.data as CloudRun).status)
  assert.deepEqual([statuses[0], statuses.at(-1)], ['queued', 'passed'])
  assert.ok(statuses.includes('running'))
  assert.deepEqual(seen.at(-1), { event: 'end', data: { status: 'passed' } })

  // A failing test ends failed; a finished run sends its snapshot and ends straight away.
  const failing = await startRun({ testId: 'missing' })
  const f = await (await events(cloud.url + '/v1/runs/' + failing.id + '/events', cloud.token)).done
  assert.deepEqual(
    f.filter((e) => e.event === 'state').map((e) => e.data.state),
    ['running', 'failed'],
  )
  const replay = await (
    await events(cloud.url + '/v1/runs/' + failing.id + '/events', cloud.token)
  ).done
  assert.deepEqual(
    replay.map((e) => e.event),
    ['run', 'end'],
  )
})

test('SSE is project scoped and passes through the desktop app as a stream', async (t) => {
  const { cloud, upload, startRun, worker } = await setup(t)
  await upload('slow')
  const run = await startRun({ testId: 'slow' })
  const other = await cloud.project('Other team')
  const foreign = await fetch(cloud.url + '/v1/runs/' + run.id + '/events', {
    headers: { authorization: 'Bearer ' + other.token },
  })
  assert.equal(foreign.status, 404)
  assert.equal((await fetch(cloud.url + '/v1/runs/' + run.id + '/events')).status, 401)
  assert.equal(
    (
      await fetch(cloud.url + '/v1/runs/nope/events', {
        headers: { authorization: 'Bearer ' + cloud.token },
      })
    ).status,
    404,
  )

  // Through the local app: connect, then read events as the worker executes.
  const dir = mkdtempSync(join(tmpdir(), 'mellow-runs-app-'))
  const app = await startApp(0, dir, { credentials: memoryStore() })
  t.after(async () => {
    await app.app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const local = (path: string, body?: unknown) =>
    fetch(app.origin + '/api/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'x-mellow': '1', ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  assert.equal((await local('cloud', { url: cloud.url, token: cloud.token })).status, 200)
  const listed = await (await local('cloud/runs')).json()
  assert.equal(listed[0].id, run.id)
  const res = await local('cloud/runs/' + run.id + '/events')
  assert.match(res.headers.get('content-type')!, /text\/event-stream/)
  const seen: RunEvent[] = []
  let firstAt = 0
  const done = readEvents(res.body!, (e) => {
    firstAt ||= Date.now()
    seen.push(e)
  })
  // The first snapshot arrives before the run finishes: the proxy streams, it does not buffer.
  for (let i = 0; i < 100 && !firstAt; i++) await new Promise((r) => setTimeout(r, 20))
  assert.ok(firstAt, 'first event arrived while the run was still queued')
  const workerStarted = Date.now()
  worker()
  await done
  assert.ok(firstAt <= workerStarted)
  assert.deepEqual(
    seen.filter((e) => e.event === 'state').map((e) => e.data.state),
    ['running', 'passed'],
  )
  const previewed = await (
    await local('cloud/runs/preview', {
      testId: 'slow',
      target: { baseUrl: 'http://127.0.0.1:9/' },
    })
  ).json()
  assert.equal(previewed.items[0].testId, 'slow')
})
