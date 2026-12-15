import { test } from 'node:test'
import assert from 'node:assert/strict'
import { stepRequests } from '../src/evidence.ts'
import { group, outcome, relation, sort } from '../src/lifecycle.ts'
import type { RequestInfo } from '../src/model.ts'

const q = (o: Partial<RequestInfo> & Pick<RequestInfo, 'origin' | 'start'>): RequestInfo => ({
  method: 'GET',
  url: 'http://x/' + o.start,
  ...o,
})
const frames = [
  { start: 0, end: 100 },
  { start: 200, end: 300 },
  { start: 400, end: 500 },
]

test('requests appear in every step they overlap, with setup and teardown apart', () => {
  const pre = q({ origin: -1, start: -5, end: 50 })
  const post = q({ origin: 3, start: 520, end: 530 })
  const span = q({ origin: 0, start: 10, end: 450 })
  const short = q({ origin: 0, start: 20, end: 60 })
  const open = q({ origin: 1, start: 250 })
  const run = { frames, requests: [pre, span, short, open, post] }
  assert.deepEqual(stepRequests(run, 0), [pre, span, short])
  assert.deepEqual(stepRequests(run, 1), [span, open])
  assert.deepEqual(stepRequests(run, 2), [span, open])
  assert.deepEqual(stepRequests(run, 'setup'), [pre])
  assert.deepEqual(stepRequests(run, 'teardown'), [post])
  assert.equal(relation(span, 0, frames[0]), 'Started here')
  assert.equal(relation(span, 1, frames[1]), 'In flight')
  assert.equal(relation(span, 2, frames[2]), 'Completed')
  assert.equal(relation(open, 2, { start: 400, end: 0 }), 'In flight')
})

test('unfinished requests are pending while live and interrupted afterwards', () => {
  const open = q({ origin: 0, start: 1 })
  assert.equal(outcome(open, true), 'Pending')
  assert.equal(outcome(open, false), 'Interrupted')
  assert.equal(outcome({ ...open, interrupted: true }, true), 'Interrupted')
  assert.equal(outcome(q({ origin: 0, start: 1, end: 2, status: 200 })), 'Done')
  assert.equal(outcome(q({ origin: 0, start: 1, end: 2, status: 0, failure: 'x' })), 'Failed')
})

test('failed and slow sort first; polling and static assets collapse', () => {
  const ok = q({ origin: 0, start: 1, end: 5, status: 200, type: 'fetch' })
  const bad = q({ origin: 0, start: 9, end: 10, status: 500, type: 'fetch' })
  const slow = q({ origin: 0, start: 5, end: 1500, status: 200, type: 'fetch' })
  const css = q({ origin: 0, start: 2, end: 3, status: 200, type: 'stylesheet' })
  const brokenImg = q({ origin: 0, start: 3, end: 4, status: 404, type: 'image' })
  const poll = [20, 40, 60].map((start) =>
    q({ origin: 0, start, end: start + 2, status: 200, url: 'http://x/poll', type: 'fetch' }),
  )
  assert.deepEqual(sort([ok, slow, bad]), [bad, slow, ok])
  const g = group([ok, css, brokenImg, slow, ...poll, bad])
  assert.deepEqual(g.main, [brokenImg, bad, slow, ok])
  assert.deepEqual(g.assets, [css])
  assert.deepEqual(g.polling, poll)
  // Repeated submissions are not polling.
  const posts = poll.map((p) => ({ ...p, method: 'POST' }))
  assert.deepEqual(group(posts).polling, [])
})

test('polling is classified across the attempt, so a once-per-step GET collapses in every step', () => {
  const tick = (origin: number, start: number, method = 'GET') =>
    q({ origin, start, end: start + 5, status: 200, url: 'http://x/status', type: 'fetch', method })
  const polls = frames.map((f, i) => tick(i, f.start + 10))
  const saves = frames.map((f, i) => tick(i, f.start + 20, 'POST'))
  const run = { frames, requests: [...polls, ...saves] }
  for (const step of [0, 1, 2]) {
    const g = group(stepRequests(run, step))
    assert.deepEqual(
      g.polling.map((r) => r.start),
      [frames[step].start + 10],
    )
    // Repeated POSTs are submissions, never polling.
    assert.deepEqual(
      g.main.map((r) => [r.method, r.start]),
      [['POST', frames[step].start + 20]],
    )
  }
  // Records stay unchanged in the run; only served copies carry the classification.
  assert.equal(run.requests[0].polling, undefined)
  assert.equal(stepRequests(run, 0)[0].polling, true)
  assert.equal(stepRequests(run, 0)[1].polling, undefined)
})
