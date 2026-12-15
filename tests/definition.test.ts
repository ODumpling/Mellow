import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  SCHEMA_VERSION,
  createStep,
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
    steps: legacy.steps.map((s, i) => ({ id: 'step-' + (i + 1), ...s })),
  })
  // Same input, same IDs: run snapshots and their test upgrade consistently.
  assert.deepEqual(loadTest(legacy), t)
  // Upgrading never mutates its input, and current data passes through unchanged.
  assert.equal('schema' in legacy, false)
  assert.deepEqual(upgrade(t), t)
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
  bad({ ...ok, steps: [steps[0], { ...steps[1], target: '  ' }] }, /^Error: Step 2: Enter a target/)
  bad({ ...ok, steps: [steps[0], { ...steps[1], action: 'Hover' }] }, /Step 2/)
  bad({ ...ok, steps: [steps[0], { ...steps[1], id: steps[0].id }] }, /Step 2: Step IDs must be/)
  bad({ ...ok, steps: [{ ...steps[0], id: undefined }] }, /Step 1/)
  bad({ ...ok, schema: SCHEMA_VERSION + 1 }, /newer version of Mellow/)
  bad({ ...ok, schema: -1 }, /Unknown test definition version/)
  bad(null, /Invalid test definition/)
})

test('step IDs survive edits and reorders', () => {
  const steps = [
    createStep({ action: 'Open', target: '.', value: '' }),
    createStep({ action: 'Click', target: 'Add', value: '' }),
  ]
  assert.notEqual(steps[0].id, steps[1].id)
  const edited = parseDefinition({
    schema: 1,
    name: 'Edited',
    steps: [{ ...steps[1], target: 'Add to basket' }, steps[0]],
  })
  assert.deepEqual(
    edited.steps.map((s) => s.id),
    [steps[1].id, steps[0].id],
  )
})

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
    // Order, revisions and content are kept; only schema and step IDs are added.
    assert.deepEqual(state.tests, [loadTest(second), loadTest(legacy)])
    assert.deepEqual(await api('runs/r1'), { ...run, test: loadTest(legacy) })
    const stored = new DatabaseSync(join(dir, 'workspace.sqlite'))
    const raw = stored.prepare("SELECT data FROM items WHERE id='t1'").get()
    stored.close()
    assert.deepEqual(JSON.parse(String(raw?.data)), loadTest(legacy))
  } finally {
    await app.close()
  }
  // Migration is idempotent across restarts.
  const again = await start(0, dir)
  try {
    const r = await fetch(again.origin + '/api/state', { headers: { 'x-mellow': '1' } })
    assert.deepEqual((await r.json()).tests, [loadTest(second), loadTest(legacy)])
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
  assert.equal(d.schema, 2)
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

test('resumed recordings open pages relative to the environment', () => {
  const base = 'http://shop.test/app/'
  assert.equal(relative('http://shop.test/app/', base), '.')
  assert.equal(relative('http://shop.test/app/cart?x=1', base), 'cart?x=1')
  assert.equal(relative('http://shop.test/app/a:b', base), './a:b')
  assert.equal(relative('http://shop.test/other', base), 'http://shop.test/other')
  assert.equal(relative('http://shop.test/app/x', 'http://shop.test/app'), 'x')
})
