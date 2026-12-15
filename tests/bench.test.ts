import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bench, table } from '../bench/capture.ts'
import { journey } from '../server/reference.ts'

test('capture benchmark runs the reference journey', async () => {
  assert.equal(journey.length, 30)
  const r = await bench({ trials: 1, warmup: 0, log: () => {} })
  const on = r.attempts.find((a) => a.variant === 'failing' && a.capture)!
  const off = r.attempts.find((a) => a.variant === 'failing' && !a.capture)!
  const pass = r.attempts.find((a) => a.variant === 'passing' && a.capture)!
  assert.equal(r.attempts.length, 4)
  assert.equal(on.status, 'Failed')
  assert.ok(on.failedStep >= 28 && on.failedStep < 30, 'fails late: step ' + on.failedStep)
  assert.ok(on.requests >= 150, on.requests + ' requests')
  assert.ok(on.images > 0 && on.imageBytes > 0)
  assert.equal(off.failedStep, on.failedStep)
  assert.equal(off.requests, 0)
  assert.equal(off.images, 0)
  assert.equal(pass.status, 'Passed')
  assert.match(table(r), /\| Median execution overhead .* \| (PASS|FAIL) \|/)
})
