import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { chromium } from 'playwright'
import { bootCloud } from '../cloud/testing.ts'
import { startWorker } from '../cloud/worker.ts'
import { dbBackend } from '../cloud/dbbackend.ts'
import { isFinal } from '../cloud/attempts.ts'
import { start } from '../server/index.ts'
import { memoryStore } from '../server/cloud.ts'
import { timeouts } from '../server/engine.ts'
import { SCHEMA_VERSION, createStep } from '../src/definition.ts'
import { filtering, noFilter, requestMatches, stepMatches } from '../src/lifecycle.ts'
import type { RequestInfo, Run } from '../src/model.ts'

test('report filters match requests and steps', () => {
  const q = (o: Partial<RequestInfo>): RequestInfo => ({
    method: 'GET',
    url: 'http://x/a',
    start: 0,
    end: 10,
    status: 200,
    origin: 0,
    ...o,
  })
  const bad = q({ method: 'POST', url: 'http://x/basket', status: 500, end: 1500 })
  const open = q({ end: undefined })
  assert.equal(filtering(noFilter), false)
  const f = (o: Partial<typeof noFilter>) => ({ ...noFilter, ...o })
  assert.ok(requestMatches(bad, f({ request: 'BASKET' })))
  assert.ok(requestMatches(bad, f({ request: '500 post' })))
  assert.ok(!requestMatches(q({}), f({ request: 'basket' })))
  assert.ok(requestMatches(bad, f({ errors: true })))
  assert.ok(!requestMatches(q({}), f({ errors: true })))
  // Unfinished requests are interrupted once the run is over, and their duration is unknown.
  assert.ok(requestMatches(open, f({ errors: true })))
  assert.ok(!requestMatches(open, f({ errors: true }), true))
  assert.ok(requestMatches(open, f({ duration: 1000 })))
  assert.ok(requestMatches(bad, f({ duration: 1000 })))
  assert.ok(!requestMatches(q({}), f({ duration: 1000 })))
  const frame = { start: 0, end: 1200, error: 'Expected 1 · Saw 0' }
  assert.ok(stepMatches('3. Check count Basket', frame, f({ step: 'count', errors: true })))
  assert.ok(!stepMatches('3. Check count Basket', { start: 0, end: 5 }, f({ errors: true })))
  assert.ok(stepMatches('3. Check count Basket', frame, f({ duration: 1000 })))
  assert.ok(!stepMatches('1. Open', { start: 0, end: 5 }, f({ duration: 1000 })))
  assert.ok(!stepMatches('4. Click', undefined, f({ duration: 100 })))
})

test('three-pane report: failure on load, filters and keyboard timeline', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mellow-report-'))
  const { app, origin } = await start(0, dir, { headless: true })
  const browser = await chromium.launch()
  t.after(async () => {
    await browser.close()
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const api = async (path: string, body?: unknown) => {
    const r = await fetch(origin + '/api/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'x-mellow': '1', ...(body ? { 'content-type': 'application/json' } : {}) },
      body: JSON.stringify(body),
    })
    assert.equal(r.status, 200)
    return r.json() as Promise<any>
  }
  // The demo basket journey fails its count check after a slow 500 POST.
  const basket = (await api('state')).tests.find(
    (x: { name: string }) => x.name === 'Demo · Add a notebook to the basket',
  )
  const { id } = await api('runs', { env: 'demo', test: basket.id })
  let run: Run = await api('runs/' + id)
  for (let i = 0; i < 150 && !['Passed', 'Failed', 'Cancelled'].includes(run.status); i++) {
    await new Promise((resolve) => setTimeout(resolve, 100))
    run = await api('runs/' + id)
  }
  assert.equal(run.status, 'Failed')
  // Add a status poll that fires once per step: it collapses in every step (#35).
  const seeded: Run = {
    ...run,
    id: 'three-pane',
    created: Date.now(),
    requests: [
      ...run.requests,
      ...run.frames.map((f, i) => ({
        method: 'GET',
        url: origin + '/status',
        start: f.start + 1,
        end: f.start + 2,
        status: 200,
        origin: i,
        type: 'fetch',
      })),
    ],
  }
  const db = new DatabaseSync(join(dir, 'workspace.sqlite'))
  db.prepare('INSERT INTO items(kind,id,data) VALUES(?,?,?)').run('run', seeded.id, JSON.stringify(seeded))
  db.close()

  const p = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  p.setDefaultTimeout(7500)
  const errors: string[] = []
  p.on('pageerror', (e) => errors.push(e.message))
  await p.goto(origin)
  await p.getByRole('button', { name: 'Runs' }).click()
  await p.locator('.tr:not(.th)').first().click()

  // First load: failed step selected, expected/actual and the request error on screen at once.
  const steps = p.getByLabel('Steps', { exact: true })
  const viewer = p.getByLabel('Browser view')
  const inspector = p.getByLabel('Request inspector')
  const current = steps.locator('.line.current')
  await current.filter({ hasText: '3. Check count' }).waitFor()
  await current.getByText('First failure').waitFor()
  await viewer.locator('.check').getByText('Expected 1 · Saw 0').waitFor()
  await inspector.locator('.network').first().filter({ hasText: '500 POST' }).waitFor()
  await inspector.locator('summary').filter({ hasText: 'Background polling' }).waitFor()
  await viewer.getByText(/^Historical review · recorded images only/).waitFor()
  const boxes = await Promise.all([steps, viewer, inspector].map((l) => l.boundingBox()))
  assert.ok(boxes[0]!.x + boxes[0]!.width <= boxes[1]!.x, 'steps and browser view side by side')
  assert.equal(Math.round(boxes[0]!.y), Math.round(boxes[1]!.y))
  assert.ok(boxes[1]!.width > boxes[0]!.width * 2, 'browser view dominates horizontal space')
  assert.ok(boxes[2]!.y >= boxes[1]!.y + boxes[1]!.height, 'network drawer sits below browser view')
  for (const b of boxes) assert.ok(b!.y < 900, 'every pane starts above the fold')
  const failure = await inspector.locator('.network').first().boundingBox()
  assert.ok(failure!.y + failure!.height < 900, 'request error visible without scrolling')

  // Keyboard: the report takes focus when it opens; keys mirror every timeline button.
  const at = (n: number) => current.filter({ hasText: new RegExp('^' + n + '\\. ') }).waitFor()
  await p.keyboard.press('ArrowLeft')
  await at(2)
  await p.keyboard.press('ArrowRight')
  await at(3)
  await p.keyboard.press('s')
  await at(1)
  const speed = p.getByLabel('Playback speed')
  await p.keyboard.press('+')
  await p.keyboard.press('+')
  assert.equal(await speed.inputValue(), '4')
  await p.keyboard.press('-')
  assert.equal(await speed.inputValue(), '2')
  await p.keyboard.press('k')
  await p.getByTitle('Pause playback').waitFor()
  await at(2)
  await p.keyboard.press('Space')
  await p.getByTitle('Play recording').waitFor()
  await at(2)
  await p.keyboard.press('k')
  await at(3)
  await p.getByTitle('Play recording').waitFor()
  // Timeline buttons are native buttons that also work with Enter.
  await p.getByTitle('Previous step').focus()
  await p.keyboard.press('Enter')
  await at(2)
  for (const name of ['Previous step', 'Play recording', 'Stop playback', 'Next step'])
    assert.ok(await p.getByRole('button', { name }).getAttribute('aria-keyshortcuts'), name)

  // Filters: request text, step text, errors only and minimum duration.
  await p.keyboard.press('ArrowRight')
  await at(3)
  const rows = inspector.locator('.network')
  const total = await rows.count()
  await p.getByLabel('Filter requests').fill('basket')
  await inspector.getByText(/\d+ of \d+/).waitFor()
  const texts = await rows.allTextContents()
  assert.ok(texts.length > 0 && texts.length <= total, texts.join('\n'))
  assert.ok(
    texts.every((x) => x.includes('/basket')),
    texts.join('\n'),
  )
  await p.getByLabel('Filter requests').fill('no such request')
  await inspector.getByText('No requests in this step match the filters').waitFor()
  await p.getByRole('button', { name: 'Clear filters' }).click()
  assert.equal(await rows.count(), total)

  await p.getByLabel('Filter steps').fill('click')
  assert.deepEqual(
    await steps
      .locator('.line')
      .allTextContents()
      .then((l) => l.length),
    1,
  )
  await steps.locator('.line').filter({ hasText: '2. Click' }).waitFor()
  await p.getByRole('button', { name: 'Clear filters' }).click()

  await p.getByLabel('Errors only').check()
  await steps.getByText('1 of 3').waitFor()
  await steps.locator('.line').filter({ hasText: '3. Check count' }).waitFor()
  const failedRows = await rows.allTextContents()
  assert.ok(failedRows.length > 0, 'the failed request stays')
  assert.ok(
    failedRows.every((x) => /^(5\d\d|4\d\d|0|…) /.test(x)),
    failedRows.join('\n'),
  )
  await p.getByLabel('Errors only').uncheck()

  await p.getByLabel('Minimum duration').selectOption('1000')
  const slow = await rows.allTextContents()
  assert.ok(slow.length > 0 && slow.length < total, slow.join('\n'))
  assert.ok(
    slow.every((x) => /(\d+\.\ds|Interrupted|Pending)/.test(x)),
    slow.join('\n'),
  )
  assert.ok((await steps.locator('.line').count()) < 3)
  await p.getByRole('button', { name: 'Clear filters' }).click()
  await steps.getByText('1 of 3').waitFor({ state: 'detached' })
  assert.deepEqual(errors, [])
})

test('cloud attempt report uses the same panes, filters and keys', async (t) => {
  timeouts.step = 800
  const cloud = await bootCloud()
  // A page that polls a status URL throughout the attempt and fails a text check.
  const site = createServer((req, res) => {
    if (req.url === '/status') return res.writeHead(200).end('{}')
    if (req.url === '/broken') return res.writeHead(500).end('{}')
    res
      .writeHead(200, { 'content-type': 'text/html' })
      .end(
        '<h1>Hello</h1><script>fetch("/broken");setInterval(() => fetch("/status"), 100)</script>',
      )
  })
  await new Promise<void>((done) => site.listen(0, '127.0.0.1', done))
  const baseUrl = 'http://127.0.0.1:' + (site.address() as AddressInfo).port + '/'
  const root = mkdtempSync(join(tmpdir(), 'mellow-report-worker-'))
  const dir = mkdtempSync(join(tmpdir(), 'mellow-report-local-'))
  const worker = startWorker({ backend: dbBackend(cloud), root, pollMs: 30 })
  const credentials = memoryStore()
  await credentials.save({ url: cloud.url.replace(/\/$/, ''), token: cloud.token })
  const local = await start(0, dir, { credentials })
  const browser = await chromium.launch()
  t.after(async () => {
    await browser.close()
    await local.app.close()
    await worker.stop()
    await cloud.close()
    site.close()
    rmSync(root, { recursive: true, force: true })
    rmSync(dir, { recursive: true, force: true })
  })
  const steps = [
    createStep({ action: 'Open', target: '.', value: '' }),
    createStep({ action: 'Check visible', target: { by: 'text', value: 'Hello' }, value: '' }),
    createStep({ action: 'Check text', target: { by: 'css', value: 'h1' }, value: 'Goodbye' }),
  ]
  const version = { schema: SCHEMA_VERSION, name: 'Greeting', steps, test: 'greeting', number: 1 }
  const put = await cloud.call('/v1/tests/greeting/versions/1', {
    method: 'PUT',
    body: { ...version, summary: 'First', created: Date.now(), revision: 1 },
  })
  assert.ok([200, 201].includes(put.status), JSON.stringify(put.body))
  const started = await cloud.call('/v1/runs', {
    body: { testId: 'greeting', target: { baseUrl } },
  })
  assert.equal(started.status, 201, JSON.stringify(started.body))
  for (let i = 0; i < 300; i++) {
    const r = (await cloud.call('/v1/runs/' + started.body.id)).body
    if (isFinal(r.status)) break
    await new Promise((done) => setTimeout(done, 50))
  }

  const p = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  p.setDefaultTimeout(7500)
  const errors: string[] = []
  p.on('pageerror', (e) => errors.push(e.message))
  await p.goto(local.origin)
  await p.getByRole('button', { name: 'Cloud', exact: true }).click()
  await p.locator('.recent').first().click()
  await p.getByRole('button', { name: 'Report', exact: true }).click()
  const report = p.getByLabel('Attempt report')
  const current = report.locator('.line.current')
  await current.filter({ hasText: '3. Check text' }).waitFor()
  await report
    .locator('.viewer .check')
    .getByText(/Expected .*Goodbye.* · Saw .*Hello/)
    .waitFor()
  await report.getByText(/^Historical review · .* Cloud attempt, uploaded/).waitFor()
  // The status poll collapses under background polling.
  const inspector = report.getByLabel('Request inspector')
  await inspector.locator('summary').filter({ hasText: 'Background polling' }).waitFor()
  await p.keyboard.press('ArrowLeft')
  await current.filter({ hasText: '2. Check visible' }).waitFor()
  await p.keyboard.press('s')
  await current.filter({ hasText: '1. Open' }).waitFor()
  await inspector.locator('.network').filter({ hasText: '500 GET' }).waitFor()
  await p.getByLabel('Errors only').check()
  await report.getByLabel('Steps', { exact: true }).getByText('1 of 3').waitFor()
  await report.locator('.line').filter({ hasText: '3. Check text' }).waitFor()
  assert.deepEqual(errors, [])
})
