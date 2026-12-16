import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  SCHEMA_VERSION,
  createStep,
  describeTarget,
  legacyTarget,
  loadTest,
  literal,
  parseDefinition,
  resolve,
  upgrade,
  variable,
  variablesIn,
  type Step,
} from '../src/definition.ts'
import { start } from '../server/index.ts'
import { relative } from '../server/engine.ts'

const legacy = {
  id: 't1',
  name: 'Basket',
  version: 4,
  updated: 1700000000000,
  steps: [
    { action: 'Open', target: '.', value: '' },
    { action: 'Fill', target: 'Search products', value: 'Notebook' },
    { action: 'Check text', target: '#count', value: '1' },
  ],
}

test('unversioned definitions upgrade with deterministic step IDs and no data loss', () => {
  const t = loadTest(legacy)
  assert.equal(t.schema, SCHEMA_VERSION)
  assert.deepEqual(t, {
    ...legacy,
    schema: SCHEMA_VERSION,
    steps: [
      { id: 'step-1', action: 'Open', target: '.', value: '' },
      {
        id: 'step-2',
        action: 'Fill',
        target: { by: 'any', value: 'Search products' },
        value: 'Notebook',
      },
      { id: 'step-3', action: 'Check text', target: { by: 'css', value: '#count' }, value: '1' },
    ],
  })
  // Same input, same IDs: run snapshots and their test upgrade consistently.
  assert.deepEqual(loadTest(legacy), t)
  // Upgrading never mutates its input, and current data passes through unchanged.
  assert.equal('schema' in legacy, false)
  assert.deepEqual(upgrade(t), t)
})

test('schema 1 string targets become structured targets with the same meaning', () => {
  const v1 = (action: string, target: string) => ({
    schema: 1,
    name: 'x',
    steps: [{ id: 'a', action, target, value: '' }],
  })
  const target = (action: string, raw: string) =>
    (upgrade(v1(action, raw)).steps as Step[])[0].target
  // Page targets stay paths; selectors keep their selector; other text keeps the any-of lookup.
  assert.equal(target('Open', '#/route'), '#/route')
  assert.equal(target('Check URL', 'basket'), 'basket')
  assert.deepEqual(target('Click', 'css=main > button'), { by: 'css', value: 'main > button' })
  for (const selector of ['#count', '.card', '[name=q]', '//main/button'])
    assert.deepEqual(target('Click', selector), { by: 'css', value: selector })
  assert.deepEqual(target('Click', ' Add to basket '), { by: 'any', value: 'Add to basket' })
  assert.deepEqual(legacyTarget('Search products'), { by: 'any', value: 'Search products' })
  // Current definitions pass through unchanged.
  const current = parseDefinition(v1('Click', 'Search'))
  assert.equal(current.schema, SCHEMA_VERSION)
  assert.deepEqual(upgrade(current), current)
  assert.deepEqual(
    [
      { by: 'role', role: 'button', value: 'Add' },
      { by: 'testid', value: 'add' },
      { by: 'label', value: 'Search' },
      { by: 'text', value: 'Linen' },
      { by: 'css', value: '#count' },
      { by: 'any', value: 'Add' },
    ].map((t) => describeTarget(t as never)),
    ['button “Add”', 'test ID “add”', 'field “Search”', 'text “Linen”', '#count', 'Add'],
  )
})

test('upgrade keeps existing unique IDs and fills the rest', () => {
  const d = upgrade({
    name: 'x',
    steps: [
      { id: 'step-2', action: 'Click', target: 'a', value: '' },
      { id: 'step-2', action: 'Click', target: 'b', value: '' },
      { id: 'bad id!', action: 'Click', target: 'c', value: '' },
      { action: 'Click', target: 'd', value: '' },
    ],
  })
  assert.deepEqual(
    (d.steps as Step[]).map((s) => s.id),
    ['step-2', 'step-3', 'step-4', 'step-5'],
  )
  assert.doesNotThrow(() => parseDefinition(d))
})

test('validation rejects invalid definitions with a readable message', () => {
  const ok = parseDefinition(legacy)
  const steps = ok.steps
  assert.equal('id' in ok, false, 'library fields are not part of the definition')
  const bad = (raw: unknown, message: RegExp) => assert.throws(() => parseDefinition(raw), message)
  bad({ ...ok, name: ' ' }, /Name your test/)
  bad({ ...ok, steps: [] }, /at least one step/)
  bad(
    { ...ok, steps: [steps[0], { ...steps[1], target: { by: 'text', value: '  ' } }] },
    /^Error: Step 2: Enter a target/,
  )
  bad(
    { ...ok, steps: [steps[0], { ...steps[1], target: { by: 'role', value: 'Go' } }] },
    /Choose a role/,
  )
  bad(
    { ...ok, steps: [steps[0], { ...steps[1], target: { by: 'xpath', value: '//a' } }] },
    /Step 2/,
  )
  // Element steps need a structured target at the current version; page steps need a path.
  bad({ ...ok, steps: [steps[0], { ...steps[1], target: 'Search' }] }, /Step 2/)
  bad({ ...ok, steps: [{ ...steps[0], target: { by: 'css', value: 'a' } }] }, /Step 1/)
  bad({ ...ok, steps: [steps[0], { ...steps[1], action: 'Scroll' }] }, /Step 2/)
  bad({ ...ok, steps: [steps[0], { ...steps[1], id: steps[0].id }] }, /Step 2: Step IDs must be/)
  bad({ ...ok, steps: [{ ...steps[0], id: undefined }] }, /Step 1/)
  bad({ ...ok, schema: SCHEMA_VERSION + 1 }, /newer version of Mellow/)
  bad({ ...ok, schema: -1 }, /Unknown test definition version/)
  bad(null, /Invalid test definition/)
})

test('step IDs survive edits and reorders', () => {
  const steps = [
    createStep({ action: 'Open', target: '.', value: '' }),
    createStep({ action: 'Click', target: { by: 'text', value: 'Add' }, value: '' }),
  ]
  assert.notEqual(steps[0].id, steps[1].id)
  const edited = parseDefinition({
    schema: SCHEMA_VERSION,
    name: 'Edited',
    steps: [
      { ...steps[1], target: { by: 'role', role: 'button', value: 'Add to basket' } },
      steps[0],
    ],
  })
  assert.deepEqual(
    edited.steps.map((s) => s.id),
    [steps[1].id, steps[0].id],
  )
})

const published = (raw: object) => ({ ...loadTest(raw), published: 1, base: 1, changed: false })

test('stored tests and run snapshots migrate on start', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mellow-migrate-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  // A workspace written before schema versions existed.
  const db = new DatabaseSync(join(dir, 'workspace.sqlite'))
  db.exec('CREATE TABLE items(kind TEXT,id TEXT PRIMARY KEY,data TEXT)')
  const insert = db.prepare('INSERT INTO items VALUES(?,?,?)')
  const second = { ...legacy, id: 't2', name: 'Second' }
  const run = {
    id: 'r1',
    test: legacy,
    env: { id: 'e', name: 'E', url: 'http://127.0.0.1:1/' },
    status: 'Failed',
    created: 1,
    duration: 5,
    frames: [{ start: 0, end: 5, error: 'Boom' }],
    requests: [],
  }
  insert.run('init', 'init', JSON.stringify({ id: 'init' }))
  insert.run('test', 't1', JSON.stringify(legacy))
  insert.run('test', 't2', JSON.stringify(second))
  insert.run('run', 'r1', JSON.stringify(run))
  db.close()

  const { app, origin } = await start(0, dir)
  try {
    const api = async (path: string) =>
      (await fetch(origin + '/api/' + path, { headers: { 'x-mellow': '1' } })).json()
    const state = await api('state')
    // Order, revisions and content are kept; only schema and step IDs are added. Each current
    // definition becomes published v1, and runs of that exact revision are runs of v1.
    assert.deepEqual(state.tests, [published(second), published(legacy)])
    assert.deepEqual(await api('runs/r1'), { ...run, test: loadTest(legacy), published: 1 })
    const v1 = await api('tests/t1/versions/1')
    assert.deepEqual(
      [v1.number, v1.summary, v1.revision, v1.steps],
      [1, 'Initial version', 4, loadTest(legacy).steps],
    )
    const stored = new DatabaseSync(join(dir, 'workspace.sqlite'))
    const raw = stored.prepare("SELECT data FROM items WHERE id='t1'").get()
    stored.close()
    assert.deepEqual(JSON.parse(String(raw?.data)), { ...loadTest(legacy), published: 1, base: 1 })
  } finally {
    await app.close()
  }
  // Migration is idempotent across restarts.
  const again = await start(0, dir)
  try {
    const r = await fetch(again.origin + '/api/state', { headers: { 'x-mellow': '1' } })
    assert.deepEqual((await r.json()).tests, [published(second), published(legacy)])
    const versions = await fetch(again.origin + '/api/tests/t1/versions', {
      headers: { 'x-mellow': '1' },
    })
    assert.equal((await versions.json()).length, 1)
  } finally {
    await again.app.close()
  }
})

test('values reference variables; schema 1 text that looks like one stays literal', () => {
  const v1 = {
    schema: 1,
    name: 'Braces',
    steps: [
      { id: 'a', action: 'Fill', target: '#q', value: 'x {{name}} \\{{ {{{{' },
      { id: 'b', action: 'Select', target: '#plan', value: 'Team' },
    ],
  }
  const d = parseDefinition(v1)
  assert.equal(d.schema, SCHEMA_VERSION)
  assert.equal(d.steps[1].action, 'Select')
  assert.deepEqual(variablesIn(d.steps[0].value), [])
  assert.equal(resolve(d.steps[0].value), v1.steps[0].value)
  assert.equal(literal('{{a}}'), '\\{{a}}')
  assert.equal(resolve(literal('{{a}}'), { a: 'no' }), '{{a}}')
  // Current definitions keep references.
  const value = 'Hi {{ user }}, ' + variable('pass') + ' \\{{user}}'
  assert.deepEqual(variablesIn(value, '{{pass}}'), ['user', 'pass'])
  assert.equal(resolve(value, { user: 'Ada', pass: '$1' }), 'Hi Ada, $1 {{user}}')
  assert.throws(() => resolve(value, { user: 'Ada' }), /Variable “pass” is not set/)
  assert.equal(parseDefinition({ ...d, steps: [{ ...d.steps[0], value }] }).steps[0].value, value)
})

test('schema chain: v1 escapes values then structures targets; both earlier schema 2 forms upgrade', () => {
  const expected = [
    { id: 'a', action: 'Fill', target: { by: 'css', value: '#q' }, value: 'Hi \\{{name}}' },
    { id: 'b', action: 'Click', target: { by: 'any', value: 'Add to basket' }, value: '' },
    { id: 'c', action: 'Check URL', target: 'basket', value: '' },
  ]
  const v1 = {
    schema: 1,
    name: 'Chain',
    steps: [
      { id: 'a', action: 'Fill', target: '#q', value: 'Hi {{name}}' },
      { id: 'b', action: 'Click', target: 'Add to basket', value: '' },
      { id: 'c', action: 'Check URL', target: 'basket', value: '' },
    ],
  }
  const upgraded = parseDefinition(v1)
  assert.equal(upgraded.schema, SCHEMA_VERSION)
  assert.deepEqual(upgraded.steps, expected)
  // The text typed in schema 1 is still what runs: no variable is referenced.
  assert.equal(resolve(upgraded.steps[0].value), 'Hi {{name}}')
  // Schema 2 with variable references and string targets (recorder build): values are kept.
  const recorder = {
    ...v1,
    schema: 2,
    steps: [{ ...v1.steps[0], value: 'Hi \\{{name}}' }, v1.steps[1], v1.steps[2]],
  }
  assert.deepEqual(parseDefinition(recorder).steps, expected)
  // Schema 2 with structured targets but unescaped values (locator build): values get escaped.
  const locator = {
    ...v1,
    schema: 2,
    steps: expected.map((s, i) => ({ ...s, value: v1.steps[i].value })),
  }
  assert.deepEqual(parseDefinition(locator).steps, expected)
  // Unversioned data that already uses structured targets is escaped once, not twice.
  const { schema: _, ...unversioned } = locator
  assert.deepEqual(parseDefinition(unversioned).steps, expected)
})

test('resumed recordings open pages relative to the environment', () => {
  const base = 'http://shop.test/app/'
  assert.equal(relative('http://shop.test/app/', base), '.')
  assert.equal(relative('http://shop.test/app/cart?x=1', base), 'cart?x=1')
  assert.equal(relative('http://shop.test/app/a:b', base), './a:b')
  assert.equal(relative('http://shop.test/other', base), 'http://shop.test/other')
  assert.equal(relative('http://shop.test/app/x', 'http://shop.test/app'), 'x')
})
