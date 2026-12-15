import { address, type RequestInfo } from './model.ts'
import type { Step } from './definition.ts'

// Check outcomes shared by the runner (server/engine.ts) and the report. Browser-safe.

/** The one-line form of a check outcome, as shown in the report: Expected X · Saw Y. */
export const outcome = (expected: string, actual: string) =>
  'Expected ' + expected + ' · Saw ' + actual

/** Quoted text for text and value checks, shortened for the report. */
export const quote = (text: string, max = 160) =>
  '“' + (text.length > max ? text.slice(0, max - 1) + '…' : text) + '”'

/**
 * A Check request URL pattern as a regular expression over captured request URLs (origin and
 * path, see server/engine.ts). The pattern resolves like an Open target: `/path` from the host
 * root, a relative path from the environment, or a full URL. `*` matches any characters.
 * Queries and fragments are ignored because captured URLs omit them.
 */
export function urlPattern(pattern: string, base: string) {
  const u = new URL(address(base, pattern.trim()))
  const text = decode(u.origin + u.pathname)
  const escaped = text.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*')
  return new RegExp('^' + escaped + '$')
}

const decode = (url: string) => {
  try {
    return decodeURI(url)
  } catch {
    return url
  }
}

/** Whether a status satisfies an expectation such as 200 or 2xx. */
export const statusMatches = (expected: string, status: number) =>
  expected.endsWith('xx')
    ? Math.floor(status / 100) === Number(expected[0])
    : status === Number(expected)

/** A URL shown from the host root when it is on the environment's host. */
export function short(url: string, base: string) {
  try {
    const u = new URL(url)
    return u.origin === new URL(base).origin ? u.pathname : url
  } catch {
    return url
  }
}

/**
 * A Check request target as its outcome shows it: without query and fragment, which matching
 * ignores. A target that is only a query or fragment (e.g. `?page=2`) shows the path it resolves
 * to instead of nothing.
 */
function shownTarget(target: string, base: string) {
  const path = target.trim().replace(/[?#].*$/s, '')
  if (path) return path
  const u = new URL(address(base, target.trim()))
  return short(u.origin + u.pathname, base)
}

type RequestStep = Extract<Step, { action: 'Check request' }>

/** Expected outcome of a Check request step, e.g. POST /basket/* → 200. */
export const expectedRequest = (s: Pick<RequestStep, 'method' | 'target' | 'value'>) =>
  (s.method ? s.method + ' ' : '') + s.target.trim() + ' → ' + s.value

/**
 * Evaluates a Check request step against the requests captured so far. It passes when any
 * matching request (method and URL) completed with the expected status. `actual` describes the
 * most recent matching request, or says that none was made. Requests match on `raw` (the runner's
 * unredacted origin and path) when given, and are shown by their recorded, redacted `url`. The
 * expected outcome omits the target's query and fragment, which matching ignores.
 */
export function requestOutcome(
  s: Pick<RequestStep, 'method' | 'target' | 'value'>,
  requests: readonly (RequestInfo & { raw?: string })[],
  base: string,
) {
  const url = urlPattern(s.target, base)
  const matching = requests.filter(
    (q) => (!s.method || q.method.toUpperCase() === s.method) && url.test(decode(q.raw ?? q.url)),
  )
  const done = matching.filter((q) => q.status !== undefined)
  const hit = done.find((q) => statusMatches(s.value, q.status!))
  const shown = hit ?? matching.findLast((q) => q.status === undefined) ?? done.at(-1)
  const result = (q: RequestInfo) =>
    q.status === undefined
      ? q.interrupted
        ? 'interrupted'
        : 'pending'
      : q.failure
        ? 'failed (' + q.failure + ')'
        : String(q.status)
  return {
    passed: !!hit,
    /** Every matching request has ended without the expected status: waiting cannot help
     * unless the page sends another. */
    settled: !hit && matching.length > 0 && done.length === matching.length,
    expected: expectedRequest({ ...s, target: shownTarget(s.target, base) }),
    actual: shown
      ? shown.method + ' ' + short(shown.url, base) + ' → ' + result(shown)
      : 'no matching request',
  }
}
