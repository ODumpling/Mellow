import test from 'node:test'
import assert from 'node:assert/strict'
import {
  addOutcome,
  flowSections,
  moveToPath,
  removeOutcome,
  newPath,
} from '../src/caseFlowModel.ts'
import type { CaseTable } from '../src/caseTypes.ts'
import { SCHEMA_VERSION, type Step } from '../src/definition.ts'
import { expandCases } from '../src/cases.ts'

const table: CaseTable = {
  dataset: {
    id: 'roles',
    name: 'Roles',
    revision: 1,
    columns: [{ id: 'role', name: 'Role', type: 'text' }],
    rows: ['Admin', 'Viewer'].map((label) => ({
      id: label,
      label,
      cells: { role: { value: label } },
    })),
  },
  assignments: {},
  bindings: {},
  splits: [],
}
const ready: Step = {
  id: 'ready',
  action: 'Check visible',
  target: { by: 'testid', value: 'menu-ready' },
  value: '',
}
const check: Step = { ...ready, id: 'check', target: { by: 'testid', value: 'Billing' } }
const after: Step = { id: 'after', action: 'Open', target: '/done', value: '' }
const steps = [ready, check, after]

test('visibility split preserves identity, requires assignment and compiles opposite checks', () => {
  const result = addOutcome(table, steps, check)
  const { split, steps: source } = result
  assert.deepEqual(
    split.paths.map((p) => p.name),
    ['Visible', 'Absent'],
  )
  assert.equal(source[1], check)
  assert.deepEqual(source[2], { ...check, id: source[2].id, action: 'Check count', value: '0' })
  assert.notEqual(source[2].id, check.id)
  assert.equal(source[3], after)
  assert.equal(steps.length, 3)
  const draft = {
    schema: SCHEMA_VERSION as typeof SCHEMA_VERSION,
    name: 'Billing',
    steps: source,
    cases: result.table,
  }
  assert.throws(() => expandCases(draft), /outcome/)
  draft.cases.assignments = {
    Admin: { [split.id]: split.paths[0].id },
    Viewer: { [split.id]: split.paths[1].id },
  }
  assert.deepEqual(
    expandCases(draft).map((run) => run.test.steps),
    [
      [ready, check, after],
      [ready, source[2], after],
    ],
  )
  assert.throws(() => addOutcome(result.table, source, check), /shared/)
})

test('membership is exclusive and follows source order across shared interruptions', () => {
  let next = addOutcome(table, steps).table
  next = moveToPath(next, steps, after.id, next.splits[0].paths[1])
  next = moveToPath(next, steps, ready.id, next.splits[0].paths[1])
  assert.deepEqual(next.splits[0].paths[1].stepIds, ['ready', 'after'])
  assert.deepEqual(
    flowSections(next, steps).map((s) => [s.split?.name, s.continued, s.steps]),
    [
      ['Expected outcome', false, [ready]],
      [undefined, false, [check]],
      ['Expected outcome', true, [after]],
    ],
  )
  next = moveToPath(next, steps, ready.id, next.splits[0].paths[0])
  assert.deepEqual(
    next.splits[0].paths.map((p) => p.stepIds),
    [['ready'], ['after']],
  )
  next = moveToPath(next, steps, ready.id)
  assert.deepEqual(next.splits[0].paths[0].stepIds, [])
})

test('removal only clears assignments to the removed outcome and preserves other splits', () => {
  const { table: next, split } = addOutcome(table, steps)
  const extra = newPath('Redirected', [after.id])
  split.paths.push(extra)
  next.assignments = {
    Admin: { [split.id]: split.paths[0].id, other: 'a' },
    Viewer: { [split.id]: extra.id, other: 'b' },
  }
  const less = removeOutcome(next, split, extra)
  assert.deepEqual(less.assignments, { Admin: next.assignments.Admin, Viewer: { other: 'b' } })
  assert.equal(next.assignments.Viewer[split.id], extra.id)
  assert.deepEqual(flowSections(less, steps)[0].steps, steps)
  assert.deepEqual(removeOutcome(less, less.splits[0]).assignments, {
    Admin: { other: 'a' },
    Viewer: { other: 'b' },
  })
})
