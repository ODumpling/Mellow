import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { chromium } from 'playwright'
import { start } from '../server/index.ts'
import { record, type Recorder } from '../server/engine.ts'
import { SCHEMA_VERSION, createStep, type Step, type StepDraft } from '../src/definition.ts'

test('Mellow workspace', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mellow-test-'))
  // Headless repair picker; `picker()` returns its page so the test can pick elements.
  const { app, origin, picker } = await start(0, dir, { headless: true })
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
  // The selected step's check outcome in the report viewer.
  const shown = (text: RegExp) => p.locator('.viewer .check').getByText(text).waitFor()
  const api = async (path: string, body?: unknown) => {
    const r = await fetch(origin + '/api/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'x-mellow': '1', ...(body ? { 'content-type': 'application/json' } : {}) },
      body: JSON.stringify(body),
    })
    assert.equal(r.status, 200)
    return r.json() as Promise<any>
  }
  // Report evidence calls for one run, in request order: '/index', '/steps/2', '' (full run)...
  const evidence = (run: string) => {
    const seen: string[] = []
    const prefix = '/api/runs/' + run
    p.on('request', (r) => {
      const path = new URL(r.url()).pathname
      if (path.startsWith(prefix)) seen.push(path.slice(prefix.length))
    })
    return seen
  }
  const finished = async (run: string) => {
    for (let i = 0; i < 100; i++) {
      const { status } = await api('runs/' + run + '/index')
      if (!['Queued', 'Running', 'Paused'].includes(status)) return status
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
  }
  // Poll a run's index until `done` holds. Fails instead of hanging when it never does.
  const until = async (run: string, done: (r: any) => boolean, what = 'expected state') => {
    let r: any
    for (let i = 0; i < 120; i++) {
      r = await api('runs/' + run + '/index')
      if (done(r)) return r
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    assert.fail('Run ' + run + ' never reached ' + what + ': ' + r?.status)
  }
  const post = (path: string, body: unknown) =>
    fetch(origin + '/api/' + path, {
      method: 'POST',
      headers: { 'x-mellow': '1', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  await t.test('author, update and delete', async () => {
    await p.goto(origin)
    await btn('New Test').click()
    await p.getByLabel('Test name').fill('Scratch')
    await btn('Add step').click()
    await p.getByLabel('Action').last().selectOption('Check visible')
    await p.getByLabel('Target').last().fill('Linen notebook')
    // Edits autosave as a draft. Leaving the editor saves pending edits.
    await p.getByText('Draft saved').waitFor()
    await btn('Tests').click()
    await p.getByText('Scratch').click()
    await p.getByText('Unpublished draft').waitFor()
    const stored = async (name: string) =>
      (await api('state')).tests.find((t: { name: string }) => t.name === name)
    const before = (await stored('Scratch')).steps.map((s: Step) => s.id)
    assert.equal(new Set(before).size, 2)
    // Step IDs survive renames, reorders and action changes.
    await p.getByLabel('Test name').fill('Edited')
    // Keyboard reorder: focus the first step's handle and press Down.
    await p.getByLabel('Reorder step 1').press('ArrowDown')
    await p.getByText('Step 1 moved to position 2').waitFor()
    await p.getByLabel('Action').first().selectOption('Check text')
    await p.getByLabel('Value').fill('Linen')
    // Validation runs in the editor: invalid drafts are reported, not saved.
    await p.getByLabel('Target').first().fill('')
    await p.getByText('Not saved · Step 1: Enter a target for every step').waitFor()
    await p.getByLabel('Target').first().fill('main')
    await p.getByText('Draft saved').waitFor()
    await btn('Tests').click()
    await p.getByText('Edited').waitFor()
    const after = await stored('Edited')
    assert.equal(after.schema, SCHEMA_VERSION)
    assert.deepEqual(
      after.steps.map((s: Step) => [s.id, s.action]),
      [
        [before[1], 'Check text'],
        [before[0], 'Open'],
      ],
    )
    // Archive first, then delete permanently with the test name as confirmation.
    await p.locator('.tr').filter({ hasText: 'Edited' }).getByTitle('Archive').click()
    await p.getByText('Edited').waitFor({ state: 'detached' })
    await p.getByRole('button', { name: /^Archived/ }).click()
    await p.locator('.tr').filter({ hasText: 'Edited' }).getByTitle('Delete permanently').click()
    await p.getByLabel('Confirm test name').fill('Edited')
    await p.getByRole('dialog').getByRole('button', { name: 'Delete permanently' }).click()
    await p.getByText('No archived tests found').waitFor()
    await p.getByRole('button', { name: /^Archived/ }).click()
  })
  await t.test('inspect failed request and rerun on fixed environment', async () => {
    await p.goto(origin)
    await p
      .locator('.tr')
      .filter({ hasText: 'Add a notebook' })
      .getByText('Run', { exact: true })
      .click()
    await p.getByText('Failed', { exact: true }).waitFor({ timeout: 14000 })
    await shown(/Expected 1 · Saw 0/)
    // The slow basket POST started in the click step and finished while the check waited.
    const post = p.locator('.network').filter({ hasText: '500 POST' })
    await post.filter({ hasText: /Completed · Started in Step 2/ }).waitFor()
    await p.getByText(/does not establish causation/).waitFor()
    await post.getByRole('button', { name: 'Step 2 · Click Add to basket' }).click()
    await p.locator('.line.current').filter({ hasText: '2. Click' }).waitFor()
    await post.filter({ hasText: 'Started in this step · Finished after action' }).waitFor()
    // Reopen the finished report cold: index, failed step 3, then only its neighbour step 2.
    await p.goto(origin)
    await p.getByRole('button', { name: 'Runs' }).click()
    const basket = (await api('state')).runs[0].id
    const calls = evidence(basket)
    const neighbour = p.waitForResponse((r) => r.url().endsWith(basket + '/steps/1'))
    await p.locator('.tr').filter({ hasText: 'Add a notebook' }).click()
    await shown(/Expected 1 · Saw 0/)
    await neighbour
    await p.waitForTimeout(300)
    assert.deepEqual(calls, ['/index', '/steps/2', '/steps/1'])
    await p.getByTitle('Previous step').click()
    await p.getByText('500 POST').waitFor()
    await p.waitForFunction(() => document.querySelector('img')?.naturalWidth === 1100)
    await p.getByTitle('Play recording').click()
    await shown(/Expected 1 · Saw 0/)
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
  await t.test('report loads failed step first and prefetches neighbours', async () => {
    // Unversioned (legacy) payload: the service upgrades it and assigns step IDs.
    const steps = [
      { action: 'Open', target: '.', value: '' },
      ...Array.from({ length: 6 }, () => ({
        action: 'Check text' as const,
        target: '#count',
        value: '0',
      })),
      { action: 'Check text', target: '#count', value: '5' },
    ]
    const saved = await api('tests', { name: 'Long journey', steps })
    const run = (await api('runs', { env: 'demo', test: saved.id })).id
    assert.equal(await finished(run), 'Failed')
    const index = await api('runs/' + run + '/index')
    assert.equal(index.failed, 7)
    assert.equal(index.frames.length, 8)
    assert.equal(index.requests, undefined)
    assert.equal(typeof index.frames[0].requests, 'number')
    await p.goto(origin)
    await p.getByRole('button', { name: 'Runs' }).click()
    const calls = evidence(run)
    const images: string[] = []
    p.on('request', (r) => {
      if (r.url().includes('/images/')) images.push(new URL(r.url()).pathname.slice(8))
    })
    // Hold the failed step's evidence: the report must not render until it arrives.
    let release = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    await p.route('**/steps/7', async (route) => {
      await held
      await route.continue()
    })
    const failedStep = p.waitForRequest((r) => r.url().endsWith('/steps/7'))
    const neighbour = p.waitForResponse((r) => r.url().endsWith(run + '/steps/6'))
    await p.locator('.tr').filter({ hasText: 'Long journey' }).click()
    await failedStep
    await p.waitForTimeout(200)
    assert.equal(await p.locator('.reportTitle').count(), 0)
    release()
    await shown(/Expected “5” · Saw “0”/)
    await p.unroute('**/steps/7')
    await neighbour
    await p.waitForTimeout(300)
    assert.deepEqual(calls, ['/index', '/steps/7', '/steps/6'])
    const wanted = new Set([index.frames[6].image, index.frames[7].image])
    assert.ok(images.length && images.every((i) => wanted.has(i)), images.join())
    // Other steps load on demand with their neighbours; revisits use the cache.
    await p.locator('.line').nth(2).click()
    await p.waitForResponse((r) => r.url().endsWith(run + '/steps/3'))
    await p.waitForTimeout(300)
    await p.locator('.line').nth(7).click()
    await p.locator('.line').nth(2).click()
    await p.waitForTimeout(300)
    assert.deepEqual(calls, ['/index', '/steps/7', '/steps/6', '/steps/2', '/steps/1', '/steps/3'])
    // A step whose evidence fails to load says so and can be retried.
    await p.route('**/steps/5', (route) => route.abort())
    await p.locator('.line').nth(5).click()
    await p.getByText('Could not load requests for this step.').waitFor()
    await p.unroute('**/steps/5')
    await p.getByRole('button', { name: 'Retry' }).click()
    await p.getByText('Could not load requests for this step.').waitFor({ state: 'detached' })
    await p.getByText('No requests during this step').waitFor()
  })
  await t.test('setup and teardown requests load when expanded', async () => {
    const { runs } = await api('state')
    const base = await api('runs/' + runs.find((r: any) => r.status === 'Failed').id)
    const at = (origin: number, url: string) => ({
      method: 'GET',
      url,
      start: 0,
      end: 1,
      status: 200,
      origin,
    })
    const seeded = {
      ...base,
      id: 'seeded-run',
      created: Date.now(),
      requests: [
        ...base.requests,
        at(-1, origin + '/warmup'),
        at(base.frames.length, origin + '/goodbye'),
      ],
    }
    const db = new DatabaseSync(join(dir, 'workspace.sqlite'))
    db.prepare('INSERT INTO items(kind,id,data) VALUES(?,?,?)').run('run', seeded.id, JSON.stringify(seeded))
    db.close()
    const index = await api('runs/seeded-run/index')
    assert.equal(index.setup, 1)
    assert.equal(index.teardown, 1)
    await p.goto(origin)
    await p.getByRole('button', { name: 'Runs' }).click()
    const calls = evidence('seeded-run')
    await p.locator('.tr:not(.th)').first().click()
    await p.locator('.reportTitle').waitFor()
    await p.waitForTimeout(300)
    assert.ok(!calls.some((c) => /setup|teardown/.test(c)), calls.join())
    await p.locator('summary').filter({ hasText: 'Setup' }).click()
    await p.getByText(origin + '/warmup').waitFor()
    await p.locator('summary').filter({ hasText: 'Teardown' }).click()
    await p.getByText(origin + '/goodbye').waitFor()
    assert.deepEqual(
      calls.filter((c) => /setup|teardown/.test(c)),
      ['/steps/setup', '/steps/teardown'],
    )
    const removed = await fetch(origin + '/api/run/seeded-run', {
      method: 'DELETE',
      headers: { 'x-mellow': '1' },
    })
    assert.equal(removed.status, 200)
  })
  await t.test('record and replay', async () => {
    const steps: Step[] = [createStep({ action: 'Open', target: '.', value: '' })]
    const recorder = await record(origin + '/demo/', steps, () => {}, true)
    try {
      const page = recorder.contexts()[0].pages()[0]
      await page.getByLabel('Search products').fill('Notebook')
      await page.getByText('Search', { exact: true }).click()
      await page.waitForTimeout(200)
      // Recorded targets prefer accessible roles and names.
      assert.deepEqual(
        steps.map((s) => [s.action, s.target]),
        [
          ['Open', '.'],
          ['Fill', { by: 'role', role: 'textbox', value: 'Search products' }],
          ['Click', { by: 'role', role: 'button', value: 'Search' }],
        ],
      )
      const ids = steps.map((s) => s.id)
      assert.equal(new Set(ids).size, 3)
      const saved = await api('tests', { schema: SCHEMA_VERSION, name: 'Recorded test', steps })
      assert.deepEqual(
        saved.steps.map((s: Step) => s.id),
        ids,
      )
      const run = await api('runs', { env: 'demo', test: saved.id })
      assert.equal(await finished(run.id), 'Passed')
      // Each report frame names the step it executed.
      assert.deepEqual(
        (await api('runs/' + run.id)).frames.map((f: { step: string }) => f.step),
        ids,
      )
    } finally {
      await recorder.close()
    }
  })
  const open = (step: Omit<Step, 'id'>) => createStep(step as never)
  const openTest = async (name: string) => {
    await p.goto(origin)
    await p.locator('.tr').filter({ hasText: name }).locator('button.name').click()
  }
  await t.test('editor warns when a target matches several elements', async () => {
    const saved = await api('tests', {
      schema: SCHEMA_VERSION,
      name: 'Ambiguous',
      steps: [
        open({ action: 'Open', target: '.', value: '' }),
        open({ action: 'Click', target: { by: 'css', value: 'button' }, value: '' }),
      ],
    })
    const run = await api('runs', { env: 'fixed', test: saved.id })
    assert.equal(await finished(run.id), 'Failed')
    const { frames } = await api('runs/' + run.id)
    assert.equal(frames[1].matches, 2)
    assert.match(frames[1].error, /button matches 2 elements/)
    await openTest('Ambiguous')
    const warning = p.locator('.targetWarning')
    await warning.filter({ hasText: 'matched 2 elements in the last run' }).waitFor()
    // Editing the target clears the warning: it describes the target that ran.
    await p.getByLabel('Target').last().fill('#add')
    await warning.waitFor({ state: 'detached' })
  })
  await t.test('repair a broken step with the picker', async () => {
    const stored = async () =>
      (await api('state')).tests.find((t: { name: string }) => t.name === 'Basket after redesign')
    const saved = await api('tests', {
      schema: SCHEMA_VERSION,
      name: 'Basket after redesign',
      steps: [
        open({ action: 'Open', target: '.', value: '' }),
        open({
          action: 'Click',
          target: { by: 'role', role: 'button', value: 'Add to basket' },
          value: '',
        }),
        open({ action: 'Check text', target: { by: 'css', value: '#count' }, value: '1' }),
      ],
    })
    // The changed sample app renamed the button, so the recorded target no longer matches.
    const broken = await api('runs', { env: 'changed', test: saved.id })
    assert.equal(await finished(broken.id), 'Failed')
    const { frames } = await api('runs/' + broken.id)
    assert.equal(frames[1].matches, 0)
    assert.match(frames[1].error, /No element matches button “Add to basket”/)
    await openTest('Basket after redesign')
    const warning = p.locator('.targetWarning').filter({ hasText: 'matched nothing' })
    const panel = p.getByRole('region', { name: 'Repair step' })
    // Cancelling closes the picker and keeps the test unchanged.
    await warning.getByRole('button', { name: 'Repair' }).click()
    await panel.getByText('Click the element this step should use').waitFor()
    assert.ok(picker())
    await panel.getByRole('button', { name: 'Cancel' }).click()
    await panel.waitFor({ state: 'detached' })
    assert.equal(picker(), undefined)
    // Repair opens the picker at the state before the broken step, on the run's environment.
    await warning.getByRole('button', { name: 'Repair' }).click()
    await panel.getByText('Click the element this step should use').waitFor()
    const page = picker()!
    assert.match(page.url(), /\/changed\/$/)
    // Recording cannot start while the picker is open.
    const busy = await fetch(origin + '/api/record', {
      method: 'POST',
      headers: { 'x-mellow': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ env: 'changed' }),
    })
    assert.equal(busy.status, 400)
    assert.match((await busy.json()).message, /Close the repair picker first/)
    await page.getByRole('button', { name: 'Add to bag' }).click()
    await panel.getByText('Role and name · button “Add to bag”').waitFor()
    await panel.getByText('1 match', { exact: true }).first().waitFor()
    // Picking does not act on the page.
    assert.equal(await page.locator('#count').innerText(), '0')
    // The browser highlights the previewed match.
    const box = (await page.getByRole('button', { name: 'Add to bag' }).boundingBox())!
    const shown = await page.evaluate(() => (window as any).mellowPicker.highlighted())
    assert.equal(shown.length, 1)
    assert.ok(Math.abs(shown[0].x + 3 - box.x) < 1 && Math.abs(shown[0].width - 6 - box.width) < 1)
    // Alternatives are listed with their match counts; choosing one previews it instead.
    await panel.getByText('Exact text · text “Add to bag”').waitFor()
    await panel.getByText('CSS selector · #add-item').click()
    await p.waitForFunction(() =>
      fetch('/api/state', { headers: { 'x-mellow': '1' } })
        .then((r) => r.json())
        .then((s) => s.picker?.choice === 2),
    )
    assert.equal((await page.evaluate(() => (window as any).mellowPicker.highlighted())).length, 1)
    await panel.getByText('Role and name · button “Add to bag”').click()
    assert.deepEqual((await stored()).steps[1].target, saved.steps[1].target, 'not saved yet')
    await panel.getByRole('button', { name: 'Confirm and save' }).click()
    await panel.waitFor({ state: 'detached' })
    const repaired = await stored()
    assert.deepEqual(repaired.steps[1].target, { by: 'role', role: 'button', value: 'Add to bag' })
    assert.equal(repaired.steps[1].id, saved.steps[1].id)
    assert.equal(repaired.version, saved.version + 1)
    assert.equal(picker(), undefined)
    await warning.waitFor({ state: 'detached' })
    // The repaired step passes on the changed app.
    const rerun = await api('runs', { env: 'changed', test: saved.id })
    assert.equal(await finished(rerun.id), 'Passed')
  })
  await t.test('cancel queued job and pause then stop active job', async () => {
    const { tests } = await api('state')
    const a = await api('runs', { test: tests[0].id, env: 'demo' })
    await api('runs/' + a.id + '/pause', {})
    const b = await api('runs', { test: tests[0].id, env: 'demo' })
    await api('runs/' + b.id + '/stop', {})
    assert.equal((await api('runs/' + b.id)).status, 'Cancelled')
    // Paused while queued: the run starts, then holds before its first step.
    const paused = await until(a.id, (r) => r.status === 'Paused', 'Paused')
    assert.equal(paused.frames.length, 0)
    await new Promise((resolve) => setTimeout(resolve, 400))
    assert.equal((await api('runs/' + a.id + '/index')).frames.length, 0, 'paused run held')
    await api('runs/' + a.id + '/stop', {})
    const stopped = await until(a.id, (r) => r.status === 'Cancelled', 'Cancelled')
    assert.equal(stopped.frames.length, 0)
    // The queued run that was stopped never executed.
    assert.equal((await api('runs/' + b.id + '/index')).frames.length, 0)
  })
  await t.test('breakpoints pause before a step; step, resume and stop while paused', async () => {
    const { tests } = await api('state')
    const search = tests.find((x: { name: string }) => x.name === 'Demo · Search the stationery shop')
    const [open, fill, click, check] = search.steps.map((s: Step) => s.id)
    const run = await api('runs', { test: search.id, env: 'fixed', breakpoints: [click] })
    assert.deepEqual(run.debug, { breakpoints: [click] })
    // Holds before the Click step: Open and Fill have run.
    let r = await until(run.id, (x) => x.status === 'Paused', 'the breakpoint')
    assert.deepEqual(
      r.frames.map((f: { step: string }) => f.step),
      [open, fill],
    )
    assert.equal(r.passed, 1)
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal((await api('runs/' + run.id + '/index')).frames.length, 2, 'held at breakpoint')
    // Step executes exactly the Click step, then holds again.
    await api('runs/' + run.id + '/step', {})
    r = await until(run.id, (x) => x.status === 'Paused' && x.frames.length === 3, 'one step')
    assert.equal(r.frames[2].step, click)
    assert.equal(r.passed, 2)
    await api('runs/' + run.id + '/resume', {})
    r = await until(run.id, (x) => x.status === 'Passed', 'Passed')
    assert.equal(r.frames.at(-1).step, check)
    assert.equal(r.passed, 3)
    assert.equal(r.failed, undefined)
    // Stopping while paused cancels without executing the held step.
    const held = await api('runs', { test: search.id, env: 'fixed', breakpoints: [fill] })
    await until(held.id, (x) => x.status === 'Paused', 'the breakpoint')
    await api('runs/' + held.id + '/stop', {})
    r = await until(held.id, (x) => x.status === 'Cancelled', 'Cancelled')
    assert.deepEqual(
      r.frames.map((f: { step: string }) => f.step),
      [open],
    )
    assert.equal(r.passed, 0)
    // Unknown breakpoints are refused.
    assert.equal(
      (await post('runs', { test: search.id, env: 'fixed', breakpoints: ['x'] })).status,
      400,
    )
  })
  await t.test('run to here warns about data changes and starts a fresh session', async () => {
    const { tests } = await api('state')
    const basket = tests.find((x: { name: string }) => x.name === 'Demo · Add a notebook to the basket')
    const [open, click, check] = basket.steps.map((s: Step) => s.id)
    // Open alone changes nothing: no warning, and it pauses after the chosen step.
    assert.deepEqual(
      (await api('risks', { test: basket.id, env: 'demo', through: open })).risks,
      [],
    )
    const first = await api('runs', { test: basket.id, env: 'demo', through: open })
    let r = await until(first.id, (x) => x.status === 'Paused', 'Paused')
    assert.deepEqual(
      r.frames.map((f: { step: string }) => f.step),
      [open],
    )
    await api('runs/' + first.id + '/stop', {})
    await until(first.id, (x) => x.status === 'Cancelled', 'Cancelled')
    // The Click step acts on the page, and sent a POST in the earlier failed demo run.
    const { risks } = await api('risks', { test: basket.id, env: 'demo', through: click })
    assert.deepEqual(risks, [
      {
        step: click,
        index: 1,
        reasons: ['Click acts on the page', 'Sent POST /basket/demo/ in an earlier run'],
      },
    ])
    const refused = await post('runs', { test: basket.id, env: 'demo', through: click })
    assert.equal(refused.status, 400)
    assert.match((await refused.json()).message, /may change data: step 2/)
    // Confirmed: a new run executes from the first step in a new browser, through the Click.
    const run = await api('runs', { test: basket.id, env: 'demo', through: click, confirmed: true })
    assert.notEqual(run.id, first.id)
    assert.deepEqual(run.debug, { breakpoints: [], through: click })
    r = await until(run.id, (x) => x.status === 'Paused', 'Paused')
    assert.deepEqual(
      r.frames.map((f: { step: string }) => f.step),
      [open, click],
    )
    const { requests } = await api('runs/' + run.id)
    assert.ok(requests.some((q: any) => q.origin === 0 && q.type === 'document'))
    await api('runs/' + run.id + '/stop', {})
    r = await until(run.id, (x) => x.status === 'Cancelled', 'Cancelled')
    assert.equal(r.frames.length, 2)
    // Through the last step, the run simply finishes.
    const whole = await api('runs', {
      test: basket.id,
      env: 'fixed',
      through: check,
      confirmed: true,
    })
    r = await until(whole.id, (x) => !['Queued', 'Running', 'Paused'].includes(x.status), 'the end')
    assert.equal(r.status, 'Passed')
  })
  await t.test('debug from the editor and report', async () => {
    await p.goto(origin)
    await p.getByText('Demo · Add a notebook to the basket').click()
    await p.getByTitle('Pause before step 3').click()
    assert.equal(await p.getByTitle('Pause before step 3').getAttribute('aria-pressed'), 'true')
    await p.getByText('Pauses before step 3.').waitFor()
    await btn('Save & debug').click()
    // Live: held before the check, with live controls labelled apart from historical review.
    await p.getByText('Paused before this step').waitFor()
    await p.getByText('Live execution · paused before step 3').waitFor()
    await p.getByText(/^Historical review/).waitFor()
    const summary = p.locator('.milestones')
    await summary.getByRole('button', { name: 'Step 2 · Click Add to basket' }).waitFor()
    await summary.getByText('None so far').waitFor()
    await btn('Step').click()
    await p.locator('.reportTitle').getByText('Failed', { exact: true }).waitFor({ timeout: 14000 })
    await summary.getByRole('button', { name: 'Step 3 · Check count #basket li' }).waitFor()
    await summary.getByRole('button', { name: 'Step 2 · Click Add to basket' }).click()
    await p.locator('.line.current').filter({ hasText: 'Last success' }).waitFor()
    await p.locator('.line').filter({ hasText: 'First failure' }).waitFor()
    // Run to here from the report warns first; cancelling starts nothing.
    const before = (await api('state')).runs.length
    await btn('Run to step 2').click()
    const dialog = p.getByRole('dialog', { name: 'Run to here' })
    await dialog.getByText('2. Click Add to basket').waitFor()
    await dialog.getByText(/Sent POST \/basket\/demo\/ in an earlier run/).waitFor()
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await dialog.waitFor({ state: 'detached' })
    assert.equal((await api('state')).runs.length, before)
    await btn('Run to step 2').click()
    await dialog.getByRole('button', { name: 'Run to here' }).click()
    await p.getByText('Live execution · paused before step 3').waitFor()
    await p.getByText(/· Rerun · Debug session/).waitFor()
    await btn('Stop run').click()
    await p.locator('.reportTitle').getByText('Cancelled', { exact: true }).waitFor()
    // Breakpoints are editor state, never saved in the test definition.
    const stored = (await api('state')).tests.find(
      (x: { name: string }) => x.name === 'Demo · Add a notebook to the basket',
    )
    assert.ok(!JSON.stringify(stored).includes('breakpoint'))
    await p.goto(origin)
    await p.getByText('Demo · Add a notebook to the basket').click()
    await p.getByTitle('Pause before step 3').click()
    await btn('Run draft').waitFor()
    await btn('Save & debug').waitFor({ state: 'detached' })
  })
  // Sign-in fixture: the form only welcomes the user with the right password and plan.
  const login = `<!doctype html><title>Login</title><form><input id=user aria-label=User>
<input id=pass type=password name=password aria-label=Password><select id=plan aria-label=Plan>
<option>Solo</option><option>Team</option></select><button>Sign in</button></form><p id=out></p>
<a href=help>Help</a><script>document.querySelector('form').onsubmit=(e)=>{e.preventDefault()
out.textContent=pass.value==='hunter2-secret'&&plan.value==='Team'?'Welcome '+user.value:'Denied'}</script>`
  const fixture = createServer((req, res) =>
    res
      .setHeader('content-type', 'text/html')
      .end(req.url === '/help' ? '<a href="/?from=help">Back to sign in</a>' : login),
  )
  await new Promise<void>((resolve) => fixture.listen(0, '127.0.0.1', resolve))
  t.after(() => fixture.close())
  const base = 'http://127.0.0.1:' + (fixture.address() as AddressInfo).port + '/'
  const secret = 'hunter2-secret'
  const leaks = (x: unknown) => JSON.stringify(x).includes(secret)
  const saved = () => {
    const db = new DatabaseSync(join(dir, 'workspace.sqlite'))
    const rows = db.prepare("SELECT data FROM items WHERE kind IN ('test','run')").all()
    db.close()
    return rows.map((r) => String(r.data))
  }
  let signIn: { id: string; steps: Step[] }, env: { id: string }
  await t.test('record selections, pause and masked passwords', async () => {
    const steps: Step[] = [createStep({ action: 'Open', target: '.', value: '' })]
    const ctrl: Recorder = { base }
    const recorder = await record(base, steps, () => {}, true, ctrl)
    try {
      const page = recorder.contexts()[0].pages()[0]
      // Paused: exploring other pages and typing capture nothing.
      ctrl.paused = true
      await page.getByText('Help').click()
      await page.getByText('Back to sign in').click()
      await page.waitForURL(base + '?from=help')
      await page.locator('#user').fill('nobody')
      await page.locator('#user').press('Tab')
      await page.waitForTimeout(200)
      assert.equal(steps.length, 1)
      ctrl.paused = false
      await page.locator('#user').fill('ada')
      await page.locator('#user').press('Tab')
      await page.locator('#pass').fill(secret)
      await page.locator('#pass').press('Tab')
      // selectOption dispatches untrusted events; choose with the keyboard like a tester would.
      await page.locator('#plan').press('t')
      assert.equal(await page.locator('#plan').inputValue(), 'Team')
      await page.getByText('Sign in').click()
      await page.getByText('Welcome ada').waitFor()
      await page.waitForTimeout(200)
    } finally {
      await recorder.close()
    }
    // Resuming elsewhere opens that page first. The password is a variable reference.
    assert.deepEqual(
      steps.map((s) => [s.action, s.target, s.value]),
      [
        ['Open', '.', ''],
        ['Open', '?from=help', ''],
        ['Fill', { by: 'role', role: 'textbox', value: 'User' }, 'ada'],
        ['Fill', { by: 'label', value: 'Password' }, '{{password}}'],
        ['Select', { by: 'role', role: 'combobox', value: 'Plan' }, 'Team'],
        ['Click', { by: 'role', role: 'button', value: 'Sign in' }, ''],
      ],
    )
    assert.ok(!leaks(steps))
    signIn = await api('tests', {
      schema: SCHEMA_VERSION,
      name: 'Recorded sign-in',
      steps: [
        ...steps,
        createStep({
          action: 'Check text',
          target: { by: 'css', value: '#out' },
          value: 'Welcome ada',
        }),
      ],
    })
    assert.equal(signIn.steps[3].value, '{{password}}')
    // Runs resolve the password from the environment and never store it.
    env = await api('envs', { name: 'Sign-in fixture', url: base, variables: { password: secret } })
    const run = await api('runs', { env: env.id, test: signIn.id })
    assert.equal(run.env.variables, undefined)
    assert.equal(await finished(run.id), 'Passed')
    const bare = await api('envs', { name: 'No variables', url: base })
    const missing = await api('runs', { env: bare.id, test: signIn.id })
    assert.equal(await finished(missing.id), 'Failed')
    const { frames } = await api('runs/' + missing.id)
    assert.equal(frames.at(-1).error, 'Variable “password” is not set in this environment')
    assert.ok(!saved().some(leaks), 'no saved test or run contains the password')
    assert.ok(!leaks((await api('state')).tests))
    // Pausing needs an active recording.
    const idle = await fetch(origin + '/api/record/pause', {
      method: 'POST',
      headers: { 'x-mellow': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ paused: true }),
    })
    assert.equal(idle.status, 400)
  })
  await t.test('convert a typed value into an environment variable', async () => {
    await p.goto(origin)
    await p.getByLabel('Environment', { exact: true }).selectOption(env.id)
    await p.getByText('Recorded sign-in').click()
    await p.getByText('Variables: password.').waitFor()
    p.once('dialog', (d) => d.accept('username'))
    await p.getByTitle('Use variable').first().click()
    await p.waitForFunction(
      () =>
        document.querySelector<HTMLInputElement>('input[aria-label=Value]')?.value ===
        '{{username}}',
    )
    await p.getByText('Variables: username, password.').waitFor()
    // Drafts autosave; leaving the editor saves pending edits.
    await btn('Tests').click()
    await p.getByText('Recorded sign-in').waitFor()
    const state = await api('state')
    const stored = state.tests.find((t: { id: string }) => t.id === signIn.id)
    assert.equal(stored.steps[2].value, '{{username}}')
    // The typed value moved to the selected environment.
    assert.deepEqual(state.envs.find((e: { id: string }) => e.id === env.id).variables, {
      password: secret,
      username: 'ada',
    })
    const run = await api('runs', { env: env.id, test: signIn.id })
    assert.equal(await finished(run.id), 'Passed')
    assert.ok(!saved().some(leaks))
  })
  assert.deepEqual(errors, [])
})
