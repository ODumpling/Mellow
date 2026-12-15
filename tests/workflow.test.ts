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
  await t.test('author, update and delete', async () => {
    await p.goto(origin)
    await btn('New test').click()
    await p.getByLabel('Test name').fill('Scratch')
    await btn('Add step').click()
    await p.getByLabel('Action').last().selectOption('Check visible')
    await p.getByLabel('Target').last().fill('Linen notebook')
    await btn('Save').click()
    await p.getByText('Scratch').click()
    const stored = async (name: string) =>
      (await api('state')).tests.find((t: { name: string }) => t.name === name)
    const before = (await stored('Scratch')).steps.map((s: Step) => s.id)
    assert.equal(new Set(before).size, 2)
    // Step IDs survive renames, reorders and action changes.
    await p.getByLabel('Test name').fill('Edited')
    await p.getByTitle('Move down').first().click()
    await p.getByLabel('Action').first().selectOption('Check text')
    await p.getByLabel('Value').fill('Linen')
    // Validation runs in the editor before saving.
    await p.getByLabel('Target').first().fill('')
    await btn('Save').click()
    await p.getByText('Step 1: Enter a target for every step').waitFor()
    await p.getByLabel('Target').first().fill('main')
    await btn('Save').click()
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
    await p.getByText(/Expected “1”/).waitFor()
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
    await p.getByText(/Expected “1”/).waitFor()
    await neighbour
    await p.waitForTimeout(300)
    assert.deepEqual(calls, ['/index', '/steps/2', '/steps/1'])
    await p.getByTitle('Previous step').click()
    await p.getByText('500 POST').waitFor()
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
    await p.getByText(/Expected “5”/).waitFor()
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
    db.prepare('INSERT INTO items VALUES(?,?,?)').run('run', seeded.id, JSON.stringify(seeded))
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
    await btn('Save').click()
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
