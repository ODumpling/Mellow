import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { start } from '../server/index.ts'
import { createStep, type Step } from '../src/definition.ts'
import { insertRecorded } from '../src/editor.ts'

const open = createStep({ action: 'Open', target: '.', value: '' })
const add = createStep({
  action: 'Click',
  target: { by: 'role', role: 'button', value: 'Add to basket' },
  value: '',
})
const count = createStep({
  action: 'Check text',
  target: { by: 'css', value: '#count' },
  value: '1',
})
const extra = [
  createStep({ action: 'Fill', target: { by: 'label', value: 'Search products' }, value: 'Pen' }),
  createStep({ action: 'Click', target: { by: 'text', value: 'Search' }, value: '' }),
]
const ids = (steps: Step[]) => steps.map((s) => s.id)

test('recorded steps go after the step they were recorded from', () => {
  const steps = [open, add, count]
  assert.deepEqual(ids(insertRecorded(steps, extra, { after: count.id })), [
    ...ids(steps),
    ...ids(extra),
  ])
  // From a middle step: inserted in the middle, existing steps and IDs unchanged.
  const middle = insertRecorded(steps, extra, { after: open.id })
  assert.deepEqual(ids(middle), [open.id, ...ids(extra), add.id, count.id])
  assert.deepEqual(
    middle.filter((s) => !extra.includes(s)),
    steps,
  )
  // Recording from a failed replay inserts before the failing step.
  assert.deepEqual(ids(insertRecorded(steps, extra, { before: open.id })), [
    ...ids(extra),
    ...ids(steps),
  ])
  // Without a place, or when its step was deleted, recorded steps are appended.
  assert.deepEqual(ids(insertRecorded(steps, extra)), [...ids(steps), ...ids(extra)])
  assert.deepEqual(ids(insertRecorded(steps, extra, { after: 'gone' })), [
    ...ids(steps),
    ...ids(extra),
  ])
  assert.deepEqual(insertRecorded(steps, []), steps)
})

test('Record from step N', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mellow-record-from-'))
  // Headless recorder, picker and inspector; `recorder()` returns the recording window's page.
  const { app, origin, recorder, picker } = await start(0, dir, { headless: true })
  const browser = await chromium.launch()
  t.after(async () => {
    await browser.close()
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const p = await browser.newPage()
  p.setDefaultTimeout(10_000)
  const errors: string[] = []
  p.on('pageerror', (e) => errors.push(e.message))
  const call = (path: string, body?: unknown) =>
    fetch(origin + '/api/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'x-mellow': '1', ...(body ? { 'content-type': 'application/json' } : {}) },
      body: JSON.stringify(body),
    })
  const api = async (path: string, body?: unknown) => {
    const r = await call(path, body)
    assert.equal(r.status, 200, await r.clone().text())
    return r.json() as Promise<any>
  }
  const finished = async (run: string) => {
    for (let i = 0; i < 100; i++) {
      const { status } = await api('runs/' + run + '/index')
      if (!['Queued', 'Running', 'Paused'].includes(status)) return status
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
  }
  const stored = async (name: string) =>
    (await api('state')).tests.find((x: { name: string }) => x.name === name) as {
      id: string
      steps: Step[]
    }
  const openTest = async (name: string, env: string) => {
    await p.goto(origin)
    await p.getByLabel('Environment', { exact: true }).selectOption(env)
    await p.locator('.tr').filter({ hasText: name }).locator('button.name').click()
    await p.getByLabel('Test name').waitFor()
  }
  const row = (n: number) => p.getByRole('group', { exact: true, name: 'Step ' + n })
  const dialog = p.getByRole('dialog', { name: 'Record from step' })
  const basket = 'Demo · Add a notebook to the basket'

  await t.test('record from the last step appends, and the test passes', async () => {
    const before = await stored(basket)
    assert.equal(before.steps.length, 3)
    await openTest(basket, 'fixed')
    // Defaults to after the last step. The replay clicks Add to basket, so it warns first.
    await p.getByRole('button', { name: 'Record from step 3' }).click()
    await dialog.getByText('Record from step 3?').waitFor()
    await dialog.getByText('2. Click').waitFor()
    await dialog.getByText('Click acts on the page').waitFor()
    // The service refuses an unconfirmed replay that may change data.
    const refused = await call('record', {
      env: 'fixed',
      steps: before.steps,
      after: before.steps[2].id,
    })
    assert.equal(refused.status, 400)
    assert.match((await refused.json()).message, /may change data: step 2\. Confirm/)
    await dialog.getByRole('button', { name: 'Replay and record' }).click()
    await p.getByRole('button', { name: 'Finish recording (0)' }).waitFor()
    // The window shows the state after step 3; the replayed click was not recorded.
    const page = recorder()!
    assert.match(page.url(), /\/fixed\/$/)
    assert.equal(await page.locator('#count').innerText(), '1')
    await p.getByText('insert captured clicks, fields and selections after step 3.').waitFor()
    await page.getByRole('button', { name: 'Add to basket' }).click()
    await page.locator('#count').filter({ hasText: '2' }).waitFor()
    await p.getByRole('button', { name: 'Finish recording (1)' }).click()
    await p.getByRole('button', { name: 'Record from step 4' }).waitFor()
    assert.equal(recorder(), undefined)
    await p.getByText('Draft saved').waitFor()
    const after = await stored(basket)
    assert.deepEqual(ids(after.steps).slice(0, 3), ids(before.steps))
    assert.deepEqual(
      after.steps.map((s) => [s.action, s.target]),
      [
        ...before.steps.map((s) => [s.action, s.target]),
        ['Click', { by: 'role', role: 'button', value: 'Add to basket' }],
      ],
    )
    const run = await api('runs', { env: 'fixed', test: after.id, draft: true })
    assert.equal(await finished(run.id), 'Passed')
  })

  await t.test('record from a middle step inserts there and keeps step IDs', async () => {
    const before = await stored(basket)
    assert.equal(before.steps.length, 4)
    await openTest(basket, 'fixed')
    await row(2).getByTitle('Record from here').click()
    await dialog.getByText('Record from step 2?').waitFor()
    await dialog.getByRole('button', { name: 'Replay and record' }).click()
    await p.getByRole('button', { name: 'Finish recording (0)' }).waitFor()
    await p.getByText('selections after step 2.').waitFor()
    const page = recorder()!
    // Replayed through step 2 only: one item in the basket.
    assert.equal(await page.locator('#count').innerText(), '1')
    await page.getByLabel('Search products').fill('Notebook')
    await page.getByText('Search', { exact: true }).click()
    await p.getByRole('button', { name: 'Finish recording (2)' }).click()
    await p.getByRole('button', { name: 'Record from step 6' }).waitFor()
    await p.getByText('Draft saved').waitFor()
    const after = await stored(basket)
    const [o, a, c, again] = ids(before.steps)
    assert.equal(after.steps.length, 6)
    assert.deepEqual([ids(after.steps)[0], ids(after.steps)[1]], [o, a])
    assert.deepEqual(ids(after.steps).slice(4), [c, again])
    assert.deepEqual(
      after.steps.slice(2, 4).map((s) => [s.action, s.target, s.value]),
      [
        ['Fill', { by: 'role', role: 'textbox', value: 'Search products' }, 'Notebook'],
        ['Click', { by: 'role', role: 'button', value: 'Search' }, ''],
      ],
    )
    const run = await api('runs', { env: 'fixed', test: after.id, draft: true })
    assert.equal(await finished(run.id), 'Passed')
  })

  await t.test('a replay failure stops at the failing step', async () => {
    const saved = await api('tests', {
      schema: 3,
      name: 'Basket after redesign',
      steps: [open, add, count],
    })
    // The changed shop renamed the button, so replaying step 2 fails.
    await openTest('Basket after redesign', 'changed')
    await p.getByRole('button', { name: 'Record from step 3' }).click()
    await dialog.getByRole('button', { name: 'Replay and record' }).click()
    const stopped = p.getByRole('region', { name: 'Replay stopped' })
    await stopped
      .getByText(
        /Step 2 failed before recording started: No element matches button “Add to basket”/,
      )
      .waitFor()
    await stopped.getByText('Recording is paused before step 2.', { exact: false }).waitFor()
    const state = await api('state')
    assert.deepEqual(state.replayFailed && [state.replayFailed.step, state.replayFailed.index], [
      add.id,
      1,
    ])
    assert.equal(state.paused, true)
    // Nothing is captured until the tester chooses to record from there.
    const page = recorder()!
    await page.getByRole('button', { name: 'Add to bag' }).click()
    await page.locator('#count').filter({ hasText: '1' }).waitFor()
    await p.getByRole('button', { name: 'Finish recording (0)' }).waitFor()
    // Repair closes the recording window and opens the picker at the failing step.
    await stopped.getByRole('button', { name: 'Repair step 2' }).click()
    const repair = p.getByRole('region', { name: 'Repair step' })
    await repair.getByText('Click the element this step should use').waitFor()
    assert.equal(recorder(), undefined)
    assert.ok(picker())
    await repair.getByRole('button', { name: 'Cancel' }).click()
    await repair.waitFor({ state: 'detached' })
    // Or record from there: new steps go before the failing step.
    await p.getByRole('button', { name: 'Record from step 3' }).click()
    await dialog.getByRole('button', { name: 'Replay and record' }).click()
    await stopped.getByRole('button', { name: 'Record from here' }).click()
    await stopped.waitFor({ state: 'detached' })
    await p.getByText('selections after step 1.').waitFor()
    await recorder()!.getByRole('button', { name: 'Add to bag' }).click()
    await p.getByRole('button', { name: 'Finish recording (1)' }).click()
    await p.getByRole('button', { name: 'Record from step 4' }).waitFor()
    await p.getByText('Draft saved').waitFor()
    const after = (await api('state')).tests.find((x: { id: string }) => x.id === saved.id)
    assert.deepEqual(
      after.steps.map((s: Step) => s.id === add.id || s.id === open.id || s.id === count.id),
      [true, false, true, true],
    )
    assert.deepEqual(after.steps[1].target, { by: 'role', role: 'button', value: 'Add to bag' })
    assert.deepEqual(
      [after.steps[0].id, after.steps[2].id, after.steps[3].id],
      ids([open, add, count]),
    )
    // Continuing needs a failed replay.
    const idle = await call('record/continue', {})
    assert.equal(idle.status, 400)
    assert.deepEqual(errors, [])
  })
})
