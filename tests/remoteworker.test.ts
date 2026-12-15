import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { bootCloud } from '../cloud/testing.ts'
import { isFinal } from '../cloud/attempts.ts'
import { dbBackend } from '../cloud/dbbackend.ts'
import { apiUrl, remoteBackend, type RemoteBackendOptions } from '../cloud/remotebackend.ts'
import { fingerprint, projectSecretVar } from '../cloud/secrets.ts'
import type { CloudOptions } from '../cloud/server.ts'
import { startWorker, type Worker } from '../cloud/worker.ts'
import { timeouts } from '../server/engine.ts'
import { SCHEMA_VERSION, createStep, type StepDraft } from '../src/definition.ts'
import type { CloudEnvironment, CloudRun } from '../src/cloud.ts'

// Customer-hosted workers (#41): the cloud API runs with no in-process workers and an environment
// on pool `onprem`; a worker reaches it only through the worker API (remoteBackend over HTTP with
// a worker token), with no database or object store.

timeouts.step = 8000

const open = (target: string) => createStep({ action: 'Open', target, value: '' })
const see = (text: string): StepDraft => ({
  action: 'Check visible',
  target: { by: 'text', value: text },
  value: '',
})
const SECRET = 'remote-only-s3cret-value'
const definitions: Record<string, StepDraft[]> = {
  hello: [open('.'), see('Hello')],
  broken: [open('.'), see('Hello'), see('Not on the page')],
  // The page answers after 5 s; the last step must never run.
  slow: [open('.'), see('Hello'), open('slow'), see('Slow done')],
  // The page compares the typed password with its reverse, so the secret is in no response.
  login: [
    open('login'),
    { action: 'Fill', target: { by: 'label', value: 'Password' }, value: '{{password}}' },
    { action: 'Check text', target: { by: 'css', value: '#m' }, value: 'Matched' },
  ],
}

const until = async (check: () => boolean | Promise<boolean>, ms = 15_000) => {
  for (const end = Date.now() + ms; Date.now() < end;)
    if (await check()) return
    else await new Promise((done) => setTimeout(done, 25))
  throw Error('Timed out')
}

async function setup(
  t: { after(fn: () => unknown): void },
  options: Omit<CloudOptions, 'db'> = {},
) {
  const cloud = await bootCloud(options)
  const slow = { requested: 0, answered: 0 }
  const server = createServer((req, res) => {
    const page = (body: string) => res.writeHead(200, { 'content-type': 'text/html' }).end(body)
    if (req.url === '/slow') {
      slow.requested++
      const timer = setTimeout(() => (slow.answered++, page('<p>Slow done</p>')), 5000)
      req.on('close', () => clearTimeout(timer))
      return
    }
    if (req.url === '/login')
      return page(`<label>Password <input id="p" type="password"></label><p id="m"></p>
<script>p.oninput = () => (m.textContent =
  [...p.value].reverse().join('') === ${JSON.stringify([...SECRET].reverse().join(''))}
    ? 'Matched' : 'Other')</script>`)
    page('<h1>Hello</h1>')
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const site = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/'
  const root = mkdtempSync(join(tmpdir(), 'mellow-remote-test-'))
  const workers: Worker[] = []
  const secretVar = projectSecretVar(cloud.projectId, 'PASSWORD')
  process.env.MELLOW_FINGERPRINT_KEY = 'remote-test-fingerprint-key'
  process.env[secretVar] = SECRET
  t.after(async () => {
    await Promise.all(workers.map((w) => w.stop()))
    await cloud.close()
    delete process.env[secretVar]
    server.closeAllConnections()
    server.close()
    rmSync(root, { recursive: true, force: true })
  })
  for (const name of Object.keys(definitions)) {
    const steps = definitions[name].map((s) => ('id' in s ? s : createStep(s)))
    const res = await cloud.call('/v1/tests/' + name + '/versions/1', {
      method: 'PUT',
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
  async function environment(workerPool: string | null, name = 'Office') {
    const res = await cloud.call('/v1/environments', {
      body: { name, baseUrl: site, workerPool, secrets: { password: 'env:PASSWORD' } },
    })
    assert.equal(res.status, 201, JSON.stringify(res.body))
    return res.body as CloudEnvironment
  }
  const onprem = await environment('onprem')
  async function workerToken(pool = 'onprem', token = cloud.token) {
    const res = await cloud.call('/v1/worker-tokens', { token, body: { pool } })
    assert.equal(res.status, 201, JSON.stringify(res.body))
    return res.body as { id: string; token: string }
  }
  const { token } = await workerToken()
  async function start(testId: string, body: object = {}): Promise<CloudRun> {
    const res = await cloud.call('/v1/runs', {
      body: { testId, environment: { id: onprem.id }, ...body },
    })
    assert.equal(res.status, 201, JSON.stringify(res.body))
    return res.body
  }
  const get = async (id: string): Promise<CloudRun> => (await cloud.call('/v1/runs/' + id)).body
  async function settle(id: string) {
    let r: CloudRun | undefined
    await until(async () => isFinal((r = await get(id)).status))
    return r!
  }
  /** A customer-hosted worker: the worker API only, with the pool's worker token. */
  async function remote(name: string, options: Partial<RemoteBackendOptions> = {}) {
    const backend = await remoteBackend({ url: cloud.url, token, ...options })
    const w = startWorker({
      backend,
      name,
      root,
      pollMs: 30,
      evidenceMaxBytes: backend.evidenceMaxBytes,
    })
    workers.push(w)
    return w
  }
  /** A hosted worker of the same cloud: database backend, no pool. */
  function hosted(name: string) {
    const w = startWorker({ backend: dbBackend(cloud), name, root, pollMs: 30 })
    workers.push(w)
    return w
  }
  const workerOf = async (attempt: string) =>
    (
      await cloud.db.query<{ worker: string }>(
        'SELECT worker_id AS worker FROM attempts WHERE id = $1',
        [attempt],
      )
    )[0].worker
  return {
    cloud,
    site,
    slow,
    onprem,
    token,
    environment,
    workerToken,
    start,
    get,
    settle,
    remote,
    hosted,
    workerOf,
  }
}

test('MELLOW_API_URL must be https, except to loopback hosts', () => {
  assert.equal(apiUrl('https://mellow.example.com/'), 'https://mellow.example.com')
  assert.equal(apiUrl('https://example.com/mellow/'), 'https://example.com/mellow')
  assert.equal(apiUrl('http://127.0.0.1:4180'), 'http://127.0.0.1:4180')
  assert.equal(apiUrl('http://localhost:4180/'), 'http://localhost:4180')
  assert.equal(apiUrl('http://[::1]:4180'), 'http://[::1]:4180')
  assert.throws(() => apiUrl('http://mellow.example.com'), /https/)
  assert.throws(() => apiUrl('http://127.0.0.1.example.com'), /https/)
  assert.throws(() => apiUrl(undefined), /MELLOW_API_URL/)
})

test('a remote worker runs its pool’s jobs end to end and uploads failed evidence; hosted workers skip them', async (t) => {
  const { cloud, start, settle, remote, hosted, environment, workerOf } = await setup(t)
  // The hosted worker starts first and polls throughout, yet never takes a pool job.
  const h = hosted('hosted')
  const passing = await start('hello')
  const failing = await start('broken')
  const elsewhere = await start('hello', {
    environment: { id: (await environment(null, 'Hosted')).id },
  })
  assert.deepEqual(
    [passing.workerPool, failing.workerPool, elsewhere.workerPool],
    ['onprem', 'onprem', null],
  )
  // Nothing claims the pool's jobs until a remote worker of the pool runs.
  await settle(elsewhere.id)
  assert.equal((await cloud.call('/v1/runs/' + passing.id)).body.status, 'queued')
  await remote('onprem-1')

  const ok = await settle(passing.id)
  assert.equal(ok.status, 'passed')
  const bad = await settle(failing.id)
  assert.equal(bad.status, 'failed')
  const attempt = bad.items[0].attempts[0]
  assert.match(attempt.error ?? attempt.result?.steps[2].error ?? '', /Not on the page/)
  assert.equal(await workerOf(ok.items[0].attempts[0].id), 'onprem-1')
  assert.equal(await workerOf(attempt.id), 'onprem-1')
  assert.equal(await workerOf((await settle(elsewhere.id)).items[0].attempts[0].id), 'hosted')
  assert.equal(h.current(), undefined)

  // The failed attempt's evidence went through the worker API into the cloud's store.
  const m = (await cloud.call(`/v1/runs/${bad.id}/attempts/${attempt.id}/evidence`)).body
  assert.equal(m.detailed, true, JSON.stringify(m))
  assert.equal(m.reason, 'failed')
  assert.equal(m.index.focus, 2)
  assert.ok(m.objects.some((o: { kind: string }) => o.kind === 'image'))
  const chunk = m.objects.find((o: { name: string }) => o.name === 'steps/0.json.gz')
  const body = await fetch(chunk.url)
  assert.equal(body.status, 200)
  // Served with Content-Encoding: gzip, so fetch has already decompressed it.
  const records = JSON.parse(await body.text())
  assert.ok(records.requests.length >= 1)
  // A passing attempt keeps only its summary.
  const passed = ok.items[0].attempts[0]
  assert.equal(
    (await cloud.call(`/v1/runs/${ok.id}/attempts/${passed.id}/evidence`)).body.detailed,
    false,
  )
})

test('secret values stay on the remote worker; only fingerprints reach the cloud', async (t) => {
  const { cloud, start, settle, remote } = await setup(t)
  const sent: string[] = []
  const capture: typeof fetch = async (input, init) => {
    const body = init?.body
    if (typeof body === 'string') {
      sent.push(body)
      // Evidence objects are gzipped and base64-encoded: inspect them decoded too.
      const parsed = JSON.parse(body)
      for (const o of parsed.objects ?? [])
        sent.push(
          o.kind === 'requests'
            ? gunzipSync(Buffer.from(o.body, 'base64')).toString()
            : Buffer.from(o.body, 'base64').toString('latin1'),
        )
    }
    sent.push(String(input))
    return fetch(input, init)
  }
  await remote('onprem-1', { fetch: capture })
  // Diagnostic: evidence is uploaded even though it passes.
  const run = await settle((await start('login', { diagnostic: true })).id)
  assert.equal(run.status, 'passed', JSON.stringify(run.items[0].attempts[0]))
  const attempt = run.items[0].attempts[0]
  assert.equal(
    (await cloud.call(`/v1/runs/${run.id}/attempts/${attempt.id}/evidence`)).body.reason,
    'diagnostic',
  )
  assert.ok(
    sent.some((b) => b.includes('"objects"')),
    'the evidence upload was captured',
  )
  assert.ok(sent.some((b) => /"[0-9a-f]{64}"/.test(b) && b.includes('password')))
  for (const b of sent)
    assert.ok(!b.includes(SECRET), 'a secret value was sent: ' + b.slice(0, 200))
  const [row] = await cloud.db.query<{ fingerprints: Record<string, string> }>(
    'SELECT secret_fingerprints AS fingerprints FROM attempts WHERE id = $1',
    [attempt.id],
  )
  assert.deepEqual(row.fingerprints, {
    password: fingerprint(process.env.MELLOW_FINGERPRINT_KEY!, 'env:PASSWORD', SECRET),
  })
})

test('cancelling stops a running attempt on a remote worker', async (t) => {
  // A short lease means frequent heartbeats, which carry the cancel request.
  const { cloud, slow, start, get, settle, remote } = await setup(t, { queue: { leaseMs: 3000 } })
  await remote('onprem-1')
  const run = await start('slow')
  await until(async () => {
    const steps = (await get(run.id)).items[0].attempts.at(-1)?.progress?.steps ?? []
    return steps.length === 3 && steps[2].status === 'running' && slow.requested === 1
  })
  const began = Date.now()
  const res = await cloud.call('/v1/runs/' + run.id + '/cancel', { body: {} })
  assert.deepEqual([res.body.cancelled, res.body.stopping], [0, 1])
  const r = await settle(run.id)
  assert.ok(Date.now() - began < 4000, 'stopped before the slow page answered')
  assert.equal(r.status, 'cancelled')
  assert.equal(r.items[0].attempts.length, 1, 'never retried')
  assert.equal(slow.answered, 0)
  assert.deepEqual(
    r.items[0].attempts[0].result!.steps.map((s) => s.status),
    ['passed', 'passed', 'interrupted'],
  )
  const m = (await cloud.call(`/v1/runs/${r.id}/attempts/${r.items[0].attempts[0].id}/evidence`))
    .body
  assert.deepEqual([m.detailed, m.reason], [true, 'cancelled'])
})

test('a remote worker that goes silent is reaped by the cloud and the job is dispatched again', async (t) => {
  // No in-process workers: only the API's own reaper interrupts expired leases.
  const { cloud, start, settle, remote, workerOf } = await setup(t, {
    queue: { leaseMs: 800 },
    reapMs: 100,
  })
  let claimed = false
  // This worker's network fails for good right after its first claim.
  const partitioned: typeof fetch = async (input, init) => {
    if (claimed) throw new TypeError('fetch failed')
    const res = await fetch(input, init)
    if (String(input).endsWith('/claim')) {
      const { job } = await res.clone().json()
      claimed = !!job
    }
    return res
  }
  await remote('lost', { fetch: partitioned, retryDelays: [10, 10] })
  const run = await start('hello')
  await until(() => claimed)
  await remote('onprem-2')
  const r = await settle(run.id)
  assert.equal(r.status, 'passed')
  const [first, retry] = r.items[0].attempts
  assert.deepEqual(
    [first.state, first.error, first.stepStarted],
    ['interrupted', 'The worker stopped responding', null],
  )
  assert.deepEqual([retry.state, retry.dispatch], ['passed', 2])
  assert.equal(await workerOf(first.id), 'lost')
  assert.equal(await workerOf(retry.id), 'onprem-2')
})

test('a remote worker cut off from the cloud stops executing once its lease could have expired', async (t) => {
  const { start, get, remote, slow } = await setup(t, { queue: { leaseMs: 800 }, reapMs: 100 })
  let started = false
  // The network fails for good once the first step has started.
  const partitioned: typeof fetch = async (input, init) => {
    if (started) throw new TypeError('fetch failed')
    const res = await fetch(input, init)
    if (String(input).endsWith('/step-started')) started = (await res.clone().json()).started
    return res
  }
  const w = await remote('cut-off', { fetch: partitioned, retryDelays: [10] })
  const run = await start('slow')
  await until(() => started)
  // The slow page answers after 5 s; the worker gives the attempt up well before that.
  await until(() => !w.current(), 2500)
  assert.equal(slow.answered, 0)
  await until(async () => (await get(run.id)).items[0].attempts[0].state === 'interrupted')
})

test('transient network errors are retried and never end an attempt', async (t) => {
  const { start, settle, remote } = await setup(t)
  let n = 0
  // Every other request fails before it reaches the cloud.
  const flaky: typeof fetch = async (input, init) => {
    if (n++ % 2) throw new TypeError('fetch failed')
    return fetch(input, init)
  }
  await remote('onprem-1', { fetch: flaky, retryDelays: [10, 10, 10] })
  const r = await settle((await start('broken')).id)
  assert.equal(r.status, 'failed')
  assert.equal(r.items[0].attempts.length, 1)
  assert.equal(r.items[0].attempts[0].dispatch, 1)
})

test('worker tokens reach only their own project and pool; project tokens are refused', async (t) => {
  const { cloud, onprem, token, workerToken, start } = await setup(t, {
    evidence: { maxBytes: 1000 },
  })
  const other = await cloud.project('Other team')
  const theirToken = (await workerToken('onprem', other.token)).token
  const otherPool = (await workerToken('elsewhere')).token
  await cloud.call('/v1/tests/hello/versions/1', {
    method: 'PUT',
    token: other.token,
    body: {
      schema: SCHEMA_VERSION,
      name: 'Hello',
      steps: [createStep({ action: 'Open', target: '.', value: '' })],
      test: 'hello',
      number: 1,
      summary: 'First',
      created: Date.now(),
      revision: 1,
    },
  })
  const theirEnv = await cloud.call('/v1/environments', {
    token: other.token,
    body: { name: 'Theirs', baseUrl: 'http://intranet.example.test/', workerPool: 'onprem' },
  })
  const theirRun = await cloud.call('/v1/runs', {
    token: other.token,
    body: { testId: 'hello', environment: { id: theirEnv.body.id } },
  })
  assert.equal(theirRun.status, 201)
  const mine = await start('hello')

  async function api(
    path: string,
    init: { token?: string; worker?: string; method?: string; body?: unknown } = {},
  ) {
    const res = await fetch(cloud.url + '/v1/worker' + path, {
      method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
      headers: {
        authorization: 'Bearer ' + (init.token ?? token),
        ...(init.worker !== '' ? { 'mellow-worker': init.worker ?? 'w1' } : {}),
        ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    })
    return { status: res.status, body: await res.json() }
  }
  const claim = (tok: string, worker = 'w1') =>
    api('/claim', { token: tok, worker, body: { runner: 'mellow/test chromium/1' } })

  // Project tokens are not worker tokens, and worker tokens are not project tokens.
  assert.equal((await api('/', { token: cloud.token })).status, 401)
  assert.equal((await claim(cloud.token)).status, 401)
  assert.equal((await cloud.call('/v1/runs', { token })).status, 401)
  assert.equal((await api('/', { token: token + 'x' })).status, 401)
  assert.deepEqual((await api('/')).body, {
    project: cloud.projectId,
    pool: 'onprem',
    leaseMs: cloud.queue.leaseMs,
    evidenceMaxBytes: 1000,
  })

  // Claims stay in the token's project and pool; the request cannot name another.
  assert.equal((await claim(otherPool)).body.job, null)
  const theirs = (await claim(theirToken, 'them')).body.job
  assert.equal(theirs.runId, theirRun.body.id)
  const forged = await api('/claim', {
    body: { runner: 'x', pool: { project: other.project.id, pool: 'onprem' } },
  })
  assert.equal(forged.status, 400, 'unknown fields are refused')
  const job = (await claim(token)).body.job
  assert.deepEqual([job.runId, job.projectId, job.workerPool], [mine.id, cloud.projectId, 'onprem'])
  assert.equal((await claim(token)).body.job, null)

  // Every attempt operation checks project, pool and claiming worker.
  const at = (id: string, op: string) => '/attempts/' + id + '/' + op
  const ops: [string, string, unknown?][] = [
    ['POST', 'heartbeat'],
    ['POST', 'step-started'],
    ['POST', 'progress', { steps: [] }],
    ['POST', 'fingerprints', { password: 'a'.repeat(64) }],
    ['GET', 'cancel'],
    ['GET', 'test'],
    ['GET', 'revision'],
    ['POST', 'interrupt', {}],
    ['POST', 'finish', { state: 'passed' }],
  ]
  for (const [method, op, body] of ops) {
    const refused = [
      await api(at(theirs.attemptId, op), { method, body }),
      await api(at(job.attemptId, op), { method, body, token: theirToken, worker: 'them' }),
      await api(at(job.attemptId, op), { method, body, token: otherPool }),
      await api(at(job.attemptId, op), { method, body, worker: 'someone-else' }),
    ]
    assert.deepEqual(
      refused.map((r) => r.status),
      [404, 404, 404, 404],
      op,
    )
  }
  assert.equal(
    (await api(at(job.attemptId, 'heartbeat'), { method: 'POST', worker: '' })).status,
    400,
  )
  assert.equal((await api(at('not-a-uuid', 'test'))).status, 400)

  // The claiming worker gets what the attempt pins, not what it asks for.
  const version = (await api(at(job.attemptId, 'test') + '?test=other&version=9')).body.version
  assert.deepEqual([version.test, version.number], ['hello', 1])
  const revision = (await api(at(job.attemptId, 'revision'))).body
  assert.deepEqual(
    [revision.environmentId, revision.workerPool, revision.secretRefs],
    [onprem.id, 'onprem', { password: 'env:PASSWORD' }],
  )
  assert.deepEqual((await api(at(job.attemptId, 'heartbeat'), { method: 'POST' })).body, {
    held: true,
    cancelRequested: false,
  })
  assert.deepEqual(
    (await api('/states', { body: { attemptIds: [job.attemptId, theirs.attemptId] } })).body,
    {
      states: { [job.attemptId]: 'running' },
    },
  )

  // Evidence: names and hashes are checked and the cloud's cap is enforced.
  const object = (body: Buffer, name?: string) => {
    const sha256 = createHash('sha256').update(body).digest('hex')
    return {
      name: name ?? 'images/' + sha256 + '.jpg',
      kind: 'image',
      steps: ['s1'],
      body: body.toString('base64'),
      raw: body.length,
      sha256,
    }
  }
  const index = {
    format: 1,
    evidence: {},
    omitted: {},
    test: { steps: [] },
    frames: [],
    setup: 0,
    teardown: 0,
  }
  const upload = (objects: unknown[], tok = token, idx: object = index) =>
    api(at(job.attemptId, 'evidence'), {
      method: 'PUT',
      token: tok,
      body: {
        reason: 'failed',
        index: idx,
        omitted: { images: 0, requestChunks: 0, requests: 0 },
        rawBytes: 0,
        objects,
      },
    })
  assert.equal((await upload([object(Buffer.alloc(10))], theirToken)).status, 404)
  assert.equal((await upload([object(Buffer.alloc(2000))])).status, 413)
  assert.equal((await upload([object(Buffer.alloc(10), 'images/../../x.jpg')])).status, 400)
  assert.equal((await upload([{ ...object(Buffer.alloc(10)), body: 'AAAA' }])).status, 400)
  const unreadable = await upload([object(Buffer.alloc(10))], token, { format: 1, evidence: {} })
  assert.equal(unreadable.status, 400, 'an index the viewer cannot read is refused')
  // Overlapping uploads (a retry while the first is still stored): one wins, nothing is deleted.
  const image = object(Buffer.alloc(10))
  const both = await Promise.all([upload([image]), upload([image])])
  assert.deepEqual(both.map((r) => r.status).sort(), [201, 409], 'one bundle per attempt')
  const key = `projects/${job.projectId}/runs/${job.runId}/attempts/${job.attemptId}/${image.name}`
  assert.ok(await cloud.store.get(key), 'the stored bundle keeps its objects')

  // Revoking a token refuses its very next request.
  const listed = (await cloud.call('/v1/worker-tokens')).body as { id: string; pool: string }[]
  const onpremToken = listed.find((w) => w.pool === 'onprem')!
  await cloud.call('/v1/worker-tokens/' + onpremToken.id, { method: 'DELETE' })
  assert.equal((await api(at(job.attemptId, 'heartbeat'), { method: 'POST' })).status, 401)
  assert.equal((await claim(token)).status, 401)
  await assert.rejects(remoteBackend({ url: cloud.url, token, retryDelays: [] }), /refused/)
})
