import type { Frame, RequestInfo } from './model.ts'

// Pure request lifecycle rules for the report's network panel.
export const SLOW = 1000
export const STATIC = ['image', 'font', 'stylesheet', 'script', 'media']
/** A GET or HEAD to the same URL seen at least this often in an attempt counts as background polling. */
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
const pollable = (q: RequestInfo) => ['GET', 'HEAD'].includes(q.method)

/** Method and URL of the GET or HEAD requests repeated at least POLL times in the list. */
export function pollingKeys(list: RequestInfo[]) {
  const seen = new Map<string, number>()
  for (const q of list) if (pollable(q)) seen.set(key(q), (seen.get(key(q)) ?? 0) + 1)
  return new Set([...seen].filter(([, n]) => n >= POLL).map(([k]) => k))
}
/** Mark background polling, classified across `all` (the whole attempt), on records from it. */
export function markPolling(list: RequestInfo[], all: RequestInfo[]) {
  const keys = pollingKeys(all)
  return keys.size ? list.map((q) => (keys.has(key(q)) ? { ...q, polling: true } : q)) : list
}

/** Split into notable/ordinary rows and collapsible polling and static asset groups. Failed and slow rows always stay in main. */
export function group(list: RequestInfo[], live = false) {
  // Records classify polling across the attempt (markPolling); older evidence falls back to this list.
  const repeated = pollingKeys(list)
  const out = {
    main: [] as RequestInfo[],
    polling: [] as RequestInfo[],
    assets: [] as RequestInfo[],
  }
  for (const q of sort(list, live))
    if (rank(q, live) < 2) out.main.push(q)
    else if (STATIC.includes(q.type ?? '')) out.assets.push(q)
    else if (pollable(q) && (q.polling || repeated.has(key(q)))) out.polling.push(q)
    else out.main.push(q)
  return out
}

/** Report filters. Request text applies to the request inspector, step text to the step list, errors and duration to both. */
export type ReportFilter = { request: string; step: string; errors: boolean; duration: number }
export const noFilter: ReportFilter = { request: '', step: '', errors: false, duration: 0 }
export const filtering = (f: ReportFilter) =>
  !!(f.request.trim() || f.step.trim() || f.errors || f.duration)
const has = (text: string, query: string) => text.toLowerCase().includes(query.trim().toLowerCase())

/** Request text matches method, URL, status, type or failure. Unfinished requests pass the duration filter. */
export function requestMatches(q: RequestInfo, f: ReportFilter, live = false) {
  const text = [q.status ?? '', q.method, q.url, q.type ?? '', q.failure ?? ''].join(' ')
  return (
    has(text, f.request) &&
    (!f.errors || failed(q) || outcome(q, live) === 'Interrupted') &&
    (!f.duration || q.end === undefined || q.end - q.start >= f.duration)
  )
}

/** Step text matches the step's name. The error and duration filters hide steps that never ran. */
export function stepMatches(
  name: string,
  frame: Pick<Frame, 'start' | 'end' | 'error'> | undefined,
  f: ReportFilter,
) {
  return (
    has(name, f.step) &&
    (!f.errors || !!frame?.error) &&
    (!f.duration || (!!frame && frame.end - frame.start >= f.duration))
  )
}
