import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
  const search = await named('Search the stationery shop')
  const basket = await named('Add a notebook to the basket')
  const empty = await named('Check the empty basket')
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
  await t.test('create, rename and reorder a suite of published tests', async () => {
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

  await t.test('only distinct, active, published tests can be members', async () => {
    const draft: Test = await api('tests', {
      schema: SCHEMA_VERSION,
      name: 'Draft only',
      steps: [createStep({ action: 'Open', target: '.', value: '' })],
    })
    const refused = await call('suites/' + suite.id, { name: 'x', tests: [draft.id] })
    assert.equal(refused.status, 400)
    assert.match(refused.body.message, /Publish Draft only before adding it/)
    const twice = await call('suites', { name: 'x', tests: [search.id, search.id] })
    assert.match(twice.body.message, /each test once/)
    const unknown = await call('suites', { name: 'x', tests: ['nope'] })
    assert.match(unknown.body.message, /no longer exists/)
    const unnamed = await call('suites', { name: ' ', tests: [] })
    assert.match(unnamed.body.message, /Enter a suite name/)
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
        [0, 'Search the stationery shop', undefined, 'Passed'],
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
