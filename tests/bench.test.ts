import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bench, table } from '../bench/capture.ts'
import { benchApp, benchReport, reportTable } from '../bench/report.ts'
import { journey } from '../server/reference.ts'

// Reduced runs of the benchmark harnesses so they keep working. Structure and generous bounds
// only: timings depend on the machine, so budgets are never asserted here.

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
  assert.ok(on.bundleBytes > on.imageBytes / 2, 'the failed bundle holds the images')
  assert.equal(off.failedStep, on.failedStep)
  assert.equal(off.requests, 0)
  assert.equal(off.images, 0)
  assert.equal(pass.status, 'Passed')
  // A passing attempt uploads its step summary only: far smaller than its images.
  assert.ok(pass.summaryBytes > 0 && pass.summaryBytes < pass.imageBytes, String(pass.summaryBytes))
  assert.match(r.machine.cpu, /\S/)
  const text = table(r)
  assert.match(text, /\| Median execution overhead .* \| (PASS|FAIL) \|/)
  assert.match(text, /\| Passing evidence uploaded per test .* \| (PASS|FAIL) \|/)
})

test('report benchmark opens local and cloud reports under a throttled network', async () => {
  const r = await benchReport({ trials: 1, moves: 1, log: () => {} })
  assert.equal(r.fixture.steps, 30)
  assert.ok(r.fixture.failedStep >= 28 && r.fixture.failedStep < 30, String(r.fixture.failedStep))
  assert.ok(r.fixture.requests >= 150 && r.fixture.images > 0, JSON.stringify(r.fixture))
  assert.deepEqual(r.samples.map((s) => s.report).sort(), ['cloud', 'local'])
  for (const s of r.samples) {
    // At least one 50 ms round trip, and well under the 30 s wait.
    assert.ok(s.coldMs > 50 && s.coldMs < 30_000, s.report + ' cold ' + s.coldMs)
    assert.equal(s.adjacentMs.length, 1)
    assert.ok(s.adjacentMs[0] > 0 && s.adjacentMs[0] < 30_000, String(s.adjacentMs))
  }
  const a = await benchApp({ trials: 1, warmup: 0, mode: 'service', log: () => {} })
  assert.equal(a.samples.length, 1)
  const [s] = a.samples
  assert.ok(s.launchMs > 0 && s.libraryMs >= s.launchMs && s.editorMs >= s.libraryMs)
  const text = reportTable(r, a)
  assert.match(text, /\| Cloud report .*failed step visible on cold load .* \| (PASS|FAIL) \|/)
  assert.match(text, /\| Local report: move to prefetched adjacent step .* \| (PASS|FAIL) \|/)
  assert.match(text, /\| Local app ready to edit .* \| (PASS|FAIL) \|/)
})
