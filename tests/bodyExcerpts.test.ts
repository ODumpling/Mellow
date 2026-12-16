import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bootCloud } from '../cloud/testing.ts'
import { startWorker, type Worker } from '../cloud/worker.ts'
import { dbBackend } from '../cloud/dbbackend.ts'
import { start } from '../server/index.ts'
import { timeouts } from '../server/engine.ts'
import { SCHEMA_VERSION, createStep } from '../src/definition.ts'
import type { CloudRun, RunPreview } from '../src/cloud.ts'
import type { RequestInfo, Run } from '../src/model.ts'

// #66: testers approve response body excerpts from the app and the cloud API.

timeouts.step = 3000

test('local runs: approved excerpts on the demo shop, withheld HTML, reruns keep the approval', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mellow-excerpts-'))
  const { app, origin } = await start(0, dir, { headless: true })
  t.after(async () => {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const call = async (path: string, body?: unknown) => {
    const r = await fetch(origin + '/api/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'x-mellow': '1', ...(body ? { 'content-type': 'application/json' } : {}) },
      body: JSON.stringify(body),
    })
    return { status: r.status, body: (await r.json()) as any }
  }
  const api = async (path: string, body?: unknown) => {
    const r = await call(path, body)
    assert.equal(r.status, 200, JSON.stringify(r.body))
    return r.body
  }
  const finished = async (id: string): Promise<Run> => {
    for (let i = 0; i < 150; i++) {
      const r = await api('runs/' + id)
      if (!['Queued', 'Running', 'Paused'].includes(r.status)) return r
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw Error('Run did not finish')
  }
  const basket = (await api('state')).tests.find(
    (x: { name: string }) => x.name === 'Demo · Add a notebook to the basket',
  )
  const find = (r: Run, path: string) => r.requests.find((q) => q.url === origin + path)!

  // Approve /basket (the demo's basket API): the failed run's 500 shows a JSON excerpt, with
  // credential fields redacted.
  const approved = await finished(
    (
      await api('runs', {
        env: 'demo',
        test: basket.id,
        bodyExcerpts: { urls: ['/basket'] },
      })
    ).id,
  )
  assert.equal(approved.status, 'Failed')
  assert.deepEqual(approved.bodyExcerpts, { urls: ['/basket'] })
  const post = find(approved, '/basket/demo/')
  assert.equal(post.status, 500)
  assert.match(post.excerpt!, /"error":"Basket service unavailable/)
  assert.match(post.excerpt!, /"sessionToken":"\[redacted\]"/)
  assert.doesNotMatch(post.excerpt!, /demo-[0-9a-f]{8}/)
  assert.equal(post.contentType, 'application/json')
  assert.equal(post.excerptWithheld, undefined)
  // Outside the prefix: nothing kept, nothing said.
  const page = find(approved, '/demo/')
  assert.deepEqual(
    [page.excerpt, page.excerptWithheld, page.contentType],
    [undefined, undefined, undefined],
  )

  // An HTML response under an approved prefix is withheld and labelled so.
  const html = await finished(
    (
      await api('runs', {
        env: 'demo',
        test: basket.id,
        bodyExcerpts: { urls: ['.'], maxChars: 200 },
      })
    ).id,
  )
  const doc = find(html, '/demo/')
  assert.equal(doc.excerpt, undefined)
  assert.equal(doc.excerptWithheld, 'type')
  assert.equal(doc.contentType, 'text/html')

  // Without an approval nothing is recorded.
  const plain = await finished((await api('runs', { env: 'demo', test: basket.id })).id)
  assert.equal(plain.bodyExcerpts, undefined)
  assert.ok(plain.requests.every((q: RequestInfo) => q.excerpt === undefined && !q.excerptWithheld))

  // A rerun keeps the original approval; an explicit null approves none.
  const rerun = await finished((await api('runs', { parent: approved.id })).id)
  assert.deepEqual(rerun.bodyExcerpts, { urls: ['/basket'] })
  assert.match(find(rerun, '/basket/demo/').excerpt!, /"sessionToken":"\[redacted\]"/)
  const cleared = await finished(
    (await api('runs', { parent: approved.id, bodyExcerpts: null })).id,
  )
  assert.equal(cleared.bodyExcerpts, undefined)
  assert.equal(find(cleared, '/basket/demo/').excerpt, undefined)

  // Limits: at most 4,000 characters, at least one usable prefix.
  for (const bodyExcerpts of [
    { urls: ['/api'], maxChars: 4001 },
    { urls: [] },
    { urls: ['javascript:alert(1)'] },
    // A query or fragment would be dropped before matching and widen the approval.
    { urls: ['?id=123'] },
    { urls: ['/api#x'] },
  ])
    assert.equal(
      (await call('runs', { env: 'demo', test: basket.id, bodyExcerpts })).status,
      400,
      JSON.stringify(bodyExcerpts),
    )
})

test('cloud runs: bodyExcerpts is stored, previewed, executed and kept by reruns', async (t) => {
  const cloud = await bootCloud()
  const server = createServer((req, res) => {
    if (req.url === '/api/basket')
      return void res
        .writeHead(500, { 'content-type': 'application/json' })
        .end(JSON.stringify({ error: 'Out of stock', access_token: 'tok-cloud-secret-1' }))
    if (req.url === '/api/basket/help')
      return void res.writeHead(200, { 'content-type': 'text/html' }).end('<p>help</p>')
    // A JSON body that never finishes: no excerpt can be kept, and the report says so.
    if (req.url === '/api/basket/stream')
      return void res.writeHead(200, { 'content-type': 'application/json' }).write('{"a":')
    res
      .writeHead(200, { 'content-type': 'text/html' })
      .end(
        `<h1>Shop</h1><script>fetch('/api/basket');fetch('/api/basket/stream');fetch('/api/basket/help').then(()=>document.body.insertAdjacentHTML('beforeend','<p>Loaded</p>'))</script>`,
      )
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const site = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/'
  const root = mkdtempSync(join(tmpdir(), 'mellow-excerpts-cloud-'))
  const workers: Worker[] = []
  t.after(async () => {
    await Promise.all(workers.map((w) => w.stop()))
    await cloud.close()
    server.closeAllConnections()
    server.close()
    rmSync(root, { recursive: true, force: true })
  })
  const steps = [
    createStep({ action: 'Open', target: '.', value: '' }),
    createStep({ action: 'Check visible', target: { by: 'text', value: 'Loaded' }, value: '' }),
    createStep({ action: 'Check visible', target: { by: 'text', value: 'Never' }, value: '' }),
  ]
  const put = await cloud.call('/v1/tests/shop/versions/1', {
    method: 'PUT',
    body: {
      schema: SCHEMA_VERSION,
      name: 'Shop',
      steps,
      test: 'shop',
      number: 1,
      summary: 'Version 1',
      created: Date.now(),
      revision: 1,
    },
  })
  assert.ok([200, 201].includes(put.status), JSON.stringify(put.body))
  const target = { target: { baseUrl: site } }
  const approval = { urls: ['/api/basket'], maxChars: 300 }

  const preview = await cloud.call('/v1/runs/preview', {
    body: { ...target, testId: 'shop', bodyExcerpts: approval },
  })
  assert.equal(preview.status, 200, JSON.stringify(preview.body))
  assert.deepEqual((preview.body as RunPreview).bodyExcerpts, approval)

  const bad = await cloud.call('/v1/runs', {
    body: { ...target, testId: 'shop', bodyExcerpts: { urls: ['/api'], maxChars: 5000 } },
  })
  assert.equal(bad.status, 400)

  const started = await cloud.call('/v1/runs', {
    body: { ...target, testId: 'shop', bodyExcerpts: approval },
  })
  assert.equal(started.status, 201, JSON.stringify(started.body))
  const run = started.body as CloudRun
  assert.deepEqual(run.bodyExcerpts, approval)
  const listed = (await cloud.call('/v1/runs')).body as { id: string; bodyExcerpts: unknown }[]
  assert.deepEqual(listed.find((r) => r.id === run.id)?.bodyExcerpts, approval)

  // The worker runs with the approval: the attempt's requests hold the redacted excerpt.
  const excerpted: RequestInfo[] = []
  workers.push(
    startWorker({
      backend: dbBackend(cloud),
      root,
      pollMs: 30,
      deps: {
        async collect(job, r) {
          if (job.runId === run.id) excerpted.push(...r.requests)
        },
      },
    }),
  )
  const settle = async (id: string) => {
    for (let i = 0; i < 300; i++) {
      const r = (await cloud.call('/v1/runs/' + id)).body as CloudRun
      if (!['queued', 'running'].includes(r.status)) return r
      await new Promise((done) => setTimeout(done, 50))
    }
    throw Error('Run did not finish')
  }
  assert.equal((await settle(run.id)).status, 'failed')
  const json = excerpted.find((q) => q.url.endsWith('/api/basket'))!
  assert.match(json.excerpt!, /"error":"Out of stock"/)
  assert.match(json.excerpt!, /"access_token":"\[redacted\]"/)
  const help = excerpted.find((q) => q.url.endsWith('/api/basket/help'))!
  assert.deepEqual(
    [help.excerpt, help.excerptWithheld, help.contentType],
    [undefined, 'type', 'text/html'],
  )
  const stream = excerpted.find((q) => q.url.endsWith('/api/basket/stream'))!
  assert.deepEqual([stream.excerpt, stream.excerptWithheld], [undefined, 'unavailable'])

  // A rerun keeps the approval and lists no change; changing it is a changed input.
  const same = await cloud.call('/v1/runs/preview', { body: { rerun: { runId: run.id } } })
  assert.deepEqual((same.body as RunPreview).bodyExcerpts, approval)
  assert.ok(!(same.body as RunPreview).items[0].changes!.some((c) => c.input === 'bodyExcerpts'))
  const off = await cloud.call('/v1/runs/preview', {
    body: { rerun: { runId: run.id }, bodyExcerpts: null },
  })
  assert.equal((off.body as RunPreview).bodyExcerpts, null)
  assert.deepEqual(
    (off.body as RunPreview).items[0].changes!.filter((c) => c.input === 'bodyExcerpts'),
    [{ input: 'bodyExcerpts', from: '/api/basket · 300 characters', to: 'None' }],
  )
  const rerun = await cloud.call('/v1/runs', { body: { rerun: { runId: run.id } } })
  assert.equal(rerun.status, 201, JSON.stringify(rerun.body))
  assert.deepEqual((rerun.body as CloudRun).bodyExcerpts, approval)
  const failures = await cloud.call('/v1/runs', {
    body: { failures: { runId: run.id }, bodyExcerpts: { urls: ['/api'] } },
  })
  assert.equal(failures.status, 201, JSON.stringify(failures.body))
  const changed = await settle((failures.body as CloudRun).id)
  assert.deepEqual(changed.bodyExcerpts, { urls: ['/api'] })
  assert.deepEqual(
    changed.items[0].changes!.filter((c) => c.input === 'bodyExcerpts'),
    [
      {
        input: 'bodyExcerpts',
        from: '/api/basket · 300 characters',
        to: '/api · 1,000 characters',
      },
    ],
  )
})
