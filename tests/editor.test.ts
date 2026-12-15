import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { start } from '../server/index.ts'
import { record as startRecorder, showTarget } from '../server/engine.ts'
import { SCHEMA_VERSION, createStep, parseDefinition, type Step } from '../src/definition.ts'
import {
  UNDO_LEVELS,
  describeStep,
  emptyHistory,
  moveStep,
  record,
  redo,
  setDisabled,
  undo,
  type Content,
} from '../src/editor.ts'
import { risks } from '../src/debugger.ts'
import { diffSteps } from '../src/publishing.ts'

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

test('steps read as plain-language sentences', () => {
  const cases: [Parameters<typeof createStep>[0], string][] = [
    [open, 'Open the start page'],
    [{ action: 'Open', target: '/basket', value: '' }, 'Open /basket'],
    [{ action: 'Check URL', target: '/done', value: '' }, 'Check the address is /done'],
    [add, 'Click button “Add to basket”'],
    [
      { action: 'Fill', target: { by: 'label', value: 'Email' }, value: '{{email}}' },
      'Fill field “Email” with “{{email}}”',
    ],
    [{ action: 'Fill', target: { by: 'testid', value: 'q' }, value: '' }, 'Clear test ID “q”'],
    [
      { action: 'Select', target: { by: 'label', value: 'Size' }, value: 'S\nM' },
      'Select “S”, “M” in field “Size”',
    ],
    [
      { action: 'Press', target: { by: 'role', role: 'textbox', value: 'Search' }, value: 'Enter' },
      'Press Enter in textbox “Search”',
    ],
    [count, 'Check #count shows “1”'],
    [
      { action: 'Check visible', target: { by: 'text', value: 'Linen notebook' }, value: '' },
      'Check text “Linen notebook” is visible',
    ],
  ]
  for (const [s, sentence] of cases) assert.equal(describeStep(createStep(s)), sentence)
})

test('reorder moves one step and keeps IDs', () => {
  const steps = [open, add, count]
  assert.deepEqual(
    moveStep(steps, 0, 2).map((s) => s.id),
    [add.id, count.id, open.id],
  )
  assert.deepEqual(
    moveStep(steps, 2, 0).map((s) => s.id),
    [count.id, open.id, add.id],
  )
  // Out of range clamps; no move returns the same list.
  assert.deepEqual(
    moveStep(steps, 1, 9).map((s) => s.id),
    [open.id, count.id, add.id],
  )
  assert.equal(moveStep(steps, 0, -1), steps)
})

test('disabled is an optional step field: stored when set, absent when enabled', () => {
  const off = setDisabled(add, true)
  assert.equal(off.disabled, true)
  assert.equal('disabled' in setDisabled(off, false), false)
  const d = parseDefinition({ schema: SCHEMA_VERSION, name: 'x', steps: [open, off] })
  assert.equal(d.steps[1].disabled, true)
  // No version bump: definitions without the field still load; false reads as enabled.
  const plain = parseDefinition({
    schema: SCHEMA_VERSION,
    name: 'x',
    steps: [{ ...open, disabled: false }, add],
  })
  assert.equal(JSON.stringify(plain.steps).includes('disabled'), false)
  assert.throws(() =>
    parseDefinition({ schema: SCHEMA_VERSION, name: 'x', steps: [{ ...open, disabled: 'yes' }] }),
  )
  // The version diff shows a disable as a change of that field only.
  const diff = diffSteps([open, add], [open, off])
  assert.deepEqual(diff[1].changed, ['disabled'])
  assert.equal(diffSteps([open, off], [open, setDisabled(off, false)])[1].changed[0], 'disabled')
  // Disabled steps never run, so Run to here does not warn about them.
  assert.deepEqual(risks([open, off, count], count.id), [])
  assert.equal(risks([open, add, count], count.id).length, 1)
})

test('undo keeps at least 20 levels, merges typing and supports redo', () => {
  let h = emptyHistory()
  let now: Content = { name: 'v0', steps: [open] }
  for (let i = 1; i <= 30; i++) {
    h = record(h, now, undefined, i * 10_000)
    now = { name: 'v' + i, steps: i % 2 ? [open, add] : [open] }
  }
  for (let i = 29; i >= 0; i--) {
    const r = undo(h, now)!
    assert.equal(r.restore.name, 'v' + i)
    h = r.history
    now = r.restore
  }
  assert.equal(undo(h, now), undefined)
  const r = redo(h, now)!
  assert.equal(r.restore.name, 'v1')
  // Typing into one field within a second is one level; a different field starts a new one.
  let t = emptyHistory()
  t = record(t, { name: '', steps: [] }, 'name', 0)
  t = record(t, { name: 'a', steps: [] }, 'name', 500)
  t = record(t, { name: 'ab', steps: [] }, 'name', 900)
  assert.equal(t.past.length, 1)
  t = record(t, { name: 'abc', steps: [] }, 'step:target', 1000)
  t = record(t, { name: 'abc', steps: [] }, 'name', 5000)
  assert.equal(t.past.length, 3)
  // A new edit clears redo; history is bounded.
  assert.deepEqual(record({ past: [], future: [now] }, now).future, [])
  let big = emptyHistory()
  for (let i = 0; i < UNDO_LEVELS + 10; i++) big = record(big, now)
  assert.equal(big.past.length, UNDO_LEVELS)
  assert.ok(UNDO_LEVELS >= 20)
})

test('editor: reorder, disable, undo and highlight', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mellow-editor-'))
  // Headless Show in browser; `inspector()` returns its page.
  const { app, origin, inspector } = await start(0, dir, { headless: true })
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
  const finished = async (run: string) => {
    for (let i = 0; i < 100; i++) {
      const r = await api('runs/' + run)
      if (!['Queued', 'Running', 'Paused'].includes(r.status)) return r
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
  }
  const stored = async (id: string) =>
    (await api('state')).tests.find((x: { id: string }) => x.id === id)
  const p = await browser.newPage()
  p.setDefaultTimeout(7500)
  const errors: string[] = []
  p.on('pageerror', (e) => errors.push(e.message))
  // Autosave is asynchronous: poll the stored draft until it has the expected content.
  const eventually = async (check: (t: { steps: Step[] }) => boolean, what: string) => {
    for (let i = 0; i < 80; i++) {
      if (check(await stored(made.id))) return
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    assert.fail('Autosave never stored ' + what)
  }
  const order = (...steps: Step[]) =>
    eventually(
      (t) => t.steps.map((s) => s.id).join() === steps.map((s) => s.id).join(),
      'the new order',
    )
  const disabled = (on: boolean) =>
    eventually((t) => !!t.steps[1].disabled === on, on ? 'a disabled step' : 'an enabled step')
  const missing = createStep({
    action: 'Click',
    target: { by: 'text', value: 'Nowhere' },
    value: '',
  })
  const visible = createStep({
    action: 'Check visible',
    target: { by: 'text', value: 'Linen notebook' },
    value: '',
  })
  const made = await api('tests', {
    schema: SCHEMA_VERSION,
    name: 'Editor basics',
    steps: [open, missing, visible, add],
  })
  const openEditor = async () => {
    await p.goto(origin)
    await p.locator('.tr').filter({ hasText: 'Editor basics' }).getByText('Editor basics').click()
    await p.getByLabel('Test name').waitFor()
  }

  await t.test('steps read in plain language', async () => {
    await openEditor()
    await p.locator('.sentence').filter({ hasText: 'Click button “Add to basket”' }).waitFor()
    await p
      .locator('.sentence')
      .filter({ hasText: 'Check text “Linen notebook” is visible' })
      .waitFor()
  })

  await t.test('reorder by keyboard and by drag', async () => {
    // Keyboard: arrow keys on the focused handle move the step and keep focus on it.
    await p.getByLabel('Reorder step 4').focus()
    await p.keyboard.press('ArrowUp')
    await p.getByText('Step 4 moved to position 3').waitFor()
    assert.equal(
      await p.evaluate(() => document.activeElement?.getAttribute('aria-label')),
      'Reorder step 3',
    )
    await p.keyboard.press('Home')
    await order(add, open, missing, visible)
    // Drag: drop the first step's handle onto the last step.
    await p
      .getByLabel('Reorder step 1')
      .dragTo(p.getByRole('group', { exact: true, name: 'Step 4' }))
    await p.getByText('Step 1 moved to position 4').waitFor()
    await order(open, missing, visible, add)
  })

  await t.test('disabled steps are shown disabled and skipped by the runner', async () => {
    const row = p.getByRole('group', { exact: true, name: 'Step 2' })
    await row.getByTitle('Disable step').click()
    await row.getByText('Disabled · skipped').waitFor()
    assert.equal(await row.getByTitle('Disable step').getAttribute('aria-pressed'), 'true')
    await disabled(true)
    // The disabled step targets nothing on the page, yet the run passes without executing it.
    const run = await api('runs', { test: made.id, env: 'fixed', draft: true })
    const done = await finished(run.id)
    assert.equal(done.status, 'Passed')
    assert.deepEqual(
      done.frames.map((f: { skipped?: boolean; error?: string }) => [!!f.skipped, !!f.error]),
      [
        [false, false],
        [true, false],
        [false, false],
        [false, false],
      ],
    )
    assert.equal(done.frames[1].image, undefined)
    // The report shows the skipped step as disabled.
    await p.goto(origin)
    await p.getByRole('button', { name: 'Runs' }).click()
    await p.locator('.tr').filter({ hasText: 'Editor basics' }).first().click()
    await p
      .locator('.line')
      .filter({ hasText: '2. Click' })
      .getByText('Disabled · skipped')
      .waitFor()
    // Skipped steps are not successes: the last success is the final executed step.
    await p
      .locator('.milestone.Passed')
      .getByText(/^Step 4 · Click/)
      .waitFor()
  })

  await t.test('undo reverts the last edit, at least 20 levels', async () => {
    await openEditor()
    const name = p.getByLabel('Test name')
    // 25 separate edits: re-enabling, then 24 distinct actions on step 3 (each its own level).
    await p.getByRole('group', { exact: true, name: 'Step 2' }).getByTitle('Disable step').click()
    const action = p.getByLabel('Action').nth(2)
    const cycle = ['Click', 'Check visible'] as const
    for (let i = 0; i < 24; i++) await action.selectOption(cycle[i % 2])
    assert.equal(await action.inputValue(), 'Check visible')
    await name.fill('Renamed')
    // Ctrl/Cmd+Z restores the name, then the edits in reverse order.
    await p.locator('h3', { hasText: 'Test steps' }).click()
    await p.keyboard.press('ControlOrMeta+z')
    assert.equal(await name.inputValue(), 'Editor basics')
    const chip = p
      .getByRole('group', { exact: true, name: 'Step 2' })
      .getByText('Disabled · skipped')
    for (let i = 0; i < 24; i++) await p.keyboard.press('ControlOrMeta+z')
    assert.equal(await action.inputValue(), 'Check visible')
    assert.equal(await chip.count(), 0)
    // The 26th level: re-enabling step 2.
    await p.getByRole('button', { name: 'Undo', exact: true }).click()
    await chip.waitFor()
    // Undone content autosaves like any other edit, then redo goes forward again.
    await disabled(true)
    await p.keyboard.press('ControlOrMeta+Shift+z')
    await chip.waitFor({ state: 'detached' })
    await disabled(false)
    // Leave step 2 disabled for the next test.
    await p.keyboard.press('ControlOrMeta+z')
    await chip.waitFor()
    await disabled(true)
  })

  await t.test(
    'disabled steps never pause; Run to here a disabled step pauses after it',
    async () => {
      const run = await api('runs', {
        test: made.id,
        env: 'demo',
        draft: true,
        breakpoints: [missing.id],
        through: missing.id,
        confirmed: true,
      })
      let r: any
      for (let i = 0; i < 100 && r?.status !== 'Paused'; i++) {
        await new Promise((resolve) => setTimeout(resolve, 100))
        r = await api('runs/' + run.id)
      }
      assert.equal(r.status, 'Paused')
      assert.deepEqual(
        r.frames.map((f: { step: string; skipped?: boolean }) => [f.step, !!f.skipped]),
        [
          [open.id, false],
          [missing.id, true],
        ],
      )
      await api('runs/' + run.id + '/stop', {})
      assert.equal((await finished(run.id)).status, 'Cancelled')
    },
  )

  await t.test('the recorder window highlights a target without recording it', async () => {
    const steps: Step[] = []
    const recorder = await startRecorder(origin + '/fixed/', steps, () => {}, true)
    try {
      const page = recorder.contexts()[0].pages()[0]
      assert.equal(await showTarget(page, add.target as never, 'Step 4'), 1)
      const shown = await page.evaluate(() => (window as any).mellowHighlight.highlighted())
      assert.equal(shown.length, 1)
      assert.equal(await showTarget(page, missing.target as never, 'Step 2'), 0)
      await page.getByRole('button', { name: 'Add to basket' }).click()
      await page.locator('#count').filter({ hasText: '1' }).waitFor()
    } finally {
      await recorder.close()
    }
    assert.deepEqual(
      steps.map((s) => [s.action, s.target]),
      [['Click', { by: 'role', role: 'button', value: 'Add to basket' }]],
    )
  })

  await t.test('selecting a step highlights its target in the open browser', async () => {
    await openEditor()
    // Show in browser opens at the selected step, replaying the enabled steps before it.
    await p.getByRole('group', { exact: true, name: 'Step 4' }).getByLabel('Target').click()
    await p.getByRole('button', { name: 'Show in browser' }).click()
    await p.getByText('Step 4 is highlighted in the browser · 1 match').waitFor()
    const page = inspector()!
    assert.match(page.url(), /\/demo\/$/)
    const shown = () =>
      page.evaluate(() => (window as any).mellowHighlight.highlighted()) as Promise<DOMRect[]>
    const near = async (sel: string) => {
      const box = (await page.locator(sel).boundingBox())!
      const [r] = await shown()
      return Math.abs(r.x + 3 - box.x) < 1 && Math.abs(r.width - 6 - box.width) < 1
    }
    assert.equal((await shown()).length, 1)
    assert.ok(await near('#add'), 'button highlighted')
    // Selecting another step moves the highlight there without replaying.
    await p.getByRole('group', { exact: true, name: 'Step 3' }).getByLabel('Target').click()
    await p.getByText('Step 3 is highlighted in the browser · 1 match').waitFor()
    assert.ok(await near('h1'), 'heading highlighted')
    // A target that matches nothing on the current page says so.
    await p.getByRole('group', { exact: true, name: 'Step 2' }).getByLabel('Target').click()
    await p
      .getByText('Step 2 matches nothing on the browser’s current page.', { exact: false })
      .waitFor()
    assert.equal((await shown()).length, 0)
    // Editing the selected target re-highlights it.
    await p.getByRole('group', { exact: true, name: 'Step 2' }).getByLabel('Target').fill('Search')
    await p.getByText('Step 2 is highlighted in the browser · 1 match').waitFor()
    // The open browser blocks the recorder and picker; closing it ends the session.
    await p.getByRole('button', { name: 'Close browser' }).click()
    await p.getByRole('button', { name: 'Show in browser' }).waitFor()
    assert.equal(inspector(), undefined)
    assert.deepEqual(errors, [])
  })
})
