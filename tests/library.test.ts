import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { start } from '../server/index.ts'
import {
  SCHEMA_VERSION,
  copySteps,
  createStep,
  organise,
  type Step,
  type Test,
} from '../src/definition.ts'
import { filterTests, facets, lastResult, noFilters, type Filters } from '../src/filters.ts'
import type { Summary } from '../src/model.ts'

const make = (id: string, name: string, extra: Partial<Test> = {}): Test => ({
  schema: SCHEMA_VERSION,
  id,
  name,
  version: 1,
  updated: 0,
  steps: [createStep({ action: 'Open', target: '.', value: '' })],
  ...extra,
})
const ran = (t: Test, status: Summary['status'], env = 'demo', version = t.version) =>
  ({
    id: t.id + status + env + version,
    test: { schema: SCHEMA_VERSION, id: t.id, name: t.name, version, updated: 0 },
    env: { id: env, name: env, url: 'http://x/' },
    status,
    created: 0,
    duration: 0,
  }) as Summary

test('folder and tags are validated and normalised', () => {
  assert.deepEqual(organise({ folder: ' Checkout ', tags: [' smoke', 'smoke', ' ', 'api'] }), {
    folder: 'Checkout',
    tags: ['smoke', 'api'],
  })
  assert.deepEqual(organise({ folder: '  ', tags: [] }), {})
  assert.throws(() => organise({ tags: ['x'.repeat(41)] }))
})

test('copied steps get new IDs and keep their fields', () => {
  const steps: Step[] = [
    createStep({ action: 'Open', target: '.', value: '' }),
    createStep({ action: 'Fill', target: { by: 'label', value: 'Search' }, value: 'Notebook' }),
  ]
  const copy = copySteps(steps)
  assert.deepEqual(
    copy.map(({ id: _, ...s }) => s),
    steps.map(({ id: _, ...s }) => s),
  )
  for (const [i, s] of copy.entries()) assert.notEqual(s.id, steps[i].id)
})

test('search, folder, tag and last result filters combine', () => {
  const a = make('a', 'Checkout basket', { folder: 'Shop', tags: ['smoke', 'basket'] })
  const b = make('b', 'Checkout payment', { folder: 'Shop', tags: ['smoke'] })
  const c = make('c', 'Login', { folder: 'Account', tags: ['smoke'] })
  const d = make('d', 'Old checkout', { folder: 'Shop', tags: ['smoke'], archived: 1 })
  const e = make('e', 'Checkout edited', { folder: 'Shop', version: 2 })
  const tests = [a, b, c, d, e]
  // Newest first: a's latest run was cancelled, so its last result is the earlier failure.
  const runs = [
    ran(a, 'Cancelled'),
    ran(a, 'Failed'),
    ran(b, 'Passed'),
    ran(c, 'Failed', 'fixed'),
    ran(e, 'Passed', 'demo', 1),
  ]
  const pick = (f: Partial<Filters>, env = 'demo') =>
    filterTests(tests, runs, env, { ...noFilters, ...f }).map((t) => t.id)
  assert.equal(lastResult(a, runs, 'demo'), 'Failed')
  // A result for an earlier revision does not count for the edited test.
  assert.equal(lastResult(e, runs, 'demo'), 'Never run')
  assert.deepEqual(pick({}), ['a', 'b', 'c', 'e'])
  assert.deepEqual(pick({ search: 'CHECKOUT' }), ['a', 'b', 'e'])
  assert.deepEqual(pick({ search: 'checkout', folder: 'Shop', tag: 'smoke' }), ['a', 'b'])
  assert.deepEqual(pick({ folder: 'Shop', tag: 'smoke', result: 'Passed' }), ['b'])
  assert.deepEqual(pick({ tag: 'smoke', result: 'Failed' }), ['a'])
  assert.deepEqual(pick({ tag: 'smoke', result: 'Failed' }, 'fixed'), ['c'])
  assert.deepEqual(pick({ result: 'Never run' }), ['c', 'e'])
  // Archived tests are hidden by default and shown only in the archive view.
  assert.deepEqual(pick({ archived: true }), ['d'])
  assert.deepEqual(pick({ archived: true, tag: 'basket' }), [])
  assert.deepEqual(facets(tests), { folders: ['Account', 'Shop'], tags: ['basket', 'smoke'] })
})

test('library lifecycle and saved filters', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mellow-library-'))
  let { app, origin } = await start(0, dir)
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
  const api = async (path: string, body?: unknown) => {
    const r = await call(path, body)
    assert.equal(r.status, 200, JSON.stringify(r.body))
    return r.body
  }
  const stored = async (id: string) =>
    (await api('state')).tests.find((t: Test) => t.id === id) as Test | undefined
  const finished = async (run: string) => {
    for (let i = 0; i < 100; i++) {
      const { status } = await api('runs/' + run + '/index')
      if (!['Queued', 'Running', 'Paused'].includes(status)) return status
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
  }
  const steps = [
    { action: 'Open', target: '.', value: '' },
    { action: 'Check visible', target: 'Linen notebook', value: '' },
  ]
  const base: Test = await api('tests', { name: 'Notebook', steps, folder: 'Shop', tags: ['a'] })
  assert.equal(base.folder, 'Shop')

  await t.test('assign folder and tags without a new revision', async () => {
    const t = await api('tests/' + base.id + '/organise', { folder: ' Shop ', tags: ['smoke', ''] })
    assert.deepEqual([t.folder, t.tags, t.version], ['Shop', ['smoke'], base.version])
    const cleared = await api('tests/' + base.id + '/organise', { folder: '', tags: [] })
    assert.deepEqual([cleared.folder, cleared.tags], [undefined, undefined])
    await api('tests/' + base.id + '/organise', { folder: 'Shop', tags: ['smoke'] })
    // Editor saves keep the library fields the editor does not send.
    const edited = await api('tests', { ...(await stored(base.id)), folder: 'Elsewhere' })
    assert.deepEqual([edited.folder, edited.tags], ['Shop', ['smoke']])
  })

  await t.test('rename bumps the revision and detects stale edits', async () => {
    const t = (await stored(base.id))!
    const renamed = await api('tests/' + t.id + '/rename', { name: 'Notebook basket' })
    assert.deepEqual([renamed.name, renamed.version], ['Notebook basket', t.version + 1])
    const stale = await call('tests/' + t.id + '/rename', { name: 'Other', version: t.version })
    assert.equal(stale.status, 400)
    assert.equal((await call('tests/' + t.id + '/rename', { name: ' ' })).status, 400)
  })

  await t.test('duplicate creates an independent copy with new step IDs', async () => {
    const original = (await stored(base.id))!
    const copy: Test = await api('tests/' + base.id + '/duplicate', {})
    assert.notEqual(copy.id, original.id)
    assert.equal(copy.name, 'Notebook basket copy')
    assert.equal(copy.version, 1)
    assert.deepEqual([copy.folder, copy.tags], ['Shop', ['smoke']])
    assert.equal(copy.steps.length, original.steps.length)
    const ids = new Set(original.steps.map((s) => s.id))
    assert.ok(copy.steps.every((s) => !ids.has(s.id)))
    // Editing the copy leaves the original untouched.
    await api('tests', { ...copy, steps: copy.steps.slice(0, 1) })
    assert.deepEqual(await stored(base.id), original)
    await api('tests/' + copy.id + '/archive', {})
    await api('tests/' + copy.id + '/delete', { confirm: copy.name })
  })

  await t.test('archive hides from runs until restored', async () => {
    const archived: Test = await api('tests/' + base.id + '/archive', {})
    assert.equal(typeof archived.archived, 'number')
    const blocked = await call('runs', { test: base.id, env: 'demo' })
    assert.equal(blocked.status, 400)
    assert.match(blocked.body.message, /Restore/)
    const restored = await api('tests/' + base.id + '/restore', {})
    assert.equal(restored.archived, undefined)
    assert.equal((await stored(base.id))!.archived, undefined)
  })

  await t.test('permanent delete is confirmed and keeps reports', async () => {
    const t = (await stored(base.id))!
    const run = await api('runs', { test: t.id, env: 'demo' })
    assert.equal(await finished(run.id), 'Passed')
    // A queued run of the test is cancelled when it is deleted.
    const other = (await api('state')).tests.find((x: Test) => x.name === 'Demo · Check the empty basket')
    const busy = await api('runs', { test: other.id, env: 'demo' })
    await api('runs/' + busy.id + '/pause', {})
    const queued = await api('runs', { test: t.id, env: 'demo' })
    // The generic delete route and an unconfirmed delete are refused.
    assert.equal((await call('test/' + t.id, undefined, 'DELETE')).status, 400)
    assert.equal((await call('tests/' + t.id + '/delete', {})).status, 400)
    assert.equal((await call('tests/' + t.id + '/delete', { confirm: 'Notebook' })).status, 400)
    assert.ok(await stored(t.id))
    await api('tests/' + t.id + '/delete', { confirm: t.name })
    assert.equal(await stored(t.id), undefined)
    const cancelled = await api('runs/' + queued.id)
    assert.deepEqual([cancelled.status, cancelled.error], ['Cancelled', 'Test deleted'])
    await api('runs/' + busy.id + '/stop', {})
    // Its existing report remains viewable, but it no longer runs.
    const report = await api('runs/' + run.id + '/index')
    assert.equal(report.status, 'Passed')
    assert.equal(report.test.name, t.name)
    assert.equal((await api('runs/' + run.id + '/steps/0')).requests.length > 0, true)
    for (const body of [{ parent: run.id }, { parent: run.id, env: 'fixed' }, { test: t.id }]) {
      const r = await call('runs', { env: 'demo', ...body })
      assert.equal(r.status, 400)
      assert.match(r.body.message, /deleted/)
    }
  })

  await t.test('filters persist across restarts', async () => {
    assert.deepEqual(await api('library'), noFilters)
    const saved: Filters = {
      search: 'note',
      folder: 'Shop',
      tag: 'smoke',
      result: 'Failed',
      archived: false,
    }
    await api('library', saved)
    assert.equal((await call('library', { ...saved, result: 'Maybe' })).status, 400)
    await app.close()
    ;({ app, origin } = await start(0, dir))
    assert.deepEqual(await api('library'), saved)
    await api('library', noFilters)
  })

  await t.test('library dashboard', async (t) => {
    const browser = await chromium.launch()
    t.after(() => browser.close())
    const p = await browser.newPage()
    p.setDefaultTimeout(7500)
    const errors: string[] = []
    p.on('pageerror', (e) => errors.push(e.message))
    const btn = (name: string) => p.getByRole('button', { name, exact: true })
    const row = (name: string) => p.locator('.tr').filter({ hasText: name })
    await p.goto(origin)
    await row('Add a notebook').getByTitle('Folder and tags').click()
    await p.getByLabel('Folder', { exact: true }).fill('Shop')
    await p.getByLabel('Tags', { exact: true }).fill('smoke, basket')
    await btn('Save').click()
    await row('Add a notebook').getByText('#basket').waitFor()
    await row('Demo · Search the stationery shop').getByTitle('Rename').click()
    await p.getByLabel('New name').fill('Catalogue search')
    await btn('Save').click()
    await row('Catalogue search').waitFor()
    // Filters combine and survive a reload.
    await p.getByLabel('Filter by folder').selectOption('Shop')
    await p.getByLabel('Filter by tag').selectOption('basket')
    await p.getByLabel('Filter by last result').selectOption('Never run')
    await p.getByLabel('Search tests').fill('notebook')
    await row('Add a notebook').waitFor()
    await row('Catalogue search').waitFor({ state: 'detached' })
    await btn('Run filtered (1)').waitFor()
    await p.waitForResponse(
      (r) => r.url().endsWith('/api/library') && r.request().method() === 'POST',
    )
    await p.reload()
    await row('Add a notebook').waitFor()
    assert.equal(await p.getByLabel('Search tests').inputValue(), 'notebook')
    assert.equal(await p.getByLabel('Filter by last result').inputValue(), 'Never run')
    assert.equal(await row('Catalogue search').count(), 0)
    await p.getByLabel('Filter by last result').selectOption('Passed')
    await p.getByText('No tests found').waitFor()
    await btn('Clear').click()
    await row('Catalogue search').waitFor()
    // Duplicate, archive, restore and delete with typed confirmation.
    await row('Catalogue search').getByTitle('Duplicate').click()
    await row('Catalogue search copy').waitFor()
    await row('Catalogue search copy').getByTitle('Archive').click()
    await row('Catalogue search copy').waitFor({ state: 'detached' })
    await btn('Archived (1)').click()
    await row('Catalogue search copy').getByTitle('Restore').waitFor()
    await row('Catalogue search copy').getByTitle('Delete permanently').click()
    const remove = p.getByRole('dialog').getByRole('button', { name: 'Delete permanently' })
    assert.equal(await remove.isDisabled(), true)
    await p.getByLabel('Confirm test name').fill('Catalogue search')
    assert.equal(await remove.isDisabled(), true)
    await p.getByLabel('Confirm test name').fill('Catalogue search copy')
    await remove.click()
    await p.getByText('No archived tests found').waitFor()
    await btn('Archived (0)').click()
    await row('Catalogue search').waitFor()
    assert.deepEqual(errors, [])
  })
})
