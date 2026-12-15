import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createStep, parseDefinition, type Step } from '../src/definition.ts'
import { milestones, risks, warning } from '../src/debugger.ts'
import { reportIndex } from '../src/report.ts'
import { session } from '../server/debugger.ts'
import type { Run } from '../src/model.ts'

const steps: Step[] = [
  createStep({ action: 'Open', target: '.', value: '' }),
  createStep({
    action: 'Check visible',
    target: { by: 'role', role: 'button', value: 'Add to basket' },
    value: '',
  }),
  createStep({
    action: 'Click',
    target: { by: 'role', role: 'button', value: 'Add to basket' },
    value: '',
  }),
  createStep({ action: 'Check text', target: { by: 'css', value: '#count' }, value: '1' }),
]
const stored = { ...parseDefinition({ name: 'Basket', steps }), id: 't', version: 1, updated: 0 }

test('interaction steps may change data, reads and navigation do not', () => {
  assert.deepEqual(risks(steps, steps[1].id), [])
  assert.deepEqual(risks(steps, steps[3].id), [
    { step: steps[2].id, index: 2, reasons: ['Click acts on the page'] },
  ])
})

test('a step that sent a non-GET request in an earlier run may change data', () => {
  const previous = {
    frames: [{ step: steps[0].id }, { step: steps[1].id }],
    requests: [
      { method: 'GET', url: 'http://x/', start: 0, origin: 0 },
      { method: 'POST', url: 'http://x/track?q=1', start: 0, origin: 0 },
      { method: 'POST', url: 'http://x/track', start: 0, origin: 0 },
      { method: 'HEAD', url: 'http://x/ping', start: 0, origin: 1 },
      // Setup requests belong to no step.
      { method: 'DELETE', url: 'http://x/setup', start: 0, origin: -1 },
    ],
  }
  const found = risks(steps, steps[1].id, [previous, { frames: [], requests: [] }])
  assert.deepEqual(found, [
    { step: steps[0].id, index: 0, reasons: ['Sent POST /track in an earlier run'] },
  ])
  assert.equal(warning(found), 'These steps may change data: step 1. Confirm to run them.')
})

test('every interaction action is flagged and unknown steps are refused', () => {
  for (const action of ['Click', 'Fill', 'Select', 'Press'] as const) {
    const s = createStep({ action, target: { by: 'any', value: 'x' }, value: 'y' })
    assert.equal(risks([s], s.id).length, 1, action)
  }
  assert.throws(() => risks(steps, 'missing'), /not in this test/)
})

test('Run to here is refused until data-changing steps are confirmed', () => {
  assert.equal(session(stored, {}), undefined)
  assert.throws(() => session(stored, { through: steps[2].id }), /step 3\. Confirm/)
  const safe = session(stored, { through: steps[1].id })
  assert.deepEqual(safe?.debug, { breakpoints: [], through: steps[1].id })
  const confirmed = session(stored, {
    through: steps[3].id,
    breakpoints: [steps[1].id, steps[1].id],
    confirmed: true,
  })
  assert.deepEqual(confirmed?.debug, { breakpoints: [steps[1].id], through: steps[3].id })
  assert.ok(confirmed?.control.breakpoints?.has(steps[1].id))
  assert.throws(() => session(stored, { breakpoints: ['nope'] }), /not in this test/)
})

test('run summary finds the last success and the first failure', () => {
  assert.deepEqual(milestones([]), { passed: undefined, failed: undefined })
  assert.deepEqual(
    milestones([
      { start: 0, end: 5 },
      { start: 5, end: 9 },
      { start: 9, end: 12, error: 'Expected' },
    ]),
    { passed: 1, failed: 2 },
  )
  // A step interrupted by stopping the run is not a success.
  assert.deepEqual(
    milestones([
      { start: 0, end: 5 },
      { start: 5, end: 9, interrupted: true },
    ]),
    { passed: 0, failed: undefined },
  )
  assert.deepEqual(milestones([{ start: 0, end: 5, error: 'Boom' }]), {
    passed: undefined,
    failed: 0,
  })
  const run = {
    frames: [
      { start: 0, end: 5 },
      { start: 5, end: 9, error: 'x' },
    ],
    requests: [],
  } as unknown as Run
  const index = reportIndex(run)
  assert.equal(index.passed, 0)
  assert.equal(index.failed, 1)
})
