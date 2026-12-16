import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { chromium } from 'playwright'
import { start } from '../server/index.ts'
import {
  SCHEMA_VERSION,
  createStep,
  isPageAction,
  type Step,
  type Test,
} from '../src/definition.ts'
import { lastResult } from '../src/filters.ts'
import { diffSteps, diffTests, ranLabel, type Listed, type Version } from '../src/publishing.ts'
import type { Run, Summary } from '../src/model.ts'

const s = (id: string, target: string, action: Step['action'] = 'Click', value = ''): Step =>
  isPageAction(action)
    ? ({ id, action, target, value } as Step)
    : ({ id, action, target: { by: 'any', value: target }, value } as Step)

test('step diff matches by stable ID: added, removed, changed and moved', () => {
  const from = [s('a', '.', 'Open'), s('b', 'Search'), s('c', 'Basket'), s('d', 'Pay')]
  const to = [s('a', '.', 'Open'), s('x', 'New'), s('c', 'Basket'), s('b', 'Find'), s('e', 'Done')]
  const diff = diffSteps(from, to)
  const view = diff.map((c) => [
    c.id,
    c.added ? 'added' : c.removed ? 'removed' : '',
    c.changed.join(),
    c.moved ? 'moved' : '',
  ])
  assert.deepEqual(view, [
    ['a', '', '', ''],
    ['x', 'added', '', ''],
    ['c', '', '', ''],
    // Removed steps appear where they were, after their previous neighbour.
    ['d', 'removed', '', ''],
    ['b', '', 'target', 'moved'],
    ['e', 'added', '', ''],
  ])
  assert.deepEqual(
    diff.map((c) => [c.was, c.at]),
    [
      [1, 1],
      [undefined, 2],
      [3, 3],
      [4, undefined],
      [2, 4],
      [undefined, 5],
    ],
  )
  // One insertion does not mark the following steps as moved.
  const inserted = diffSteps(from, [from[0], s('n', 'Inserted'), ...from.slice(1)])
  assert.deepEqual(
    inserted.filter((c) => c.moved || c.added).map((c) => c.id),
    ['n'],
  )
  const t = diffTests(
    { schema: SCHEMA_VERSION, name: 'Basket', steps: from },
    { schema: SCHEMA_VERSION, name: 'Basket v2', steps: to },
  )
  assert.deepEqual(
    [t.name, t.added, t.removed, t.changed, t.moved],
    [{ from: 'Basket', to: 'Basket v2' }, 2, 1, 1, 1],
  )
  const same = diffTests(
    { schema: SCHEMA_VERSION, name: 'x', steps: from },
    { schema: SCHEMA_VERSION, name: 'x', steps: from },
  )
  assert.deepEqual([same.added, same.removed, same.changed, same.moved], [0, 0, 0, 0])
})

test('run labels and last result follow the published version', () => {
  const t: Test = {
    schema: SCHEMA_VERSION,
    id: 't',
    name: 'T',
    version: 5,
    updated: 0,
    published: 2,
    base: 2,
    steps: [createStep({ action: 'Open', target: '.', value: '' })],
  }
  const ran = (extra: Partial<Summary>, status: Summary['status'] = 'Passed') =>
    ({
      id: Math.random().toString(),
      test: { schema: SCHEMA_VERSION, id: 't', name: 'T', version: 3, updated: 0, base: 2 },
      env: { id: 'demo', name: 'Demo', url: 'http://x/' },
      status,
      created: 0,
      duration: 0,
      ...extra,
    }) as Summary
  // A draft run and a run of an older version are not results of the current version.
  assert.equal(lastResult(t, [ran({ draft: true }), ran({ published: 1 })], 'demo'), 'Never run')
  assert.equal(
    lastResult(t, [ran({ draft: true }), ran({ published: 2 }, 'Failed')], 'demo'),
    'Failed',
  )
  assert.equal(ranLabel(ran({ published: 2 })), 'v2')
  assert.equal(ranLabel(ran({ draft: true })), 'Draft from v2')
  assert.equal(ranLabel(ran({})), 'rev 3')
})

test('drafts, immutable versions and concurrent edits', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mellow-publish-'))
  const { app, origin } = await start(0, dir)
  t.after(async () => {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const call = async (path: string, body?: unknown) => {
    const r = await fetch(origin + '/api/' + path, {
      method: body ? 'POST' : 'GET',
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
  const listed = async (id: string) =>
    (await api('state')).tests.find((x: Test) => x.id === id) as Listed
  const finished = async (run: string) => {
    for (let i = 0; i < 100; i++) {
      const { status } = await api('runs/' + run + '/index')
      if (!['Queued', 'Running', 'Paused'].includes(status)) return status
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
  }
  const open = createStep({ action: 'Open', target: '.', value: '' })
  const check = createStep({
    action: 'Check visible',
    target: { by: 'text', value: 'Linen notebook' },
    value: '',
  })
  const draft: Test = await api('tests', {
    schema: SCHEMA_VERSION,
    name: 'Notebook',
    steps: [open, check],
  })
  let id = draft.id

  await t.test('built-in examples start as published v1', async () => {
    const tests: Listed[] = (await api('state')).tests
    assert.ok(tests.filter((x) => x.id !== id).every((x) => x.published === 1 && !x.changed))
  })

  await t.test('a new test is an unpublished draft and runs as a draft', async () => {
    const x = await listed(id)
    assert.deepEqual([x.published, x.changed], [undefined, true])
    assert.deepEqual(await api('tests/' + id + '/versions'), [])
    const run = await api('runs', { test: id, env: 'demo' })
    assert.deepEqual([run.draft, run.published], [true, undefined])
    assert.equal(await finished(run.id), 'Passed')
  })

  await t.test('publishing requires a change summary and creates v1', async () => {
    const x = await listed(id)
    for (const summary of ['', '   ']) {
      const r = await call('tests/' + id + '/publish', { summary, version: x.version })
      assert.equal(r.status, 400)
      assert.match(r.body.message, /Describe what changed/)
    }
    const r = await api('tests/' + id + '/publish', { summary: 'First', version: x.version })
    assert.deepEqual([r.version.number, r.version.summary, r.version.steps], [1, 'First', 2])
    assert.deepEqual([r.test.published, r.test.base, r.test.changed], [1, 1, false])
    // Publishing an unchanged draft is refused rather than creating an empty version.
    const again = await call('tests/' + id + '/publish', {
      summary: 'Again',
      version: x.version,
      base: 1,
    })
    assert.equal(again.status, 400)
    assert.match(again.body.message, /Nothing to publish/)
  })

  await t.test('editing changes the draft, never the published version', async () => {
    const v1: Version = await api('tests/' + id + '/versions/1')
    const x = await listed(id)
    const edited = await api('tests', {
      ...x,
      steps: [open, { ...check, target: { by: 'text', value: 'Missing product' } }],
    })
    assert.equal(edited.version, x.version + 1)
    assert.deepEqual([edited.published, edited.base], [1, 1])
    assert.equal((await listed(id)).changed, true)
    assert.deepEqual(await api('tests/' + id + '/versions/1'), v1)
    // The versions table itself refuses updates and replacements.
    const db = new DatabaseSync(join(dir, 'workspace.sqlite'))
    try {
      assert.throws(() => db.exec("UPDATE versions SET data='{}'"), /cannot be changed/)
      assert.throws(
        () => db.prepare('INSERT INTO versions VALUES(?,?,?)').run(id, 1, '{}'),
        /UNIQUE|PRIMARY/,
      )
    } finally {
      db.close()
    }
  })

  await t.test('runs record the version they executed', async () => {
    // Run defaults to the latest published version, even while the draft differs.
    const published = await api('runs', { test: id, env: 'demo' })
    assert.deepEqual([published.published, published.draft], [1, undefined])
    assert.deepEqual(published.test.steps[1].target, { by: 'text', value: 'Linen notebook' })
    assert.equal(await finished(published.id), 'Passed')
    // The draft runs only when asked, and says so.
    const drafted = await api('runs', { test: id, env: 'demo', draft: true })
    assert.deepEqual([drafted.draft, drafted.published], [true, undefined])
    assert.deepEqual(drafted.test.steps[1].target, { by: 'text', value: 'Missing product' })
    assert.equal(await finished(drafted.id), 'Failed')
    // Reruns repeat what the original executed, and summaries carry the version.
    const rerun = await api('runs', { parent: published.id })
    assert.equal(rerun.published, 1)
    assert.equal(await finished(rerun.id), 'Passed')
    const summary = (await api('state')).runs.find((r: Summary) => r.id === drafted.id)
    assert.deepEqual([summary.draft, summary.test.base], [true, 1])
  })

  await t.test('discarding the draft restores the latest version', async () => {
    const x = await listed(id)
    const reverted = await api('tests/' + id + '/revert', { version: x.version })
    assert.deepEqual(reverted.steps[1].target, { by: 'text', value: 'Linen notebook' })
    assert.deepEqual([reverted.version, reverted.changed], [x.version + 1, false])
  })

  await t.test('stale drafts are refused, never overwriting a version', async () => {
    // Two editors open the same draft based on v1.
    const a = await listed(id)
    const b = { ...a }
    // B edits and publishes v2.
    const saved = await api('tests', { ...b, name: 'Notebook B' })
    await api('tests/' + id + '/publish', { summary: 'B', version: saved.version, base: 1 })
    // A's autosave and publish are both refused as conflicts.
    const autosave = await call('tests', { ...a, name: 'Notebook A' })
    assert.equal(autosave.status, 409)
    assert.equal(autosave.body.conflict.kind, 'draft')
    const stale = await call('tests/' + id + '/publish', {
      summary: 'A',
      version: a.version,
      base: 1,
    })
    assert.equal(stale.status, 409)
    assert.equal(stale.body.conflict.kind, 'draft')
    // A saves their draft as a separate copy; the original and its versions are untouched.
    const copy = await api('tests/' + id + '/copy', { ...a, name: 'Notebook A' })
    assert.notEqual(copy.id, id)
    assert.deepEqual([copy.name, copy.published, copy.version], ['Notebook A copy', undefined, 1])
    assert.ok(copy.steps.every((x: Step) => !a.steps.some((y) => y.id === x.id)))
    assert.equal((await listed(id)).name, 'Notebook B')
    assert.equal((await api('tests/' + id + '/versions')).length, 2)
  })

  await t.test('a version published elsewhere makes the base stale', async () => {
    // Simulate v3 arriving from another tester (e.g. sync) while the local draft is based on v2.
    const x = await listed(id)
    const v2: Version = await api('tests/' + id + '/versions/2')
    const v3 = { ...v2, number: 3, summary: 'Remote', base: 2, steps: [open] }
    const db = new DatabaseSync(join(dir, 'workspace.sqlite'))
    db.prepare('INSERT INTO versions VALUES(?,?,?)').run(id, 3, JSON.stringify(v3))
    db.close()
    const local = await api('tests', { ...x, steps: [...x.steps, s('extra', 'Basket')] })
    const stale = await call('tests/' + id + '/publish', {
      summary: 'Local',
      version: local.version,
      base: local.base,
    })
    assert.equal(stale.status, 409)
    assert.deepEqual(stale.body.conflict, { kind: 'stale', latest: 3, base: 2 })
    assert.match(stale.body.message, /Version 3 was published/)
    // The step diff against the latest version shows what the draft would change.
    const latest: Version = await api('tests/' + id + '/versions/3')
    const diff = diffTests(latest, local)
    assert.deepEqual([diff.added, diff.removed], [2, 0])
    // Publishing on top of the reviewed latest version adds v4; v3 is kept as it was.
    const r = await api('tests/' + id + '/publish', {
      summary: 'Local on top of remote',
      version: local.version,
      base: 3,
    })
    assert.deepEqual([r.version.number, r.version.base], [4, 2])
    assert.deepEqual((await api('tests/' + id + '/versions/3')).steps, [open])
    assert.deepEqual(
      (await api('tests/' + id + '/versions')).map((v: Version) => v.number),
      [4, 3, 2, 1],
    )
  })

  await t.test('a draft rerun is refused once its redacted steps changed', async () => {
    // An ordinary query is redacted from the run's snapshot; a rerun restores it from the draft.
    const query = createStep({ action: 'Open', target: '?ref=first', value: '' })
    const t1: Test = await api('tests', { schema: SCHEMA_VERSION, name: 'Ref', steps: [query] })
    const run = await api('runs', { test: t1.id, env: 'demo' })
    assert.equal(run.test.steps[0].target, '?[redacted]')
    assert.equal(await finished(run.id), 'Passed')
    const same = await api('runs', { parent: run.id })
    assert.equal(await finished(same.id), 'Passed')
    // After an edit the draft no longer holds the values that ran: no rerun of other values.
    await api('tests', { ...t1, steps: [{ ...query, target: '?ref=second' }] })
    const changed = await call('runs', { parent: run.id })
    assert.equal(changed.status, 400)
    assert.match(changed.body.message, /draft has changed since\. Run the current draft instead/)
  })

  await t.test(
    'reruns restore the steps redaction changed, not those showing the placeholder',
    async () => {
      // Redaction drops this query without inserting the placeholder; the other step's text is
      // the placeholder itself, unchanged by redaction. Disabled steps keep the run short.
      const dropped = createStep({
        action: 'Check text',
        target: { by: 'text', value: 'Open app' },
        value: 'myapp://open?code=first',
      })
      const literal = createStep({
        action: 'Check text',
        target: { by: 'text', value: 'Shown' },
        value: '[redacted]',
      })
      const steps = [open, { ...dropped, disabled: true }, { ...literal, disabled: true }]
      const t1: Test = await api('tests', { schema: SCHEMA_VERSION, name: 'Mixed', steps })
      const run = await api('runs', { test: t1.id, env: 'demo' })
      assert.equal(await finished(run.id), 'Passed')
      const saved = (await api('runs/' + run.id)) as Run
      assert.equal(saved.test.steps[1].value, 'myapp://open')
      assert.deepEqual(saved.redactedSteps, [dropped.id])
      // An unrelated edit leaves the placeholder step as it ran: not a reason to refuse.
      const onlyLiteral = await api('tests', {
        schema: SCHEMA_VERSION,
        name: 'Literal',
        steps: [open, { ...literal, disabled: true }],
      })
      const plain = await api('runs', { test: onlyLiteral.id, env: 'demo' })
      assert.equal(await finished(plain.id), 'Passed')
      await api('tests', { ...onlyLiteral, name: 'Literal renamed' })
      assert.equal(await finished((await api('runs', { parent: plain.id })).id), 'Passed')
      // The step whose query was dropped cannot be restored once the draft changed.
      await api('tests', { ...t1, name: 'Mixed renamed' })
      const changed = await call('runs', { parent: run.id })
      assert.equal(changed.status, 400)
      assert.match(changed.body.message, /draft has changed since/)
    },
  )

  await t.test('editor autosaves, publishes and resolves conflicts', async (t) => {
    const browser = await chromium.launch()
    t.after(() => browser.close())
    const errors: string[] = []
    const page = async () => {
      const p = await browser.newPage()
      p.setDefaultTimeout(7500)
      p.on('pageerror', (e) => errors.push(e.message))
      await p.goto(origin)
      return p
    }
    const btn = (p: Awaited<ReturnType<typeof page>>, name: string) =>
      p.getByRole('button', { name, exact: true })
    const row = (p: Awaited<ReturnType<typeof page>>, name: string) =>
      p.locator('.tr').filter({ hasText: name })
    const library = (p: Awaited<ReturnType<typeof page>>) =>
      p.locator('aside').getByRole('button', { name: /^Tests/ })
    const p = await page()
    const name = 'Demo · Check the empty basket'
    const base = (await api('state')).tests.find((x: Test) => x.name === name)
    await row(p, name).getByText('v1', { exact: false }).waitFor()
    await row(p, name).getByText(name).click()
    await p.getByText('Published v1').waitFor()
    // Editing starts a draft that autosaves without an explicit save.
    await p.getByLabel('Target').nth(1).fill('header')
    await p.getByText('Draft saved').waitFor()
    await p.getByText('Draft based on v1').waitFor()
    assert.deepEqual((await listed(base.id)).steps[1].target, { by: 'css', value: 'header' })
    // Publish requires a summary and shows the step diff first.
    await btn(p, 'Publish').click()
    const dialog = p.getByRole('dialog', { name: 'Publish test' })
    await dialog.getByText('Publish v2').waitFor()
    await dialog.locator('.change.changed').filter({ hasText: 'Changed target' }).waitFor()
    await dialog.getByRole('button', { name: 'Publish', exact: true }).click()
    assert.equal(
      await dialog
        .getByLabel('Change summary')
        .evaluate((e) => (e as HTMLTextAreaElement).validity.valueMissing),
      true,
    )
    await dialog.getByLabel('Change summary').fill('Target the count badge')
    await dialog.getByRole('button', { name: 'Publish', exact: true }).click()
    await p.getByText('Published v2').first().waitFor()
    assert.equal((await listed(base.id)).published, 2)
    // Run draft is explicit and labelled in the report.
    await p.getByLabel('Target').nth(1).fill('#missing')
    await btn(p, 'Run draft').click()
    await p.locator('.reportTitle').waitFor()
    await p.getByText(/Draft from v2/).waitFor()

    // A second window publishes while the first still edits the old draft.
    await library(p).click()
    await row(p, name).getByText(name).click()
    await p.getByText('Draft based on v2').waitFor()
    const other = await listed(base.id)
    const saved = await api('tests', { ...other, name: name + ' (B)' })
    await api('tests/' + base.id + '/publish', { summary: 'B', version: saved.version, base: 2 })
    await p.getByLabel('Target').nth(1).fill('#basket-count')
    const conflict = p.getByRole('dialog', { name: 'Resolve conflict' })
    await conflict.getByText('Test changed elsewhere').waitFor()
    await conflict.getByText(/Nothing is overwritten/).waitFor()
    await conflict
      .getByLabel('Step differences')
      .getByText(/compared with v3/)
      .waitFor()
    await conflict.getByLabel('Compare with').selectOption('saved')
    await conflict.getByText('Name:').waitFor()
    await conflict.getByRole('button', { name: 'Save as copy' }).click()
    await p.getByText(/Saved as “Demo · Check the empty basket copy”/).waitFor()
    await p.getByText('Unpublished draft').waitFor()
    assert.equal(await p.getByLabel('Test name').inputValue(), name + ' copy')
    const copy = (await api('state')).tests.find((x: Test) => x.name === name + ' copy')
    assert.equal(copy.steps[1].target.value, '#basket-count')
    assert.equal((await listed(base.id)).name, name + ' (B)')

    // A stale base found when publishing offers review, copy or publishing on top.
    await library(p).click()
    await row(p, name + ' (B)')
      .getByText(name + ' (B)')
      .click()
    await p.getByLabel('Target').nth(1).fill('#count-total')
    await p.getByText('Draft saved').waitFor()
    const db = new DatabaseSync(join(dir, 'workspace.sqlite'))
    const v3 = await api('tests/' + base.id + '/versions/3')
    db.prepare('INSERT INTO versions VALUES(?,?,?)').run(
      base.id,
      4,
      JSON.stringify({ ...v3, number: 4, summary: 'Remote', base: 3 }),
    )
    db.close()
    await btn(p, 'Publish').click()
    await conflict.getByText('A newer version exists').waitFor()
    await conflict.getByText(/Version 4 was published after your draft started from v3/).waitFor()
    await conflict.getByText(/compared with v4: 0 added · 0 removed · 1 changed/).waitFor()
    const onTop = conflict.getByRole('button', { name: 'Publish as v5' })
    assert.equal(await onTop.isDisabled(), true)
    await conflict.getByLabel('Change summary').fill('Count total')
    await onTop.click()
    await p.getByText('Published v5').first().waitFor()
    const versions = await api('tests/' + base.id + '/versions')
    assert.deepEqual(
      versions.map((v: Version) => [v.number, v.summary]),
      [
        [5, 'Count total'],
        [4, 'Remote'],
        [3, 'B'],
        [2, 'Target the count badge'],
        [1, 'Initial version'],
      ],
    )
    // History lists every version and compares any of them with the draft.
    await p.getByText('Published versions').click()
    await p
      .locator('.version')
      .filter({ has: p.locator('b', { hasText: /^v2$/ }) })
      .getByRole('button')
      .click()
    await p.getByText(/Draft compared with v2/).waitFor()
    await library(p).click()
    await row(p, name + ' (B)')
      .getByText('v5')
      .waitFor()
    assert.deepEqual(errors, [])
  })
})
