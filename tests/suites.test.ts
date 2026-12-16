import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { start } from '../server/index.ts'
import { SCHEMA_VERSION, createStep, type Test } from '../src/definition.ts'
import type { Suite, Summary } from '../src/model.ts'

test('local suites: grouped runs, membership rules and deletion', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mellow-suites-'))
  const { app, origin } = await start(0, dir)
  t.after(async () => {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const call = async (path: string, body?: unknown, method = body ? 'POST' : 'GET') => {
    const r = await fetch(origin + '/api/' + path, {
      method,
      headers: { 'x-mellow': '1', ...(body ? { 'content-type': 'application/json' } : {}) },
      body: JSON.stringify(body),
    })
    return { status: r.status, body: (await r.json()) as any }
  }
  const api = async (path: string, body?: unknown, method?: string) => {
    const r = await call(path, body, method)
    assert.equal(r.status, 200, JSON.stringify(r.body))
    return r.body
  }
  const state = async () =>
    (await api('state')) as { tests: Test[]; runs: Summary[]; suites: Suite[] }
  const named = async (name: string) => (await state()).tests.find((x) => x.name === name)!
  const search = await named('Demo · Search the stationery shop')
  const basket = await named('Demo · Add a notebook to the basket')
  const empty = await named('Demo · Check the empty basket')
  /** Wait for every run of a suite run to finish; its runs in suite order. */
  const finished = async (run: string) => {
    for (let i = 0; i < 200; i++) {
      const runs = (await state()).runs.filter((r) => r.suite?.run === run)
      if (runs.every((r) => !['Queued', 'Running', 'Paused'].includes(r.status)))
        return runs.sort(
          (a, b) =>
            a.suite!.position - b.suite!.position ||
            (a.caseInfo?.label ?? '').localeCompare(b.caseInfo?.label ?? ''),
        )
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
    throw Error('Suite run did not finish')
  }

  let suite: Suite
  await t.test('create, rename and reorder a suite of tests', async () => {
    suite = await api('suites', { name: ' Smoke ', tests: [search.id, basket.id] })
    assert.equal(suite.name, 'Smoke')
    assert.deepEqual(suite.tests, [search.id, basket.id])
    suite = await api('suites/' + suite.id, { name: 'Shop smoke', tests: [basket.id, search.id] })
    assert.deepEqual([suite.name, suite.tests], ['Shop smoke', [basket.id, search.id]])
    assert.deepEqual(
      (await state()).suites.map((s) => s.id),
      [suite.id],
    )
  })

  await t.test('only distinct, active tests can be members; drafts may join', async () => {
    const draft: Test = await api('tests', {
      schema: SCHEMA_VERSION,
      name: 'Draft only',
      steps: [createStep({ action: 'Open', target: '.', value: '' })],
    })
    assert.equal(draft.published, undefined)
    // An unpublished draft joins a suite, and a test may be in several suites.
    const drafts: Suite = await api('suites', { name: 'Drafts', tests: [draft.id, search.id] })
    assert.deepEqual(drafts.tests, [draft.id, search.id])
    const run = await api('suites/' + drafts.id + '/run', { env: 'fixed' })
    const runs = await finished(run.suite.run)
    assert.deepEqual(
      runs.map((r) => [r.test.id, r.draft, r.published, r.status, r.suite!.size]),
      [
        [draft.id, true, undefined, 'Passed', 2],
        [search.id, undefined, 1, 'Passed', 2],
      ],
    )
    await api('suites/' + drafts.id, undefined, 'DELETE')
    // Archived tests, duplicates, unknown tests and blank names are refused.
    await api('tests/' + draft.id + '/archive', {})
    const archived = await call('suites/' + suite.id, { name: 'x', tests: [draft.id] })
    assert.equal(archived.status, 400)
    assert.match(archived.body.message, /Restore Draft only before adding it/)
    const twice = await call('suites', { name: 'x', tests: [search.id, search.id] })
    assert.match(twice.body.message, /each test once/)
    const unknown = await call('suites', { name: 'x', tests: ['nope'] })
    assert.match(unknown.body.message, /no longer exists/)
    const unnamed = await call('suites', { name: ' ', tests: [] })
    assert.match(unnamed.body.message, /Enter a suite name/)
    assert.deepEqual(
      (await state()).suites.map((s) => s.id),
      [suite.id],
    )
  })

  let staging: Summary[], fixed: Summary[]
  await t.test('a suite runs on each environment as one grouped result', async () => {
    const a = await api('suites/' + suite.id + '/run', { env: 'demo' })
    const b = await api('suites/' + suite.id + '/run', { env: 'fixed' })
    assert.notEqual(a.suite.run, b.suite.run)
    staging = await finished(a.suite.run)
    fixed = await finished(b.suite.run)
    for (const [runs, env] of [
      [staging, 'demo'],
      [fixed, 'fixed'],
    ] as const) {
      assert.deepEqual(
        runs.map((r) => [r.test.id, r.env.id, r.published, r.suite!.name, r.suite!.size]),
        [
          [basket.id, env, 1, 'Shop smoke', 2],
          [search.id, env, 1, 'Shop smoke', 2],
        ],
      )
    }
    // Staging rejects the basket request; the fixed shop accepts it.
    assert.deepEqual(
      staging.map((r) => r.status),
      ['Failed', 'Passed'],
    )
    assert.deepEqual(
      fixed.map((r) => r.status),
      ['Passed', 'Passed'],
    )
  })

  await t.test('a member with data-driven cases runs every included case', async () => {
    const fill = createStep({
      action: 'Fill',
      target: { by: 'label', value: 'Search products' },
      value: '',
    })
    const column = (type: 'text' | 'reference') => ({
      dataset: {
        id: 'terms-' + type,
        name: 'Terms',
        revision: 0,
        columns: [{ id: 'term', name: 'Term', type }],
        rows: ['Notebook', 'Pencil'].map((v) => ({
          id: v,
          label: v,
          cells: { term: { value: v } },
        })),
      },
      bindings: { [fill.id]: { columnId: 'term' } },
      splits: [],
      assignments: {},
    })
    const publish = async (name: string, type: 'text' | 'reference') => {
      const saved: Test = await api('tests', {
        schema: SCHEMA_VERSION,
        name,
        cases: column(type),
        steps: [createStep({ action: 'Open', target: '.', value: '' }), fill],
      })
      await api('tests/' + saved.id + '/publish', { version: saved.version, summary: 'Cases' })
      return saved
    }
    const terms = await publish('Search terms', 'text')
    const secrets = await publish('Search secrets', 'reference')
    const cased: Suite = await api('suites', { name: 'Cases', tests: [search.id, terms.id] })
    const run = await api('suites/' + cased.id + '/run', { env: 'fixed' })
    const runs = await finished(run.suite.run)
    assert.deepEqual(
      runs.map((r) => [r.suite!.position, r.test.name, r.caseInfo?.label, r.status]),
      [
        [0, 'Demo · Search the stationery shop', undefined, 'Passed'],
        [1, 'Search terms', 'Notebook', 'Passed'],
        [1, 'Search terms', 'Pencil', 'Passed'],
      ],
    )
    // Nothing is queued unless every member can run: the referenced variables are missing.
    const before = (await state()).runs.length
    await api('suites/' + cased.id, { name: 'Cases', tests: [terms.id, secrets.id] })
    const refused = await call('suites/' + cased.id + '/run', { env: 'fixed' })
    assert.equal(refused.status, 400)
    assert.match(refused.body.message, /^Search secrets: Missing environment variables/)
    assert.equal((await state()).runs.length, before)
  })

  await t.test('archiving or deleting a test takes it out of its suites', async () => {
    const other: Suite = await api('suites', { name: 'Basket', tests: [empty.id, basket.id] })
    await api('tests/' + empty.id + '/archive', {})
    assert.deepEqual((await state()).suites.find((s) => s.id === other.id)!.tests, [basket.id])
    // Restoring does not add it back.
    await api('tests/' + empty.id + '/restore', {})
    assert.deepEqual((await state()).suites.find((s) => s.id === other.id)!.tests, [basket.id])
    await api('tests/' + basket.id + '/archive', {})
    await api('tests/' + basket.id + '/delete', { confirm: basket.name })
    const after = await state()
    assert.deepEqual(after.suites.find((s) => s.id === suite.id)!.tests, [search.id])
    assert.deepEqual(after.suites.find((s) => s.id === other.id)!.tests, [])
    // The deleted test no longer runs with its suite, and earlier suite results remain.
    const next = await api('suites/' + suite.id + '/run', { env: 'fixed' })
    assert.deepEqual(
      (await finished(next.suite.run)).map((r) => r.test.id),
      [search.id],
    )
    for (const r of [...staging, ...fixed])
      assert.ok(after.runs.some((x) => x.id === r.id && x.suite?.run === r.suite!.run))
    const none = await call('suites/' + other.id + '/run', { env: 'demo' })
    assert.match(none.body.message, /has no tests/)
  })

  await t.test('deleting a suite keeps its reports', async () => {
    await api('suites/' + suite.id, undefined, 'DELETE')
    const after = await state()
    assert.ok(!after.suites.some((s) => s.id === suite.id))
    assert.ok(after.runs.some((r) => r.suite?.id === suite.id))
    assert.equal((await call('suites/' + suite.id + '/run', { env: 'demo' })).status, 400)
  })
})

test('test library tree: suites as folders, tests as files', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mellow-tree-'))
  const { app, origin } = await start(0, dir)
  const browser = await chromium.launch()
  t.after(async () => {
    await browser.close()
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const api = async (path: string, body?: unknown, method = body ? 'POST' : 'GET') => {
    const r = await fetch(origin + '/api/' + path, {
      method,
      headers: { 'x-mellow': '1', ...(body ? { 'content-type': 'application/json' } : {}) },
      body: JSON.stringify(body),
    })
    const json = (await r.json()) as any
    assert.equal(r.status, 200, JSON.stringify(json))
    return json
  }
  const state = async () =>
    (await api('state')) as { tests: Test[]; runs: Summary[]; suites: Suite[] }
  const { tests } = await state()
  const id = (name: string) => tests.find((x) => x.name === name)!.id
  const search = id('Demo · Search the stationery shop')
  const basket = id('Demo · Add a notebook to the basket')
  const smoke: Suite = await api('suites', { name: 'Checkout Smoke', tests: [search, basket] })
  const nightly: Suite = await api('suites', { name: 'Nightly', tests: [search] })

  const p = await browser.newPage()
  p.setDefaultTimeout(7500)
  const errors: string[] = []
  p.on('pageerror', (e) => errors.push(e.message))
  const btn = (name: string) => p.getByRole('button', { name, exact: true })
  const folder = (name: string) => p.locator('.folder-row').filter({ hasText: name })
  const rows = (name: string) => p.locator('.test-row').filter({ hasText: name })
  await p.goto(origin)
  // Suites list first as open folders; tests in no suite are standalone files at the root.
  await folder('Checkout Smoke').waitFor()
  await p.getByText('Standalone tests').waitFor()
  assert.equal(await rows('Demo · Search the stationery shop').count(), 2)
  assert.equal(await rows('Demo · Check the empty basket').count(), 1)
  // A test in several suites says so, naming the others.
  const shared = rows('Demo · Search the stationery shop').first().locator('.pill.shared')
  assert.equal(await shared.textContent(), ' 2 suites')
  assert.equal(await shared.getAttribute('title'), 'Also in Nightly')
  assert.deepEqual(
    await p.locator('.test-row.nested .order').allTextContents(),
    ['01', '02', '01'],
  )
  // New Test's menu offers New Suite; the arrow keys open and move through it.
  await btn('More create options').press('ArrowDown')
  await p.getByRole('menuitem', { name: 'New Suite' }).waitFor()
  await p.keyboard.press('Escape')
  await p.getByRole('menu').waitFor({ state: 'detached' })
  await btn('More create options').click()
  await p.getByRole('menuitem', { name: 'New Suite' }).click()
  await p.getByRole('dialog', { name: 'New Suite' }).getByLabel('Suite name').waitFor()
  await p.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click()
  await p.getByRole('dialog').waitFor({ state: 'detached' })
  // The chevron collapses and expands a folder inline.
  await btn('Collapse Checkout Smoke').click()
  assert.equal(await rows('Demo · Add a notebook to the basket').count(), 0)
  await btn('Expand Checkout Smoke').click()
  await rows('Demo · Add a notebook to the basket').waitFor()
  // Searching expands the folders that hold matching tests.
  await btn('Collapse Checkout Smoke').click()
  await p.getByLabel('Search tests').fill('notebook')
  await rows('Demo · Add a notebook to the basket').waitFor()
  await folder('Nightly').waitFor({ state: 'detached' })
  await btn('Clear').click()
  await folder('Nightly').waitFor()
  await btn('Expand Checkout Smoke').click()

  // The folder name opens the suite with a breadcrumb; its tests open in the editor.
  await btn('Checkout Smoke').click()
  await p.getByRole('navigation', { name: 'Breadcrumb' }).getByText('Checkout Smoke').waitFor()
  await folder('Nightly').waitFor({ state: 'detached' })
  // Keyboard reorder moves a test within the suite.
  await p.getByLabel('Reorder Demo · Add a notebook to the basket in Checkout Smoke').press('ArrowUp')
  await p.getByText('Demo · Add a notebook to the basket moved to position 1 in Checkout Smoke').waitFor()
  assert.deepEqual((await state()).suites.find((s) => s.id === smoke.id)!.tests, [basket, search])
  // Create a brand-new draft test inside the suite: it is added and opens in the editor.
  await btn('Add test to Checkout Smoke…').click()
  await p.getByLabel('Find or name a test for Checkout Smoke').fill('Coupon code')
  await btn('New Test “Coupon code”').click()
  await p.getByText('Unpublished draft').waitFor()
  assert.equal(await p.getByLabel('Test name').inputValue(), 'Coupon code')
  const coupon = (await state()).tests.find((x) => x.name === 'Coupon code')!
  assert.equal(coupon.published, undefined)
  assert.deepEqual((await state()).suites.find((s) => s.id === smoke.id)!.tests, [
    basket,
    search,
    coupon.id,
  ])
  await p.locator('aside').getByRole('button', { name: /^Tests/ }).click()
  await btn('Test library').click()
  await rows('Coupon code').locator('.pill.draft').waitFor()
  // Remove from a suite unlinks it: the test stays in the library at the root.
  await rows('Coupon code').getByTitle('Remove from suite').click()
  await p.getByText('Coupon code removed from Checkout Smoke').waitFor()
  await p.locator('.tree-divider + .test-row, .tree-divider ~ .test-row').filter({ hasText: 'Coupon code' }).waitFor()
  // Drag a standalone test onto a folder to add it.
  await rows('Demo · Check the empty basket').dragTo(folder('Nightly'))
  await p.getByText('Demo · Check the empty basket added to Nightly').waitFor()
  assert.deepEqual((await state()).suites.find((s) => s.id === nightly.id)!.tests, [
    search,
    id('Demo · Check the empty basket'),
  ])
  // Add an existing test from the inline add row.
  await btn('Add test to Nightly…').click()
  await p.getByLabel('Find or name a test for Nightly').fill('Coupon')
  await p.getByRole('list', { name: 'Tests to add to Nightly' }).getByRole('button').click()
  await p.getByText('Coupon code added to Nightly').waitFor()
  // The archive view lists archived tests flat, without suites.
  await btn('Archived (0)').click()
  await p.getByText('No archived tests found').waitFor()
  assert.equal(await p.locator('.folder-row').count(), 0)
  await btn('Archived (0)').click()
  // Deleting a suite keeps its tests.
  await folder('Nightly').getByTitle('Delete suite').click()
  await p.getByRole('dialog').getByRole('button', { name: 'Delete suite' }).click()
  await folder('Nightly').waitFor({ state: 'detached' })
  await rows('Coupon code').waitFor()
  assert.deepEqual(errors, [])
})
