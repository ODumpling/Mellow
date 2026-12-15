import type { ServerResponse } from 'node:http'
import type { CloudRun, RunEvent, RunState } from '../src/cloud.ts'
import type { Db } from './db.ts'
import { loadRun } from './runs.ts'

// Live run progress for server-sent events. Every attempt insert or change NOTIFYs `mellow_runs`
// with its run ID (trigger in 0210_run_items.sql), whichever process made it: the API, in-process
// workers or `npm run cloud:worker` on PostgreSQL. One LISTEN per API process fans notifications
// out to the streams of that run. Each stream reloads the run from the database and sends what
// changed, and also polls, so a dropped listening connection or a missed notification only delays
// an update.

export const channel = 'mellow_runs'

/** One LISTEN shared by every open stream of this process. */
export function runNotifications(db: Db) {
  const subscribers = new Map<string, Set<() => void>>()
  let listening: Promise<(() => Promise<void>) | undefined> | undefined
  function start() {
    listening ??= db
      .listen(channel, (run) => subscribers.get(run)?.forEach((fn) => fn()))
      .catch((e) => {
        // Streams keep polling; the next subscription tries again.
        console.error('Run notifications unavailable', e)
        listening = undefined
        return undefined
      })
  }
  return {
    subscribe(run: string, fn: () => void) {
      start()
      const set = subscribers.get(run) ?? new Set()
      subscribers.set(run, set.add(fn))
      return () => {
        set.delete(fn)
        if (!set.size) subscribers.delete(run)
      }
    },
    async close() {
      const stop = await listening
      listening = undefined
      await stop?.()
    },
  }
}

export type RunNotifications = ReturnType<typeof runNotifications>

const finalStates: RunState[] = [
  'passed',
  'failed',
  'cancelled',
  'infrastructure_error',
  'interrupted',
]

/**
 * Stream a run's events to `res` until it reaches a final status or the client disconnects:
 * first a `run` snapshot, then `state` (an attempt changed state), `progress` (an attempt's steps
 * moved) and a fresh `run` snapshot on each change, and `end` once the run is final.
 */
export function streamRun(options: {
  db: Db
  notifications: RunNotifications
  project: string
  run: CloudRun
  res: ServerResponse
  /** Poll interval as a fallback for missed notifications. Default 2 s. */
  pollMs?: number
  /** Keep-alive comment interval. Default 15 s. */
  pingMs?: number
}) {
  const { db, res, project } = options
  let id = 0
  let last = options.run
  let closed = false
  const send = (e: RunEvent) => {
    if (!closed)
      res.write(
        'id: ' + ++id + '\nevent: ' + e.event + '\ndata: ' + JSON.stringify(e.data) + '\n\n',
      )
  }

  function diff(next: CloudRun) {
    const before = new Map(last.attempts.map((a) => [a.id, a]))
    for (const a of next.attempts) {
      const prev = before.get(a.id)
      if (prev?.state !== a.state)
        send({
          event: 'state',
          data: {
            itemId: a.itemId,
            testId: a.testId,
            attemptId: a.id,
            number: a.number,
            state: a.state,
            previous: prev?.state ?? null,
          },
        })
      if (a.progress && JSON.stringify(prev?.progress) !== JSON.stringify(a.progress))
        send({
          event: 'progress',
          data: { itemId: a.itemId, attemptId: a.id, progress: a.progress },
        })
    }
    if (JSON.stringify(next) !== JSON.stringify(last)) send({ event: 'run', data: next })
    last = next
  }

  // Reloads are serialised; a change during a reload triggers one more.
  let busy = false
  let dirty = false
  async function refresh() {
    if (busy) return void (dirty = true)
    busy = true
    try {
      do {
        dirty = false
        const next = await loadRun(db, project, last.id)
        if (closed || !next) break
        diff(next)
        if (finalStates.includes(next.status)) {
          send({ event: 'end', data: { status: next.status } })
          stop()
        }
      } while (dirty && !closed)
    } catch (e) {
      console.error('Run events', e)
    } finally {
      busy = false
    }
  }

  const unsubscribe = options.notifications.subscribe(last.id, () => void refresh())
  const poll = setInterval(() => void refresh(), options.pollMs ?? 2000)
  const ping = setInterval(() => !closed && res.write(': ping\n\n'), options.pingMs ?? 15_000)
  function stop() {
    if (closed) return
    closed = true
    clearInterval(poll)
    clearInterval(ping)
    unsubscribe()
    res.end()
  }
  res.on('close', stop)

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  res.write('retry: 2000\n\n')
  send({ event: 'run', data: last })
  if (finalStates.includes(last.status)) {
    send({ event: 'end', data: { status: last.status } })
    stop()
  } else void refresh() // catch a change between the first load and subscribing
  return { stop }
}
