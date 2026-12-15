import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { bootCloud } from '../cloud/testing.ts'
import { startWorker, type Worker } from '../cloud/worker.ts'
import { buildBundle } from '../cloud/evidence.ts'
import { expireEvidence } from '../cloud/retention.ts'
import { dbBackend } from '../cloud/dbbackend.ts'
import { presignS3 } from '../cloud/storage.ts'
import { isFinal } from '../cloud/attempts.ts'
import { start as startLocal } from '../server/index.ts'
import { memoryStore } from '../server/cloud.ts'
import { timeouts } from '../server/engine.ts'
import { SCHEMA_VERSION, createStep, type StepDraft } from '../src/definition.ts'
import type { Run } from '../src/model.ts'

timeouts.step = 800

const open = (target: string) => createStep({ action: 'Open', target, value: '' })
const definitions: Record<string, StepDraft[]> = {
  hello: [
    open('.'),
    { action: 'Check visible', target: { by: 'text', value: 'Hello' }, value: '' },
  ],
  missing: [
    open('.'),
    { action: 'Check visible', target: { by: 'text', value: 'Hello' }, value: '' },
    { action: 'Check visible', target: { by: 'text', value: 'Missing' }, value: '' },
  ],
}

async function setup(t: { after(fn: () => unknown): void }) {
  const cloud = await bootCloud()
  const site = createServer((req, res) => {
    if (req.url === '/api')
      return res.writeHead(200, { 'content-type': 'application/json' }).end('{}')
    res
      .writeHead(200, { 'content-type': 'text/html' })
      .end('<h1>Hello</h1><script>fetch("/api")</script>')
  })
  await new Promise<void>((done) => site.listen(0, '127.0.0.1', done))
  const baseUrl = 'http://127.0.0.1:' + (site.address() as { port: number }).port + '/'
  const root = mkdtempSync(join(tmpdir(), 'mellow-evidence-test-'))
  const workers: Worker[] = []
  t.after(async () => {
    await Promise.all(workers.map((w) => w.stop()))
    await cloud.close()
    site.close()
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
  async function run(testId: string, extra: object = {}, token = cloud.token) {
    const res = await cloud.call('/v1/runs', {
      token,
      body: { testId, target: { baseUrl }, ...extra },
    })
    assert.equal(res.status, 201, JSON.stringify(res.body))
    for (let i = 0; i < 300; i++) {
      const r = (await cloud.call('/v1/runs/' + res.body.id, { token })).body
      if (isFinal(r.status)) return r as { id: string; status: string; attempts: { id: string }[] }
      await new Promise((done) => setTimeout(done, 50))
    }
    throw Error('Run did not finish')
  }
  workers.push(startWorker({ backend: dbBackend(cloud), root, pollMs: 30 }))
  const evidence = (r: { id: string; attempts: { id: string }[] }, token = cloud.token) =>
    cloud.call(`/v1/runs/${r.id}/attempts/${r.attempts[0].id}/evidence`, { token })
  return { cloud, upload, run, evidence }
}

const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)],
  )

test('failed and diagnostic attempts upload a bundle; passing attempts keep the summary', async (t) => {
  const { cloud, upload, run, evidence } = await setup(t)
  await upload('hello')
  await upload('missing')
  const root = (cloud.store as unknown as { root: string }).root

  const passed = await run('hello')
  assert.equal(passed.status, 'passed')
  const summary = await evidence(passed)
  assert.equal(summary.status, 200)
  assert.equal(summary.body.detailed, false)
  assert.equal(summary.body.summary.steps.length, 2)
  assert.ok(summary.body.summary.steps.every((s: { duration: number }) => s.duration >= 0))
  assert.deepEqual(files(root), [])
  const [{ n }] = await cloud.db.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM evidence_bundles',
  )
  assert.equal(n, 0)

  const failed = await run('missing')
  assert.equal(failed.status, 'failed')
  const m = (await evidence(failed)).body
  assert.equal(m.detailed, true)
  assert.equal(m.reason, 'failed')
  assert.equal(m.index.format, 1)
  assert.equal(m.index.focus, 2)
  assert.equal(m.index.failed, 2)
  assert.match(m.index.frames[2].error, /Missing/)
  const focus = m.index.evidence['2']
  assert.ok(focus.objects.image, JSON.stringify(m.index.evidence))
  // Step 0 opened the page; it always has requests (the document, maybe its /api call).
  const first = m.index.evidence['0']
  assert.ok(first.requests >= 1 && first.objects.requests)
  assert.equal(m.totals.objects, m.objects.length)
  assert.deepEqual(m.omitted, { images: 0, requestChunks: 0, requests: 0, excerpts: 0 })
  // Keys are namespaced by project, run and attempt.
  const prefix = `projects/${cloud.projectId}/runs/${failed.id}/attempts/${failed.attempts[0].id}/`
  assert.ok(files(root).every((f) => f.startsWith(join(root, prefix))))
  assert.equal(files(root).length, m.objects.length)

  // The manifest lives in Postgres.
  const rows = await cloud.db.query<{ name: string; kind: string; size: number; sha256: string }>(
    'SELECT name, kind, size, sha256 FROM evidence_objects WHERE attempt_id = $1',
    [failed.attempts[0].id],
  )
  assert.equal(rows.length, m.objects.length)

  // Signed links download without a token; request chunks are gzipped JSON.
  const chunk = m.objects.find((o: { name: string }) => o.name === first.objects.requests)
  const res = await fetch(chunk.url)
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('content-encoding'), 'gzip')
  assert.equal((await res.json()).requests.length, first.requests)
  const image = m.objects.find((o: { name: string }) => o.name === focus.objects.image)
  const img = await fetch(image.url)
  assert.equal(img.headers.get('content-type'), 'image/jpeg')
  const bytes = Buffer.from(await img.arrayBuffer())
  assert.equal(createHash('sha256').update(bytes).digest('hex'), image.sha256)
  assert.equal(image.size, bytes.length)
  // By name, through the authenticated redirect.
  const byName = await fetch(
    `${cloud.url}/v1/runs/${failed.id}/attempts/${failed.attempts[0].id}/evidence/${image.name}`,
    {
      headers: { authorization: 'Bearer ' + cloud.token },
      redirect: 'manual',
    },
  )
  assert.equal(byName.status, 302)
  assert.match(byName.headers.get('location')!, /\/evidence\/projects\//)

  const diagnostic = await run('hello', { diagnostic: true })
  assert.equal(diagnostic.status, 'passed')
  const d = (await evidence(diagnostic)).body
  assert.equal(d.detailed, true)
  assert.equal(d.reason, 'diagnostic')
  assert.equal(d.index.focus, 1)
  assert.ok(d.objects.length > 0)

  await t.test('signed links expire and reject tampering', async () => {
    const key = prefix + focus.objects.image
    const url = new URL(image.url)
    const status = async (u: string) => (await fetch(u)).status
    assert.equal(await status(url.href), 200)
    assert.equal(await status(await cloud.store.signedUrl(key, -1, cloud.url)), 403)
    const sig = url.searchParams.get('signature')!
    const flipped = new URL(url)
    flipped.searchParams.set('signature', (sig[0] === 'A' ? 'B' : 'A') + sig.slice(1))
    assert.equal(await status(flipped.href), 403)
    const later = new URL(url)
    later.searchParams.set('expires', String(Number(url.searchParams.get('expires')) + 3600))
    assert.equal(await status(later.href), 403)
    const otherKey = url.href.replace(failed.attempts[0].id, diagnostic.attempts[0].id)
    assert.equal(await status(otherKey), 403)
    assert.equal(await status(cloud.url + '/evidence/' + key), 403)
    assert.equal(
      await status(cloud.url + '/evidence/..%2f..%2fetc%2fpasswd?expires=9999999999&signature=x'),
      403,
    )
  })

  await t.test('another project cannot read the manifest or objects', async () => {
    const other = await cloud.project('Other team')
    assert.equal((await evidence(failed, other.token)).status, 404)
    const path = `/v1/runs/${failed.id}/attempts/${failed.attempts[0].id}/evidence/${image.name}`
    assert.equal((await cloud.call(path, { token: other.token })).status, 404)
    // The attempt must also belong to the run.
    const mixed = await cloud.call(
      `/v1/runs/${passed.id}/attempts/${failed.attempts[0].id}/evidence`,
    )
    assert.equal(mixed.status, 404)
    assert.equal((await cloud.call(`/v1/runs/x/attempts/y/evidence`)).status, 404)
  })

  await t.test('the desktop service proxies evidence through signed links', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mellow-evidence-local-'))
    const credentials = memoryStore()
    await credentials.save({ url: cloud.url.replace(/\/$/, ''), token: cloud.token })
    const local = await startLocal(0, dir, { credentials })
    try {
      const get = (p: string) => fetch(local.origin + p, { headers: { 'x-mellow': '1' } })
      const base = `/api/cloud/runs/${failed.id}/attempts/${failed.attempts[0].id}/evidence`
      const manifest = await (await get(base)).json()
      assert.equal(manifest.index.focus, 2)
      const o = manifest.objects.find((x: { name: string }) => x.name === first.objects.requests)
      assert.equal(o.url, base + '/' + o.name)
      const chunk = await get(o.url)
      assert.equal(chunk.status, 200)
      assert.ok(Array.isArray((await chunk.json()).requests))
      const pic = await get(base + '/' + focus.objects.image)
      assert.equal(pic.headers.get('content-type'), 'image/jpeg')
      assert.equal((await get(base + '/images/nope.jpg')).status, 404)
      await credentials.save({
        url: cloud.url.replace(/\/$/, ''),
        token: (await cloud.project('X')).token,
      })
      assert.equal((await get(base)).status, 404)
    } finally {
      await local.app.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  await t.test('retention deletes detailed objects and keeps the summary', async () => {
    assert.equal(await expireEvidence(cloud.db, cloud.store, 14), 0)
    await cloud.db.query(
      "UPDATE evidence_bundles SET created_at = now() - interval '15 days' WHERE attempt_id = $1",
      [failed.attempts[0].id],
    )
    assert.equal(await expireEvidence(cloud.db, cloud.store, 14), 1)
    const after = (await evidence(failed)).body
    assert.equal(after.detailed, false)
    assert.ok(after.expired)
    assert.deepEqual(after.objects, [])
    assert.equal(after.index.failed, 2)
    assert.equal(after.summary.steps[2].status, 'failed')
    assert.equal((await fetch(image.url)).status, 404)
    assert.ok(files(root).every((f) => !f.includes(failed.attempts[0].id)))
    assert.ok(files(root).some((f) => f.includes(diagnostic.attempts[0].id)))
  })
})

/** A report with frames and requests, and a temp dir holding its images. */
function fixture(images: Buffer[], frameImages: number[], failedAt?: number) {
  const dir = mkdtempSync(join(tmpdir(), 'mellow-bundle-'))
  const names = images.map((b) => {
    const name = createHash('sha256').update(b).digest('hex') + '.jpg'
    writeFileSync(join(dir, name), b)
    return name
  })
  const run = {
    id: 'r',
    status: failedAt === undefined ? 'Passed' : 'Failed',
    created: 0,
    duration: 0,
    env: { id: 'e', name: 'e', url: 'http://x/' },
    test: { id: 't', name: 't', steps: [] },
    frames: frameImages.map((img, i) => ({
      step: 's' + i,
      start: i * 10,
      end: i * 10 + 9,
      image: names[img],
      ...(i === failedAt ? { error: 'Boom' } : {}),
    })),
    requests: frameImages.flatMap((_, i) =>
      Array.from({ length: 5 }, (_, j) => ({
        method: 'GET',
        url: 'http://x/' + i + '/' + j + '?' + 'q'.repeat(200),
        start: i * 10 + j,
        end: i * 10 + j + 1,
        status: 200,
        origin: i,
      })),
    ),
  } as unknown as Run
  return { run, dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

test('identical images are stored once and listed for every step', (t) => {
  const a = Buffer.from('image-a'.repeat(100))
  const b = Buffer.from('image-b'.repeat(100))
  const { run, dir, cleanup } = fixture([a, b], [0, 0, 1, 0])
  t.after(cleanup)
  const bundle = buildBundle(run, dir)
  const images = bundle.objects.filter((o) => o.kind === 'image')
  assert.equal(images.length, 2)
  assert.deepEqual(images.find((o) => o.body.equals(a))!.steps, ['s0', 's1', 's3'])
  const name = bundle.index.evidence['0'].objects.image
  assert.equal(bundle.index.evidence['1'].objects.image, name)
  assert.equal(bundle.index.evidence['3'].objects.image, name)
  // One request chunk per step that has requests, gzipped.
  const chunk = bundle.objects.find((o) => o.name === 'steps/2.json.gz')!
  assert.equal(JSON.parse(gunzipSync(chunk.body).toString()).requests.length, 5)
  assert.equal(bundle.index.focus, 3)
})

test('the size cap keeps the failed step and marks what it left out', (t) => {
  const images = Array.from({ length: 6 }, (_, i) => Buffer.alloc(4000, i))
  const { run, dir, cleanup } = fixture(images, [0, 1, 2, 3, 4, 5], 4)
  t.after(cleanup)
  const full = buildBundle(run, dir)
  assert.deepEqual(full.omitted, { images: 0, requestChunks: 0, requests: 0, excerpts: 0 })
  const chunks = full.objects
    .filter((o) => o.kind === 'requests')
    .reduce((s, o) => s + o.body.length, 0)
  // Room for every request chunk and two images: the failed step's and its nearest neighbour.
  const capped = buildBundle(run, dir, chunks + 2 * 4000 + 100)
  assert.ok(capped.bytes <= chunks + 2 * 4000 + 100)
  assert.equal(capped.omitted.images, 4)
  assert.equal(capped.omitted.requestChunks, 0)
  assert.ok(capped.index.evidence['4'].objects.image)
  assert.ok(capped.index.evidence['3'].objects.image || capped.index.evidence['5'].objects.image)
  assert.deepEqual(capped.index.evidence['0'].omitted, ['image'])
  assert.ok(capped.index.evidence['0'].objects.requests)
  // Tighter still: request chunks far from the failure go too; the failed step's stay, and the
  // cap is never exceeded.
  const failure = full.objects
    .filter((o) => o.name === 'steps/4.json.gz' || o.body.equals(images[4]))
    .reduce((s, o) => s + o.body.length, 0)
  const tight = buildBundle(run, dir, failure + 100)
  assert.ok(tight.bytes <= failure + 100)
  assert.equal(tight.omitted.images, 5)
  assert.equal(tight.omitted.requestChunks, 5)
  assert.equal(tight.omitted.requests, 25)
  assert.ok(tight.index.evidence['4'].objects.image && tight.index.evidence['4'].objects.requests)
  assert.deepEqual(tight.index.evidence['0'].omitted, ['requests', 'image'])
})

test('S3 links use AWS Signature Version 4 (AWS documentation example)', () => {
  // https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-query-string-auth.html
  const url = presignS3(
    'GET',
    new URL('https://examplebucket.s3.amazonaws.com/test.txt'),
    {
      region: 'us-east-1',
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    },
    86400,
    new Date('2013-05-24T00:00:00Z'),
  )
  assert.equal(
    new URL(url).searchParams.get('X-Amz-Signature'),
    'aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404',
  )
})
