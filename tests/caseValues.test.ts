import assert from 'node:assert/strict'
import test from 'node:test'
import type { Column } from '../src/caseTypes.ts'
import { cellValue, formatsFor, generateCases, validateColumn } from '../src/caseValues.ts'

const col = (type: Column['type'], rules: Partial<Column> = {}): Column => ({
  id: 'c',
  name: 'Input',
  type,
  ...rules,
})
const at = Date.parse('2024-03-01T00:15:00Z')
const read = (column: Column, value: string, format?: string, zone = 'America/New_York') =>
  cellValue(column, { value }, at, zone, format)
const generated = (column: Column) =>
  generateCases(column).map(({ cell, reason }) => {
    assert.ok(reason.trim())
    return cellValue(column, cell, at, 'UTC')
  })

test('text preserves leading zeros, whitespace and Unicode characters', () => {
  assert.equal(read(col('text'), '  00123 '), '  00123 ')
  const code = col('text', { min: '2', max: '3', pattern: '^0' })
  assert.equal(read(code, '0😀'), '0😀')
  assert.throws(() => read(code, '0'), /minimum/)
  assert.throws(() => read(code, '0000'), /maximum/)
  assert.throws(() => read(code, '10'), /pattern/)
  assert.throws(() => validateColumn(col('text', { pattern: '[' })), /regular expression/i)
  assert.deepEqual(generated(col('text', { min: '2', max: '3' })), ['a', 'aa', 'aaa', 'aaaa', ''])
})
test('raw bypasses input rules only, empty clears, null omits', () => {
  const age = col('integer', { min: '18' })
  for (const mode of ['empty', 'null', 'raw'] as const) {
    const cell = { value: ' abc ', mode }
    assert.equal(cellValue(age, cell, at, 'UTC'), { empty: '', null: null, raw: ' abc ' }[mode])
    assert.throws(() => cellValue({ ...age, step: '0' }, cell, at, 'UTC'), /step/i)
  }
  assert.throws(() => read(age, '17'), /minimum/)
  assert.throws(() => read(age, 'abc'), /integer/)
})
test('age example includes exact boundaries, midpoint, invalid input and empty', () => {
  const age = col('integer', { min: '18', max: '120' })
  const cases = generateCases(age)
  assert.deepEqual(generated(age), ['17', '18', '19', '69', '119', '120', '121', 'abc', ''])
  assert.deepEqual(
    cases.filter((c) => c.cell.mode === 'raw').map((c) => c.cell.value),
    ['17', '121', 'abc'],
  )
  assert.deepEqual(generated({ ...age, max: '18' }), ['17', '18', '19', 'abc', ''])
})
test('exclusive limits and steps align to minimum, even below zero', () => {
  const c = col('integer', {
    min: '-5',
    max: '5',
    step: '2',
    exclusiveMin: true,
    exclusiveMax: true,
  })
  assert.equal(read(c, '-3'), '-3')
  assert.throws(() => read(c, '-5'), /minimum/)
  assert.throws(() => read(c, '5'), /maximum/)
  assert.throws(() => read(c, '0'), /step/)
  assert.throws(() => validateColumn({ ...c, max: '-3' }), /no permitted/)
  for (const step of ['-1', '0', '0.5', 'NaN']) assert.throws(() => generateCases({ ...c, step }))
})
test('decimal generation and formatting stay exact beyond IEEE 754 precision', () => {
  const c = col('decimal', {
    min: '9007199254740993.00',
    max: '9007199254740993.02',
    precision: 2,
    step: '0.01',
  })
  assert.deepEqual(generated(c), [
    '9007199254740992.99',
    '9007199254740993.00',
    '9007199254740993.01',
    '9007199254740993.02',
    '9007199254740993.03',
    'abc',
    '',
  ])
  assert.equal(read(c, '9007199254740993'), '9007199254740993.00')
  assert.equal(read(col('decimal'), '-0.00100'), '-0.00100')
  assert.throws(() => read(c, '9007199254740993.001'), /precision/)
  assert.throws(() => validateColumn({ ...c, step: '0.005' }), /precision/)
  assert.throws(() => read(col('decimal', { step: '0.10' }), '0.31'), /step/)
  assert.equal(read(col('decimal', { step: '0.10' }), '0.30'), '0.30')
})
test('enum IDs survive renames and cannot silently fall back to labels', () => {
  const c = col('enum', {
    options: [
      { id: 'a', label: 'Admin' },
      { id: 'b', label: 'Viewer' },
    ],
  })
  assert.deepEqual(generated(c), ['Admin', 'Viewer'])
  assert.throws(() => read(c, 'Viewer'), /option/)
  c.options![1].label = 'Reader'
  assert.equal(read(c, 'b'), 'Reader')
  for (const option of [
    { id: 'a', label: 'Other' },
    { id: 'c', label: ' admin ' },
  ])
    assert.throws(() => validateColumn({ ...c, options: [...c.options!, option] }), /unique/)
})
test('references remain unresolved and booleans use the selected binding format', () => {
  for (const value of ['admin_password', '{{ admin_password }}'])
    assert.equal(read(col('reference'), value), '{{admin_password}}')
  for (const value of ['1name', 'bad-key', '{{x}} {{y}}', 'a'.repeat(65)])
    assert.throws(() => read(col('reference'), value), /variable/)
  const c = col('boolean')
  assert.deepEqual(generated(c), ['true', 'false'])
  for (const format of formatsFor(c))
    assert.deepEqual(
      ['True', 'False'].map((v) => read(c, v, format)),
      format.split('/'),
    )
  assert.throws(() => read(c, 'maybe'), /true or false/)
  assert.throws(() => read(c, 'false', 'unknown'), /format/)
})
test('relative dates use a frozen instant and local calendar, including leap day', () => {
  const c = col('date')
  assert.equal(read(c, 'Today'), '2024-02-29')
  assert.equal(read(c, 'Today', undefined, 'UTC'), '2024-03-01')
  assert.equal(read(c, 'Yesterday'), '2024-02-28')
  assert.equal(read(c, 'Tomorrow'), '2024-03-01')
  assert.equal(read(c, 'Today + 30 days', 'DD/MM/YYYY'), '30/03/2024')
  assert.equal(read(c, 'Today - 1 day', 'MM/DD/YYYY'), '02/28/2024')
  assert.equal(read(c, '2026-12-25'), '2026-12-25')
  for (const bad of [
    '2023-02-29',
    '2024-04-31',
    'Today + 1.5 days',
    'Today + days',
    'Today + 99999999 days',
  ])
    assert.throws(() => read(c, bad))
  assert.throws(() => read(c, 'Today', undefined, 'Bad/Zone'), /time zone/i)
  assert.equal(
    cellValue(c, { value: 'Tomorrow' }, Date.parse('2024-03-10T04:30Z'), 'America/New_York'),
    '2024-03-10',
  )
  assert.equal(
    cellValue(c, { value: 'Tomorrow' }, Date.parse('2024-11-03T04:30Z'), 'America/New_York'),
    '2024-11-04',
  )
})
test('booking boundaries preserve expressions and shift by calendar days', () => {
  const c = col('date', { min: 'Today', max: 'Today + 30 days' })
  assert.throws(() => read(c, 'Yesterday'), /minimum/)
  assert.throws(() => read(c, 'Today + 31 days'), /maximum/)
  assert.equal(read(c, 'Today + 30 days'), '2024-03-30')
  assert.ok(generateCases(c).some(({ cell }) => cell.value === 'Today + 15 days'))
  assert.deepEqual(generated(col('date', { min: '2024-02-29', max: '2024-03-01' })), [
    '2024-02-28',
    '2024-02-29',
    '2024-03-01',
    '2024-03-02',
    'invalid date',
    '',
  ])
  assert.throws(() => validateColumn({ ...c, max: 'Yesterday' }), /no permitted/)
})
test('datetime distinguishes both overlap instants and rejects gaps and mismatched offsets', () => {
  const c = col('datetime')
  assert.throws(() => read(c, '2024-03-10 02:30'), /Nonexistent/)
  assert.throws(() => read(c, '2024-11-03 01:30'), /Ambiguous/)
  for (const offset of ['-04:00', '-05:00'])
    assert.equal(read(c, '2024-11-03 01:30' + offset), '2024-11-03T01:30' + offset)
  assert.throws(() => read(c, '2024-11-03 01:30-06:00'), /offset/)
  assert.throws(() => read(c, '2024-04-07 01:45', undefined, 'Australia/Lord_Howe'), /Ambiguous/)
  assert.equal(read(c, '2024-06-01 14:30', undefined, 'Asia/Kathmandu'), '2024-06-01T14:30+05:45')
  assert.equal(read(c, '2024-06-01 14:30', 'datetime-local'), '2024-06-01T14:30')
  assert.equal(read(c, '2024-06-01 14:30', 'DD/MM/YYYY HH:mm'), '01/06/2024 14:30')
  for (const bad of ['2024-02-30 12:00', '2024-12-31 24:00', '2024-12-31 12:60'])
    assert.throws(() => read(c, bad))
})
test('datetime bounds compare instants during an overlap, including exclusive endpoints', () => {
  const c = col('datetime', {
    min: '2024-11-03 01:45-04:00',
    max: '2024-11-03 01:30-05:00',
    exclusiveMax: true,
  })
  assert.equal(read(c, '2024-11-03 01:15-05:00'), '2024-11-03T01:15-05:00')
  assert.throws(() => read(c, '2024-11-03 01:15-04:00'), /minimum/)
  assert.throws(() => read(c, '2024-11-03 01:30-05:00'), /maximum/)
  assert.throws(() => validateColumn({ ...c, min: 'yesterday' }), /date and time/)
})
test('reference columns reject raw credentials and malformed configuration blocks generation', () => {
  assert.throws(
    () => cellValue(col('reference'), { value: 'secret', mode: 'raw' }, at, 'UTC'),
    /variable name/,
  )
  assert.throws(() => generateCases(col('text', { max: '4001' })), /4,000/)
  assert.throws(() => validateColumn(col('decimal', { precision: 101 })), /precision/)
})
