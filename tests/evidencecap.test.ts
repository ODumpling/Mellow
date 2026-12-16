import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { gunzipSync } from 'node:zlib'
import { chromium } from 'playwright'
import { buildBundle, defaultMaxBytes } from '../cloud/bundle.ts'
import { budget, execute, timeouts } from '../server/engine.ts'
import { start } from '../server/index.ts'
import { SCHEMA_VERSION, createStep } from '../src/definition.ts'
import { evidenceCap } from '../src/evidence.ts'
import type { Run } from '../src/model.ts'

// #29: near the evidence cap, optional evidence goes first (approved body excerpts, then every
// other screenshot), the failed step's screenshot and data are always kept, and an attempt's
// evidence never exceeds the 10 MB hard cap, locally or in its cloud bundle.

timeouts.step = 1500

/** A page whose every click paints full-screen noise (a ~300 KB JPEG) and fetches an approved
 * 4,000-character JSON body. */
async function noisy(t: { after(fn: () => unknown): void }) {
  const site = createServer((req, res) => {
    if (req.url?.startsWith('/api/data/'))
      return res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ step: req.url, pad: 'x'.repeat(5000) }))
    res.writeHead(200, { 'content-type': 'text/html' }).end(`<button>Next</button>
<canvas width="1100" height="680"></canvas><script>
let n = 0
const c = document.querySelector('canvas').getContext('2d')
document.querySelector('button').onclick = () => {
  const d = c.createImageData(1100, 680)
  for (let i = 0; i < d.data.length; i++) d.data[i] = (Math.random() * 256) | 0
  c.putImageData(d, 0, 0)
  fetch('/api/data/' + ++n)
}</script>`)
  })
  await new Promise<void>((done) => site.listen(0, '127.0.0.1', done))
  t.after(() => site.close())
  return 'http://127.0.0.1:' + (site.address() as { port: number }).port + '/'
}

const newRun = (url: string, steps: Run['test']['steps']): Run => ({
  id: 'cap',
  test: { schema: SCHEMA_VERSION, id: 't', name: 'Noise', steps, version: 1, updated: Date.now() },
  env: { id: 'e', name: 'Local', url },
  status: 'Queued',
  created: Date.now(),
  duration: 0,
  frames: [],
  requests: [],
})

test('near the 10 MB cap optional evidence goes first and the failure is kept', async (t) => {
  assert.equal(budget.cap, 10 * 1024 * 1024)
  assert.equal(evidenceCap, defaultMaxBytes)
  const url = await noisy(t)
  const dir = mkdtempSync(join(tmpdir(), 'mellow-cap-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const next = () =>
    createStep({
      action: 'Click',
      target: { by: 'role', role: 'button', value: 'Next' },
      value: '',
    })
  const steps = [
    createStep({ action: 'Open', target: '.', value: '' }),
    ...Array.from({ length: 44 }, next),
    createStep({ action: 'Check visible', target: { by: 'text', value: 'Missing' }, value: '' }),
  ]
  const run = newRun(url, steps)
  await execute(run, { bodyExcerpts: { urls: ['api/data/'], maxChars: 4000 } }, dir, () => {})

  assert.equal(run.status, 'Failed')
  const failed = run.frames.at(-1)!
  assert.equal(run.frames.length, steps.length)
  // The failed step's data and screenshot are kept.
  assert.match(failed.error!, /Missing/)
  assert.equal(failed.expected, 'visible')
  assert.ok(failed.image && existsSync(join(dir, failed.image)), 'failure screenshot kept')
  assert.ok(!failed.imageOmitted)

  // Hard cap: screenshots, request records and excerpts together stay under 10 MB.
  const images = new Set(run.frames.flatMap((f) => (f.image ? [f.image] : [])))
  const imageBytes = [...images].reduce((n, f) => n + statSync(join(dir, f)).size, 0)
  const total = imageBytes + Buffer.byteLength(JSON.stringify(run.requests))
  assert.ok(imageBytes > 8 * 1024 * 1024, 'the journey filled the budget: ' + imageBytes)
  assert.ok(total <= budget.cap, total + ' bytes')

  // Optional evidence went first: excerpts, then every other screenshot, then all of them.
  const d = run.dropped!
  assert.ok(d.excerpts > 0 && d.images > 0, JSON.stringify(d))
  assert.equal(d.requests, 0)
  assert.ok(run.truncated)
  const firstExcerpt = run.frames.findIndex((f) => f.excerptsOmitted)
  const firstImage = run.frames.findIndex((f) => f.imageOmitted)
  assert.ok(firstExcerpt >= 0 && firstExcerpt < firstImage, firstExcerpt + ' < ' + firstImage)
  assert.ok(
    run.frames.slice(firstImage).some((f, i) => i < 4 && f.image),
    'screenshots thin out before they stop',
  )
  assert.equal(run.frames.filter((f) => f.imageOmitted).length, d.images)
  assert.equal(
    run.frames.reduce((n, f) => n + (f.excerptsOmitted ?? 0), 0),
    d.excerpts,
  )
  assert.ok(
    run.requests.some((q) => q.excerpt),
    'excerpts were kept while there was room',
  )

  // The cloud bundle of this attempt fits the same cap and keeps the failed step.
  const bundle = buildBundle(run, dir)
  assert.ok(bundle.bytes <= defaultMaxBytes, bundle.bytes + ' bytes')
  const focus = bundle.index.evidence[String(run.frames.length - 1)]
  assert.equal(bundle.index.focus, run.frames.length - 1)
  assert.ok(focus.objects.image && !focus.omitted)
  assert.ok(!focus.requests || focus.objects.requests)
  // Screenshots go before request records.
  assert.equal(bundle.omitted.requestChunks, 0)
  assert.ok(bundle.index.frames.at(-1)!.error)
})

test('bundles drop body excerpts before screenshots and never exceed the cap', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mellow-cap-bundle-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const image = Buffer.alloc(20_000, 7)
  const name = '0'.repeat(64) + '.jpg'
  writeFileSync(join(dir, name), image)
  // Excerpts of random text barely compress, so they dominate the bundle.
  const noise = (n: number) =>
    Array.from({ length: n }, () => Math.random().toString(36).slice(2)).join('')
  const run = {
    ...newRun('http://x/', []),
    frames: Array.from({ length: 4 }, (_, i) => ({
      step: 's' + i,
      start: i * 10,
      end: i * 10 + 9,
      image: name,
      ...(i === 3 ? { error: 'Boom' } : {}),
    })),
    requests: Array.from({ length: 4 }, (_, i) => ({
      id: i,
      method: 'GET',
      url: 'http://x/api/' + i,
      start: i * 10,
      end: i * 10 + 1,
      status: 200,
      origin: i,
      excerpt: noise(400),
    })),
  } as unknown as Run
  const full = buildBundle(run, dir)
  assert.equal(full.omitted.excerpts, 0)
  const records = full.objects.filter((o) => o.kind === 'requests')
  const focusChunk = records.find((o) => o.name === 'steps/3.json.gz')!
  const others = records.reduce((n, o) => n + o.body.length, 0) - focusChunk.body.length

  // Room for the image and every record, but not every excerpt: other steps' excerpts go first.
  const cap = full.bytes - others / 2
  const thin = buildBundle(run, dir, cap)
  assert.ok(thin.bytes <= cap)
  assert.equal(thin.omitted.images, 0)
  assert.equal(thin.omitted.requestChunks, 0)
  assert.equal(thin.omitted.excerpts, 3)
  assert.deepEqual(thin.index.evidence['0'].omitted, ['excerpts'])
  assert.equal(thin.index.evidence['3'].omitted, undefined)
  const read = (b: typeof thin, scope: string) =>
    JSON.parse(
      gunzipSync(b.objects.find((o) => o.name === `steps/${scope}.json.gz`)!.body).toString(),
    ).requests as { excerpt?: string; excerptWithheld?: string }[]
  assert.equal(read(thin, '0')[0].excerpt, undefined)
  assert.equal(read(thin, '0')[0].excerptWithheld, 'size', 'the report says why it is missing')
  assert.ok(read(thin, '3')[0].excerpt, 'the failed step keeps its excerpt')

  // A cap below the failed step's evidence is still a hard cap: its excerpt goes, the image stays.
  const tight = image.length + 400
  const capped = buildBundle(run, dir, tight)
  assert.ok(capped.bytes <= tight, capped.bytes + ' > ' + tight)
  assert.ok(capped.index.evidence['3'].objects.image)
  assert.ok(capped.index.evidence['3'].omitted?.includes('excerpts'))
})

test('the report counts left-out evidence and marks each affected step', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mellow-cap-report-'))
  const { app, origin } = await start(0, dir, { headless: true })
  const browser = await chromium.launch()
  t.after(async () => {
    await browser.close()
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const steps = Array.from({ length: 4 }, (_, i) =>
    createStep({ action: 'Open', target: 'page-' + i, value: '' }),
  )
  const run: Run = {
    ...newRun('http://127.0.0.1:9/', steps),
    id: 'capped',
    status: 'Failed',
    truncated: true,
    dropped: { images: 1, excerpts: 2, requests: 3 },
    frames: [
      { step: steps[0].id, start: 0, end: 5, excerptsOmitted: 2 },
      { step: steps[1].id, start: 5, end: 9, imageOmitted: true },
      { step: steps[2].id, start: 9, end: 12, imageWithheld: true, requestsOmitted: 3 },
      { step: steps[3].id, start: 12, end: 20, error: 'Boom' },
    ],
  }
  const db = new DatabaseSync(join(dir, 'workspace.sqlite'))
  db.prepare('INSERT INTO items(kind,id,data) VALUES(?,?,?)').run('run', run.id, JSON.stringify(run))
  db.close()

  const p = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  p.setDefaultTimeout(7500)
  const errors: string[] = []
  p.on('pageerror', (e) => errors.push(e.message))
  await p.goto(origin)
  await p.getByRole('button', { name: 'Runs' }).click()
  await p.locator('.tr:not(.th)').first().click()
  const note = p.getByRole('note', { name: 'Missing evidence' })
  await note
    .getByText(
      'Left out to keep this attempt under the 10 MB evidence limit: 1 screenshot · 3 requests · 2 body excerpts.',
    )
    .waitFor()
  await note
    .getByText('1 screenshot withheld because a secret could not be masked safely.')
    .waitFor()
  const line = (n: number) => p.getByLabel('Steps', { exact: true }).locator('.line').nth(n)
  await line(0).locator('em.Missing').getByText('Excerpts left out').waitFor()
  await line(1).locator('em.Missing').getByText('Screenshot left out').waitFor()
  await line(2).locator('em.Missing').getByText('Screenshot withheld').waitFor()
  await line(2).locator('em.Missing').getByText('Requests left out').waitFor()
  assert.equal(await line(3).locator('em.Missing').count(), 0)
  const viewer = p.getByLabel('Browser view')
  await line(1).click()
  await viewer.getByText(/Screenshot left out to keep the attempt under the 10 MB/).waitFor()
  await line(2).click()
  await viewer.getByText(/Screenshot withheld: a secret on the page/).waitFor()
  assert.deepEqual(errors, [])
})

test('a configured cap above the hard cap is clamped to it', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mellow-cap-clamp-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  // Four distinct 3 MB images: 12 MB in all, over the 10 MiB hard cap.
  const names = Array.from({ length: 4 }, (_, i) => {
    const name = String(i).repeat(64) + '.jpg'
    writeFileSync(join(dir, name), Buffer.alloc(3_000_000, i + 1))
    return name
  })
  const run = {
    ...newRun('http://x/', []),
    frames: names.map((image, i) => ({
      step: 's' + i,
      start: i * 10,
      end: i * 10 + 9,
      image,
      ...(i === 3 ? { error: 'Boom' } : {}),
    })),
  } as unknown as Run
  const bundle = buildBundle(run, dir, defaultMaxBytes * 10)
  assert.ok(bundle.bytes <= defaultMaxBytes, bundle.bytes + ' > ' + defaultMaxBytes)
  assert.equal(bundle.omitted.images, 1)
})

test('a tight cap keeps the failure screenshot before the failed step’s requests', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mellow-cap-focus-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const image = Buffer.alloc(20_000, 7)
  const name = '0'.repeat(64) + '.jpg'
  writeFileSync(join(dir, name), image)
  const run = {
    ...newRun('http://x/', []),
    frames: [{ step: 's0', start: 0, end: 9, image: name, error: 'Boom' }],
    requests: Array.from({ length: 20 }, (_, i) => ({
      id: i,
      method: 'GET',
      url: 'http://x/api/' + i,
      start: 0,
      end: 1,
      status: 500,
      origin: 0,
    })),
  } as unknown as Run
  const bundle = buildBundle(run, dir, image.length + 10)
  assert.ok(bundle.index.evidence['0'].objects.image, 'the failure screenshot is kept')
  assert.deepEqual(bundle.index.evidence['0'].omitted, ['requests'])
})
