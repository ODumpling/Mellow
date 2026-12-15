import test from 'node:test'
import assert from 'node:assert/strict'
import type { CaseTable, Column } from '../src/caseTypes.ts'
import { appendCases, assignCases, cellLabel, pasteRows, removeCase } from '../src/caseGridData.ts'
import { caseSchema } from '../src/caseSchema.ts'
import { generateCases } from '../src/caseValues.ts'

const columns: Column[] = [
  { id: 'code', name: 'Code', type: 'text' },
  { id: 'role', name: 'Role', type: 'enum', options: [{ id: 'a', label: 'Admin' }] },
  { id: 'account', name: 'Account', type: 'reference' },
  { id: 'flag', name: 'Active', type: 'boolean' },
]
test('paste keeps whitespace, option identity, environment names, boolean states and explicit empty fields', () => {
  const rows = pasteRows(
    'First\t 00123 \tAdmin\t{{admin_user}}\tTRUE\r\nSecond\t0\tAdmin\t\tFalse\r\n',
    columns,
    true,
  )
  assert.equal(rows.length, 2)
  assert.deepEqual(rows[0].cells, {
    code: { value: ' 00123 ' },
    role: { value: 'a' },
    account: { value: 'admin_user' },
    flag: { value: 'true' },
  })
  assert.deepEqual(rows[1].cells.account, { value: '', mode: 'empty' })
  assert.equal(rows[1].cells.flag.value, 'false')
  assert.equal(
    cellLabel({ ...columns[1], options: [{ id: 'a', label: 'Owner' }] }, rows[0].cells.role),
    'Owner',
  )
  assert.throws(() => pasteRows('name\t001\tMissing', columns, true), /defined option/)
  assert.throws(() => pasteRows('name\t001\tAdmin\tbad reference', columns, true), /variable name/)
  assert.throws(() => pasteRows('name\tvalue', [], true), /more inputs/)
})

test('repeated paste and regeneration preserve manual edits and previous IDs', () => {
  const rows = pasteRows('Admin\nFinance', columns, false)
  assert.equal(rows[0].cells.code.value, 'Admin')
  const age: Column = { id: 'age', name: 'Age', type: 'integer', min: '18', max: '120' }
  const generated = generateCases(age)
    .slice(0, 2)
    .map(({ cell }) => ({ id: crypto.randomUUID(), label: 'Admin', cells: { age: cell } }))
  const updated = appendCases(rows, generated)
  assert.deepEqual(updated.slice(0, 2), rows)
  assert.deepEqual(
    updated.map((r) => r.label),
    ['Admin', 'Finance', 'Admin (2)', 'Admin (3)'],
  )
  assert.equal(new Set(updated.map((r) => r.id)).size, 4)
  assert.equal(updated[2].cells.age.mode, 'raw')
  assert.equal(updated[3].cells.age.value, '18')
})

test('bulk changes are immutable, split-specific, and reversible, with valid cleared paths and removal', () => {
  const rows = pasteRows('Admin\nViewer', columns, false)
  const [first, second] = rows.map((r) => r.id)
  const table: CaseTable = {
    dataset: { id: 'roles', name: 'Roles', revision: 1, columns, rows },
    included: [first],
    bindings: {},
    splits: [],
    assignments: { [first]: { export: 'yes' } },
  }
  const all = assignCases(table, [first, second], 'billing', 'no')
  const changed = assignCases(all, [first], 'billing', 'yes')
  assert.deepEqual(table.assignments[first], { export: 'yes' })
  assert.equal(all.assignments[first].billing, 'no')
  assert.equal(changed.assignments[second].billing, 'no')
  assert.deepEqual(changed.included, [first])
  const cleared = assignCases(changed, [first], 'billing', '')
  assert.deepEqual(cleared.assignments[first], { export: 'yes' })
  assert.ok(caseSchema.safeParse(cleared).success)
  const removed = removeCase(cleared, first)
  assert.deepEqual(removed.included, [])
  assert.equal(removed.assignments[first], undefined)
  assert.deepEqual(removed.dataset.rows, [rows[1]])
})
