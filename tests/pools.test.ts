import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bootCloud } from '../cloud/testing.ts'
import { createQueue, type Job } from '../cloud/queue.ts'
import { diffInputs, type Inputs } from '../cloud/reruns.ts'
import { authenticateWorker } from '../cloud/workertokens.ts'
import { SCHEMA_VERSION, createStep } from '../src/definition.ts'
import type {
  AttemptComparison,
  CloudEnvironment,
  CloudRun,
  EnvironmentInput,
  RunPreview,
  WorkerToken,
} from '../src/cloud.ts'

// Worker pools and worker tokens (#39). No workers run here: jobs are claimed directly, as a
// hosted worker and as a pool's worker would.

const RUNNER = 'mellow/test chromium/1'

async function setup(t: { after(fn: () => unknown): void }) {
  const cloud = await bootCloud()
  t.after(() => cloud.close())
  const other = await cloud.project('Other team')
  async function upload(token = cloud.token) {
    const res = await cloud.call('/v1/tests/hello/versions/1', {
      method: 'PUT',
      token,
      body: {
        schema: SCHEMA_VERSION,
        name: 'Hello',
        steps: [createStep({ action: 'Open', target: '.', value: '' })],
        test: 'hello',
        number: 1,
        summary: 'Version 1',
        created: Date.now(),
        revision: 1,
      },
    })
    assert.ok([200, 201].includes(res.status), JSON.stringify(res.body))
  }
  await upload()
  await upload(other.token)
  const env = (workerPool?: string | null, name = 'Office'): Partial<EnvironmentInput> => ({
    name,
    baseUrl: 'http://intranet.example.test/',
    ...(workerPool === undefined ? {} : { workerPool }),
  })
  async function createEnv(workerPool?: string | null, token = cloud.token, name?: string) {
    const res = await cloud.call('/v1/environments', { token, body: env(workerPool, name) })
    assert.equal(res.status, 201, JSON.stringify(res.body))
    return res.body as CloudEnvironment
  }
  async function editEnv(id: string, workerPool: string | null) {
    const res = await cloud.call('/v1/environments/' + id, {
      method: 'PUT',
      body: env(workerPool),
    })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    return res.body as CloudEnvironment
  }
  const scoped = (body: object) => ('rerun' in body ? body : { testId: 'hello', ...body })
  async function start(body: object, token = cloud.token): Promise<CloudRun> {
    const res = await cloud.call('/v1/runs', { token, body: scoped(body) })
    assert.equal(res.status, 201, JSON.stringify(res.body))
    return res.body
  }
  async function preview(body: object): Promise<RunPreview> {
    const res = await cloud.call('/v1/runs/preview', { body: scoped(body) })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    return res.body
  }
  return { cloud, other, createEnv, editEnv, start, preview }
}

test('an environment revision names its worker pool; changing it writes a revision', async (t) => {
  const { cloud, createEnv, editEnv } = await setup(t)
  const env = await createEnv()
  assert.deepEqual([env.revision, env.workerPool], [1, null])
  const pooled = await editEnv(env.id, 'onprem')
  assert.deepEqual([pooled.revision, pooled.workerPool], [2, 'onprem'])
  // The same pool, however it is written, is not a change.
  assert.equal((await editEnv(env.id, ' OnPrem ')).revision, 2)
  const bad = await cloud.call('/v1/environments/' + env.id, {
    method: 'PUT',
    body: { name: 'Office', baseUrl: 'http://intranet.example.test/', workerPool: 'on prem' },
  })
  assert.equal(bad.status, 400)
  assert.match(bad.body.message, /Worker pool/)
  const history = (await cloud.call('/v1/environments/' + env.id + '/revisions')).body
  assert.deepEqual(
    history.map((r: CloudEnvironment) => [r.revision, r.workerPool]),
    [
      [2, 'onprem'],
      [1, null],
    ],
  )
  const resolved = (await cloud.call('/v1/environments/' + env.id + '/resolved')).body
  assert.equal(resolved.workerPool, 'onprem')
  const first = (await cloud.call('/v1/environments/' + env.id + '/resolved?revision=1')).body
  assert.equal(first.workerPool, null)
  // Back to hosted is a change too.
  assert.deepEqual(
    [(await editEnv(env.id, null)).revision, (await editEnv(env.id, null)).workerPool],
    [3, null],
  )
})

test('hosted workers claim only hosted jobs; a pool claims only its project and pool', async (t) => {
  const { cloud, other, createEnv, start, preview } = await setup(t)
  const { queue } = cloud
  const hostedEnv = await createEnv(null, cloud.token, 'Hosted')
  const poolEnv = await createEnv('onprem')
  const otherEnv = await createEnv('onprem', other.token)

  const p = await preview({ environment: { id: poolEnv.id } })
  assert.equal(p.workerPool, 'onprem')
  assert.equal(p.environment?.workerPool, 'onprem')
  assert.equal((await preview({ environment: { id: hostedEnv.id } })).workerPool, null)
  assert.equal(
    (await preview({ target: { baseUrl: 'https://adhoc.example.com/' } })).workerPool,
    null,
  )

  const pooled = await start({ environment: { id: poolEnv.id } })
  const hosted = await start({ environment: { id: hostedEnv.id } })
  const theirs = await start({ environment: { id: otherEnv.id } }, other.token)
  assert.deepEqual(
    [pooled.workerPool, hosted.workerPool, theirs.workerPool],
    ['onprem', null, 'onprem'],
  )
  const listed = (await cloud.call('/v1/runs')).body as CloudRun[]
  assert.deepEqual(
    listed.map((r) => r.workerPool),
    [null, 'onprem'],
  )
  const attempts = await cloud.db.query<{ run: string; pool: string | null }>(
    'SELECT run_id::text AS run, worker_pool AS pool FROM attempts ORDER BY created_at',
  )
  assert.deepEqual(
    attempts.map((a) => [a.run, a.pool]),
    [
      [pooled.id, 'onprem'],
      [hosted.id, null],
      [theirs.id, 'onprem'],
    ],
  )

  const mine = { project: cloud.projectId, pool: 'onprem' }
  // The pooled job is oldest, yet the hosted worker skips it.
  const h = await queue.claim('hosted', RUNNER)
  assert.equal(h?.runId, hosted.id)
  assert.equal(h?.workerPool, null)
  assert.equal(await queue.claim('hosted', RUNNER), undefined, 'hosted never claims pool jobs')
  assert.equal(await queue.claim('w', RUNNER, { ...mine, pool: 'elsewhere' }), undefined)
  const own = await queue.claim('onprem-1', RUNNER, mine)
  assert.deepEqual([own?.runId, own?.workerPool], [pooled.id, 'onprem'])
  // The same pool name in another project is another pool.
  assert.equal(await queue.claim('onprem-2', RUNNER, mine), undefined)
  const their = await queue.claim('theirs', RUNNER, { project: other.project.id, pool: 'onprem' })
  assert.equal(their?.runId, theirs.id)

  // A dispatch retry stays in the pool.
  assert.ok(await queue.interrupt(own!, 'onprem-1'))
  assert.equal(await queue.claim('hosted', RUNNER), undefined)
  const retry = await queue.claim('onprem-1', RUNNER, mine)
  assert.deepEqual([retry?.runId, retry?.attempt, retry?.workerPool], [pooled.id, 2, 'onprem'])
})

test('concurrency limits apply to pool jobs', async (t) => {
  const { cloud } = await setup(t)
  const queue = createQueue(cloud.db, { concurrency: 1 })
  const pool = { project: cloud.projectId, pool: 'onprem' }
  const enqueue = () =>
    queue.enqueue({
      project: cloud.projectId,
      test: 'hello',
      version: 1,
      target: { baseUrl: 'http://intranet.example.test/' },
      environmentId: 'office',
      workerPool: 'onprem',
    })
  const [a, b] = [await enqueue(), await enqueue()]
  const first = (await queue.claim('p1', RUNNER, pool)) as Job
  assert.equal(first.runId, a)
  assert.equal(await queue.claim('p2', RUNNER, pool), undefined)
  assert.ok(await queue.finish(first, 'p1', 'passed'))
  assert.equal((await queue.claim('p2', RUNNER, pool))?.runId, b)
})

test('reruns keep the original revision pool; another revision lists the pool change', async (t) => {
  const { cloud, createEnv, editEnv, start, preview } = await setup(t)
  const env = await createEnv('onprem')
  const original = await start({ environment: { id: env.id } })
  const pool = { project: cloud.projectId, pool: 'onprem' }
  const job = (await cloud.queue.claim('onprem-1', RUNNER, pool))!
  assert.ok(await cloud.queue.finish(job, 'onprem-1', 'passed'))
  // The environment moves to hosted workers afterwards.
  assert.equal((await editEnv(env.id, null)).revision, 2)

  const pinned = { rerun: { runId: original.id } }
  const p = await preview(pinned)
  assert.deepEqual([p.workerPool, p.environment?.revision, p.items[0].changes], ['onprem', 1, []])
  const again = await start(pinned)
  assert.deepEqual([again.workerPool, again.environmentRevision], ['onprem', 1])
  assert.equal(await cloud.queue.claim('hosted', RUNNER), undefined)
  assert.equal((await cloud.queue.claim('onprem-1', RUNNER, pool))?.runId, again.id)

  const moved = { rerun: { runId: original.id }, environment: { id: env.id } }
  const change = [
    { input: 'revision', from: 'revision 1', to: 'revision 2' },
    { input: 'pool', from: 'Pool onprem', to: 'Hosted workers' },
  ]
  const q = await preview(moved)
  assert.deepEqual([q.workerPool, q.items[0].changes], [null, change])
  const elsewhere = await start(moved)
  assert.equal(elsewhere.workerPool, null)
  assert.deepEqual(elsewhere.items[0].changes, change)
  const compared: AttemptComparison = (
    await cloud.call(`/v1/compare?a=${job.attemptId}&b=${elsewhere.items[0].attempts[0].id}`)
  ).body
  assert.deepEqual([compared.a.pool, compared.b.pool], ['onprem', null])
  assert.deepEqual(compared.changes, change)
})

test('changed inputs name the pool', () => {
  const base: Inputs = {
    version: 1,
    runner: null,
    environment: { id: 'e', name: 'Office', revision: 1 },
    pool: null,
    baseUrl: 'https://s.example.com/',
    allowedHosts: ['s.example.com'],
    variables: {},
    secretRefs: {},
    fingerprints: null,
  }
  assert.deepEqual(diffInputs(base, base), [])
  assert.deepEqual(diffInputs(base, { ...base, pool: 'onprem' }), [
    { input: 'pool', from: 'Hosted workers', to: 'Pool onprem' },
  ])
  assert.deepEqual(diffInputs({ ...base, pool: 'a' }, { ...base, pool: 'b' }), [
    { input: 'pool', from: 'Pool a', to: 'Pool b' },
  ])
})

test('worker tokens: scoped to a project and pool, hashed, shown once and revocable', async (t) => {
  const { cloud, other } = await setup(t)
  const { call } = cloud
  const created = await call('/v1/worker-tokens', { body: { pool: 'OnPrem', name: 'Office' } })
  assert.equal(created.status, 201, JSON.stringify(created.body))
  const { token, ...shown } = created.body as WorkerToken & { token: string }
  assert.match(token, /^mlwk_[\w-]{43}$/)
  assert.deepEqual(
    [shown.name, shown.pool, shown.prefix, shown.revoked],
    ['Office', 'onprem', token.slice(0, 11), null],
  )
  assert.equal((await call('/v1/worker-tokens', { body: { pool: 'no pool' } })).status, 400)
  assert.equal((await call('/v1/worker-tokens', { body: {} })).status, 400)
  assert.equal((await call('/v1/worker-tokens', { token: '' })).status, 401)

  // Stored hashed; listing never returns the value.
  const rows = await cloud.db.query('SELECT * FROM worker_tokens')
  assert.ok(!JSON.stringify(rows).includes(token))
  const list = (await call('/v1/worker-tokens')).body as WorkerToken[]
  assert.deepEqual(
    list.map((w) => w.id),
    [shown.id],
  )
  assert.ok(!JSON.stringify(list).includes(token))
  assert.ok(!('token' in list[0]))

  // A worker token authenticates a worker for its project and pool, and nothing else.
  assert.deepEqual(await authenticateWorker(cloud.db, token), {
    project: cloud.projectId,
    pool: 'onprem',
  })
  assert.notEqual(((await call('/v1/worker-tokens')).body as WorkerToken[])[0].lastUsed, null)
  assert.equal((await call('/v1/project', { token })).status, 401)
  assert.equal((await call('/v1/environments', { token })).status, 401)
  assert.equal(await authenticateWorker(cloud.db, cloud.token), undefined)
  assert.equal(await authenticateWorker(cloud.db, token + 'x'), undefined)

  // Another project neither sees nor revokes it.
  assert.deepEqual((await call('/v1/worker-tokens', { token: other.token })).body, [])
  const foreign = await call('/v1/worker-tokens/' + shown.id, {
    method: 'DELETE',
    token: other.token,
  })
  assert.equal(foreign.status, 404)
  assert.ok(await authenticateWorker(cloud.db, token))

  const revoked = await call('/v1/worker-tokens/' + shown.id, { method: 'DELETE' })
  assert.deepEqual([revoked.status, revoked.body], [200, { revoked: true }])
  assert.equal(await authenticateWorker(cloud.db, token), undefined)
  assert.equal((await call('/v1/worker-tokens/' + shown.id, { method: 'DELETE' })).status, 404)
  const after = (await call('/v1/worker-tokens')).body as WorkerToken[]
  assert.equal(typeof after[0].revoked, 'number')
})
