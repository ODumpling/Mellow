import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { start } from '../server/index.ts'
import { record } from '../server/engine.ts'
import { type Step } from '../src/model.ts'

test('Mellow workspace', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mellow-test-'))
  const { app, origin } = await start(0, dir)
  const browser = await chromium.launch()
  t.after(async () => {
    await browser.close()
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const p = await browser.newPage()
  p.setDefaultTimeout(7500)
  const errors: string[] = []
  p.on('pageerror', (e) => errors.push(e.message))
  const btn = (name: string) => p.getByRole('button', { name, exact: true })
  const api = async (path: string, body?: unknown) => {
    const r = await fetch(origin + '/api/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'x-mellow': '1', ...(body ? { 'content-type': 'application/json' } : {}) },
      body: JSON.stringify(body),
    })
    assert.equal(r.status, 200)
    return r.json() as Promise<any>
  }
  await t.test('author, update and delete', async () => {
    await p.goto(origin)
    await btn('New test').click()
    await p.getByLabel('Test name').fill('Scratch')
    await btn('Add step').click()
    await p.getByLabel('Action').last().selectOption('Check visible')
    await p.getByLabel('Target').last().fill('Linen notebook')
    await btn('Save').click()
    await p.getByText('Scratch').click()
    await p.getByLabel('Test name').fill('Edited')
    await btn('Save').click()
    await p.getByText('Edited').waitFor()
    p.once('dialog', (d) => d.accept())
    await p
      .locator('.tr')
      .filter({ hasText: 'Edited' })
      .getByTitle('Delete', { exact: true })
      .click()
    await p.getByText('Edited').waitFor({ state: 'detached' })
  })
  await t.test('inspect failed request and rerun on fixed environment', async () => {
    await p.goto(origin)
    await p
      .locator('.tr')
      .filter({ hasText: 'Add a notebook' })
      .getByText('Run', { exact: true })
      .click()
    await p.getByText('Failed', { exact: true }).waitFor({ timeout: 14000 })
    await p.getByText(/Expected “1”/).waitFor()
    // The slow basket POST started in the click step and finished while the check waited.
    const post = p.locator('.network').filter({ hasText: '500 POST' })
    await post.filter({ hasText: /Completed · Started in Step 2/ }).waitFor()
    await p.getByText(/does not establish causation/).waitFor()
    await post.getByRole('button', { name: 'Step 2 · Click Add to basket' }).click()
    await p.locator('.line.current').filter({ hasText: '2. Click' }).waitFor()
    await post.filter({ hasText: 'Started in this step · Finished after action' }).waitFor()
    await p.waitForFunction(() => document.querySelector('img')?.naturalWidth === 1100)
    await p.getByTitle('Play recording').click()
    await p.getByText(/Expected “1”/).waitFor()
    await p.getByLabel('Environment', { exact: true }).selectOption('fixed')
    await btn('Run on Demo · Fixed').click()
    await p.getByText('Passed', { exact: true }).waitFor()
    const { runs } = await api('state')
    assert.equal(runs[0].parent, runs[1].id)
    assert.equal(runs[1].status, 'Failed')
    assert.equal(runs[1].test.steps, undefined)
    await p.getByTitle('Delete report').waitFor()
    p.once('dialog', (d) => d.accept())
    await p.getByTitle('Delete report').click()
    await p.getByText('Test runs', { exact: true }).waitFor()
    assert.equal((await api('state')).runs.length, 1)
  })
  await t.test('record and replay', async () => {
    const steps: Step[] = [{ action: 'Open', target: '.', value: '' }]
    const recorder = await record(origin + '/demo/', steps, () => {}, true)
    try {
      const page = recorder.contexts()[0].pages()[0]
      await page.getByLabel('Search products').fill('Notebook')
      await page.getByText('Search', { exact: true }).click()
      await page.waitForTimeout(200)
      assert.deepEqual(
        steps.map((s) => s.action),
        ['Open', 'Fill', 'Click'],
      )
      const saved = await api('tests', { name: 'Recorded test', steps })
      const run = await api('runs', { env: 'demo', test: saved.id })
      await p.waitForFunction(async (id) => {
        const r = await fetch('/api/runs/' + id, { headers: { 'x-mellow': '1' } })
        return (await r.json()).status === 'Passed'
      }, run.id)
    } finally {
      await recorder.close()
    }
  })
  await t.test('cancel queued job and pause then stop active job', async () => {
    const { tests } = await api('state')
    const a = await api('runs', { test: tests[0].id, env: 'demo' })
    await api('runs/' + a.id + '/pause', {})
    const b = await api('runs', { test: tests[0].id, env: 'demo' })
    await api('runs/' + b.id + '/stop', {})
    assert.equal((await api('runs/' + b.id)).status, 'Cancelled')
    await p.waitForFunction(
      async (id) =>
        (await (await fetch('/api/runs/' + id, { headers: { 'x-mellow': '1' } })).json()).status ===
        'Paused',
      a.id,
    )
    await api('runs/' + a.id + '/stop', {})
    await p.waitForFunction(
      async (id) =>
        (await (await fetch('/api/runs/' + id, { headers: { 'x-mellow': '1' } })).json()).status ===
        'Cancelled',
      a.id,
    )
  })
  assert.deepEqual(errors, [])
})
