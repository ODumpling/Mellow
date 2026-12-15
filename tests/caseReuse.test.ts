import { test } from 'node:test'
import assert from 'node:assert/strict'
import { adoptRevision, expandCases, includedIds, listChanges } from '../src/cases.ts'
import { createStep, SCHEMA_VERSION, type Definition } from '../src/definition.ts'
import type { CaseTable, Dataset } from '../src/caseTypes.ts'

const css = (value: string) => ({ by: 'css' as const, value })
const row = (id: string, label = id) => ({ id, label, cells: { account: { value: id + '_account' } } })
const roles: Dataset = {
  id: 'roles',
  name: 'Roles',
  revision: 1,
  columns: [{ id: 'account', name: 'Account', type: 'reference' }],
  rows: ['Admin', 'Manager', 'Finance', 'Viewer'].map((id) => row(id)),
}

/** A test of one menu item against the shared Roles list, with its own expected outcomes. */
function menuTest(item: string, visibleTo: string[], included?: string[]): Definition & { cases: CaseTable } {
  const login = createStep({ action: 'Fill', target: css('#user'), value: '' })
  const ready = createStep({ action: 'Check visible', target: css('#ready'), value: '' })
  const shown = createStep({ action: 'Check visible', target: css('#' + item), value: '' })
  const hidden = createStep({ action: 'Check count', target: css('#' + item), value: '0' })
  const cases: CaseTable = {
    dataset: structuredClone(roles),
    ...(included && { included }),
    bindings: { [login.id]: { columnId: 'account' } },
    splits: [
      {
        id: 'menu',
        name: item,
        paths: [
          { id: 'yes', name: 'Visible', stepIds: [shown.id] },
          { id: 'no', name: 'Absent', stepIds: [hidden.id] },
        ],
      },
    ],
    assignments: Object.fromEntries(
      roles.rows.map((r) => [r.id, { menu: visibleTo.includes(r.id) ? 'yes' : 'no' }]),
    ),
  }
  return {
    schema: SCHEMA_VERSION,
    name: item + ' menu by role',
    cases,
    steps: [createStep({ action: 'Open', target: '.', value: '' }), login, ready, shown, hidden],
  }
}
const outcomes = (t: ReturnType<typeof menuTest>, ids?: string[]) =>
  Object.fromEntries(expandCases(t, { ids, at: 0 }).map((c) => [c.caseInfo!.label, c.caseInfo!.paths[0]]))

test('two tests share the Roles list with different expected outcomes', () => {
  const billing = menuTest('billing', ['Admin', 'Finance'])
  const settings = menuTest('settings', ['Admin', 'Manager'])
  assert.deepEqual(outcomes(billing), { Admin: 'Visible', Manager: 'Absent', Finance: 'Visible', Viewer: 'Absent' })
  assert.deepEqual(outcomes(settings), { Admin: 'Visible', Manager: 'Visible', Finance: 'Absent', Viewer: 'Absent' })
  // Each case compiles to ordinary steps: only its assigned path remains, bound to its own account.
  const [admin] = expandCases(billing, { ids: ['Admin'], at: 0 })
  assert.deepEqual(admin.test.steps.map((s) => s.action), ['Open', 'Fill', 'Check visible', 'Check visible'])
  // A reference stays a variable name; the environment resolves it only at execution.
  assert.equal(admin.caseInfo!.inputs.Account, '{{Admin_account}}')
})

test('renaming a role and adding a fifth leaves the pinned version and its rerun unchanged', () => {
  const all = menuTest('billing', ['Admin', 'Finance'])
  const selected = menuTest('billing', ['Admin', 'Finance'], ['Admin', 'Viewer'])
  const published = structuredClone(all)
  const next: Dataset = {
    ...roles,
    revision: 2,
    rows: [...roles.rows.map((r) => (r.id === 'Viewer' ? row('Viewer', 'Read only') : r)), row('Auditor')],
  }
  assert.deepEqual(listChanges(roles, next), ['Update case Viewer → Read only', 'Add case Auditor'])

  // All roles: the new row joins the scope and blocks running until it has an outcome.
  const adopted = { ...all, cases: adoptRevision(all.cases, next) }
  assert.deepEqual(includedIds(adopted.cases), ['Admin', 'Manager', 'Finance', 'Viewer', 'Auditor'])
  assert.throws(() => expandCases(adopted), /Auditor — Choose an outcome for billing/)
  adopted.cases.assignments.Auditor = { menu: 'no' }
  assert.equal(outcomes(adopted)['Read only'], 'Absent')
  assert.equal(outcomes(adopted).Auditor, 'Absent')

  // Selected roles: the new row starts excluded.
  const narrowed = adoptRevision(selected.cases, next)
  assert.deepEqual(narrowed.included, ['Admin', 'Viewer'])
  assert.deepEqual(Object.keys(outcomes({ ...selected, cases: narrowed })), ['Admin', 'Read only'])

  // The published version kept its own pinned copy: rerun original still runs the original four.
  assert.equal(published.cases.dataset.revision, 1)
  assert.deepEqual(Object.keys(outcomes(published)), ['Admin', 'Manager', 'Finance', 'Viewer'])
})

test('removing a role from the list drops it from scope and assignments', () => {
  const selected = menuTest('billing', ['Admin'], ['Admin', 'Viewer'])
  const next = { ...roles, revision: 2, rows: roles.rows.filter((r) => r.id !== 'Viewer') }
  const adopted = adoptRevision(selected.cases, next)
  assert.deepEqual(adopted.included, ['Admin'])
  assert.equal(adopted.assignments.Viewer, undefined)
  assert.deepEqual(listChanges(roles, next), ['Remove case Viewer'])
})

test('a one-off selection runs a subset without changing saved coverage', () => {
  const billing = menuTest('billing', ['Admin', 'Finance'])
  const before = structuredClone(billing)
  const run = expandCases(billing, { ids: ['Viewer', 'Admin'], at: 0 })
  assert.deepEqual(run.map((c) => c.caseInfo!.id), ['Admin', 'Viewer'])
  assert.ok(run.every((c) => c.caseInfo!.total === 4))
  assert.deepEqual(billing, before)
  assert.throws(() => expandCases(billing, { ids: ['Auditor'] }), /Choose cases from the included rows/)
  assert.throws(() => expandCases(billing, { ids: [] }), /Choose cases from the included rows/)
})
