import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { compareScreenshots, decodePng, encodePng, pngDimensions } from '../server/screenshot.ts'
import { execute, record, type Recorder } from '../server/engine.ts'
import { redactTest } from '../server/redact.ts'
import { start } from '../server/index.ts'
import { SCHEMA_VERSION, createStep, parseDefinition, type Step } from '../src/definition.ts'
import type { Run } from '../src/model.ts'

function solidPng(width: number, height: number, r: number, g: number, b: number, a = 255) {
  const data = new Uint8Array(width * height * 4)
  for (let i = 0; i < data.length; i += 4) {
    data[i] = r
    data[i + 1] = g
    data[i + 2] = b
    data[i + 3] = a
  }
  return encodePng(width, height, data)
}

test('PNG encode/decode and pixel comparison handle identical, changed and resized images', () => {
  const a = solidPng(4, 4, 20, 100, 200)
  assert.deepEqual(pngDimensions(a), { width: 4, height: 4 })
  const decoded = decodePng(a)
  assert.equal(decoded.width, 4)
  assert.equal(decoded.height, 4)
  assert.equal(decoded.data[0], 20)
  assert.equal(decoded.data[1], 100)
  assert.equal(decoded.data[2], 200)
  assert.equal(decoded.data[3], 255)

  // Identical images pass with 0% diff.
  const same = compareScreenshots(a, a, 0)
  assert.equal(same.passed, true)
  assert.equal(same.diffPercent, 0)
  assert.equal(same.diffPixels, 0)

  // Tiny channel jitter within tolerance (<= 4) still passes with 0% diff.
  const jitter = solidPng(4, 4, 22, 98, 203)
  assert.equal(compareScreenshots(a, jitter, 0).diffPixels, 0)

  // Change 4 of 16 pixels (25%).
  const modified = new Uint8Array(decoded.data)
  for (let p = 0; p < 4; p++) {
    modified[p * 4] = 240
    modified[p * 4 + 1] = 20
    modified[p * 4 + 2] = 20
  }
  const b = encodePng(4, 4, modified)
  const fail = compareScreenshots(a, b, 0.5)
  assert.equal(fail.passed, false)
  assert.equal(fail.diffPixels, 4)
  assert.equal(fail.diffPercent, 25)
  const diffImg = decodePng(fail.diffPng)
  // First pixel is painted rose (#e11d48) to highlight the difference.
  assert.deepEqual([...diffImg.data.subarray(0, 4)], [225, 29, 72, 255])
  // Higher threshold passes.
  assert.equal(compareScreenshots(a, b, 25).passed, true)

  // Size mismatch counts out-of-bounds pixels as differing (8 of 16 = 50%).
  const half = solidPng(4, 2, 20, 100, 200)
  const resized = compareScreenshots(a, half, 0.5)
  assert.equal(resized.passed, false)
  assert.equal(resized.diffPercent, 50)
  assert.deepEqual(pngDimensions(resized.diffPng), { width: 4, height: 4 })
})

test('Check screenshot schema upgrades from 6, validates thresholds, and redacts baseline bytes', () => {
  const png = solidPng(2, 2, 10, 20, 30)
  const baseline = { width: 2, height: 2, size: png.length, data: png.toString('base64') }
  const upgraded = parseDefinition({
    schema: 6,
    name: 'Legacy',
    steps: [createStep({ action: 'Open', target: '.', value: '' })],
  })
  assert.equal(upgraded.schema, SCHEMA_VERSION)

  const def = parseDefinition({
    schema: SCHEMA_VERSION,
    name: 'Visual',
    steps: [
      createStep({ action: 'Check screenshot', target: 'page', value: '0.5', baseline }),
      createStep({
        action: 'Check screenshot',
        target: { by: 'testid', value: 'hero' },
        value: '0',
        baseline,
      }),
    ],
  })
  assert.equal(def.steps.length, 2)

  assert.throws(
    () =>
      parseDefinition({
        schema: SCHEMA_VERSION,
        name: 'Bad threshold',
        steps: [createStep({ action: 'Check screenshot', target: 'page', value: '150' })],
      }),
    /max diff percentage/,
  )

  const redacted = redactTest(def, [])
  assert.equal((redacted.steps[0] as Extract<Step, { action: 'Check screenshot' }>).baseline?.data, '')
  assert.equal(redacted.steps[0].value, '0.5')
})

test('record Check screenshot from context menu, pass on match, fail with diff on change', async (t) => {
  let color = '#2563eb'
  const server = createServer((_, res) => {
    res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html>
      <style>
        body { margin: 0; font: 16px sans-serif; background: #fff; }
        #card { width: 240px; height: 120px; background: ${color}; color: #fff; display: grid; place-items: center; margin: 24px; border-radius: 8px; }
      </style>
      <div id="card" data-testid="card">Visual Card</div>
    `)
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/'

  // 1. Record element + page screenshot checks using the right-click context menu.
  const recorded: Step[] = []
  const ctrl: Recorder = { base }
  const recBrowser = await record(base, recorded, () => {}, true, ctrl)
  t.after(() => recBrowser.close())
  const recPage = recBrowser.contexts()[0].pages()[0]
  recPage.setDefaultTimeout(5000)

  const menu = recPage.locator('mellow-eval-menu').getByRole('menu', { name: 'Add evaluation' })
  await recPage.getByTestId('card').click({ button: 'right' })
  await menu.waitFor()
  await menu.getByRole('menuitem', { name: /^Check screenshot/ }).click()
  await menu.waitFor({ state: 'hidden' })
  await recPage.waitForTimeout(200)

  await recPage.getByTestId('card').click({ button: 'right' })
  await menu.waitFor()
  await menu.getByRole('menuitem', { name: /^Check page screenshot/ }).click()
  await menu.waitFor({ state: 'hidden' })
  await recPage.waitForTimeout(200)

  assert.equal(recorded.length, 2)
  assert.equal(recorded[0].action, 'Check screenshot')
  assert.deepEqual(recorded[0].target, { by: 'testid', value: 'card' })
  assert.ok(recorded[0].baseline?.data && (recorded[0].baseline.width ?? 0) >= 240)
  assert.equal(recorded[1].action, 'Check screenshot')
  assert.equal(recorded[1].target, 'page')
  assert.ok(recorded[1].baseline?.data && (recorded[1].baseline.width ?? 0) > 0)

  await recBrowser.close()

  // 2. Run on identical page -> Passed, with baseline/diff/actual PNGs saved.
  const imgDir = mkdtempSync(join(tmpdir(), 'mellow-shot-'))
  t.after(() => rmSync(imgDir, { recursive: true, force: true }))
  const makeRun = (): Run => ({
    id: 'r1',
    test: {
      id: 't1',
      schema: SCHEMA_VERSION,
      name: 'Visual check',
      version: 1,
      updated: Date.now(),
      steps: [createStep({ action: 'Open', target: '.', value: '' }), ...recorded],
    },
    env: { id: 'e1', name: 'local', url: base },
    status: 'Running',
    created: Date.now(),
    duration: 0,
    frames: [],
    requests: [],
  })

  const passRun = makeRun()
  await execute(passRun, {}, imgDir, () => {})
  assert.equal(passRun.status, 'Passed')
  assert.equal(passRun.frames[1].expected, '≤ 0.5% diff')
  assert.equal(passRun.frames[1].actual, '0% diff')
  assert.ok(passRun.frames[1].image && existsSync(join(imgDir, passRun.frames[1].image)))
  assert.ok(passRun.frames[1].baselineImage && existsSync(join(imgDir, passRun.frames[1].baselineImage)))
  assert.ok(passRun.frames[1].diffImage && existsSync(join(imgDir, passRun.frames[1].diffImage)))

  // 3. Change the page visually -> Failed, and report UI shows Diff / Side by side / Baseline / Actual.
  color = '#dc2626'
  const workDir = mkdtempSync(join(tmpdir(), 'mellow-shot-ui-'))
  const { app, origin } = await start(0, workDir, { headless: true })
  const uiBrowser = await chromium.launch()
  t.after(async () => {
    await uiBrowser.close()
    await app.close()
    rmSync(workDir, { recursive: true, force: true })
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
  const env = await api('envs', { name: 'Visual env', url: base })
  const saved = await api('tests', {
    schema: SCHEMA_VERSION,
    name: 'Visual regression',
    steps: [createStep({ action: 'Open', target: '.', value: '' }), recorded[0]],
  })
  const started = await api('runs', { test: saved.id, env: env.id })
  for (let i = 0; i < 80; i++) {
    const idx = await api('runs/' + started.id + '/index')
    if (idx.status === 'Failed' || idx.status === 'Passed') break
    await new Promise((r) => setTimeout(r, 100))
  }
  const idx = await api('runs/' + started.id + '/index')
  assert.equal(idx.status, 'Failed')
  assert.match(idx.frames[1].actual, /^[1-9]\d*(?:\.\d+)?% diff$/)

  const ui = await uiBrowser.newPage()
  await ui.goto(origin)
  await ui.getByRole('button', { name: 'Runs' }).click()
  await ui.locator('.tr').filter({ hasText: 'Visual regression' }).click()
  const tabs = ui.getByRole('tablist', { name: 'Screenshot comparison view' })
  await tabs.waitFor()
  await tabs.getByRole('tab', { name: 'Side by side' }).click()
  await ui.getByAltText('Baseline for step 2').waitFor()
  await ui.getByAltText('Actual for step 2').waitFor()
  await tabs.getByRole('tab', { name: 'Diff' }).click()
  await ui.getByAltText('Diff for step 2').waitFor()
})
