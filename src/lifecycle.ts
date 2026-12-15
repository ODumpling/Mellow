import type { Frame, RequestInfo } from './model.ts'

// Pure request lifecycle rules for the report's network panel.
export const SLOW = 1000
export const STATIC = ['image', 'font', 'stylesheet', 'script', 'media']
/** A GET or HEAD to the same URL seen at least this often in one list counts as background polling. */
export const POLL = 3

export const failed = (q: RequestInfo) => q.status === 0 || (q.status ?? 0) >= 400 || !!q.failure
export const slow = (q: RequestInfo) => q.end !== undefined && q.end - q.start >= SLOW

/** Unfinished requests are Pending while the run is live, otherwise Interrupted. */
export function outcome(q: RequestInfo, live = false) {
  if (q.end === undefined) return live && !q.interrupted ? 'Pending' : 'Interrupted'
  return failed(q) ? 'Failed' : 'Done'
}

/** How a request relates to a step it overlaps. A running step has end 0. */
export function relation(q: RequestInfo, step: number, frame?: Pick<Frame, 'start' | 'end'>) {
  if (q.origin === step) return 'Started here'
  return q.end !== undefined && q.end <= (frame?.end || Infinity) ? 'Completed' : 'In flight'
}

/** 0 failed, 1 slow or interrupted, 2 ordinary. */
export const rank = (q: RequestInfo, live = false) =>
  failed(q) ? 0 : slow(q) || outcome(q, live) === 'Interrupted' ? 1 : 2

export const sort = (list: RequestInfo[], live = false) =>
  [...list].sort((a, b) => rank(a, live) - rank(b, live) || a.start - b.start)

const key = (q: RequestInfo) => q.method + ' ' + q.url

/** Split into notable/ordinary rows and collapsible polling and static asset groups. Failed and slow rows always stay in main. */
export function group(list: RequestInfo[], live = false) {
  const seen = new Map<string, number>()
  for (const q of list) seen.set(key(q), (seen.get(key(q)) ?? 0) + 1)
  const out = {
    main: [] as RequestInfo[],
    polling: [] as RequestInfo[],
    assets: [] as RequestInfo[],
  }
  for (const q of sort(list, live))
    if (rank(q, live) < 2) out.main.push(q)
    else if (STATIC.includes(q.type ?? '')) out.assets.push(q)
    else if (['GET', 'HEAD'].includes(q.method) && seen.get(key(q))! >= POLL) out.polling.push(q)
    else out.main.push(q)
  return out
}
