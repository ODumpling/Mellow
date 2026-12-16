// Redaction of run evidence before it is persisted, shared by local runs (server/index.ts) and
// cloud workers (cloud/worker.ts): the engine (server/engine.ts) applies it to every request
// record, step error and check value as it records them, so nothing downstream (the local store,
// attempt summaries, progress, evidence bundles) ever holds the unredacted text.
//
// - Request URLs keep origin and path only: no credentials, query or fragment.
// - Headers, cookies and bodies are never recorded. A response body excerpt is kept only for URLs
//   a run approves explicitly (Control.bodyExcerpts), as size-limited, redacted text.
// - Free text (errors, check values, excerpts) loses URL credentials and queries, Authorization
//   and cookie values, `key=value` pairs with sensitive names, and every known secret value.
// - Known secret values: resolved cloud secrets and values typed into sensitive fields.

import type { CaseInfo } from '../src/caseTypes.ts'
import { hasLiteral } from '../src/definition.ts'

export const redacted = '[redacted]'

/** Secret values shorter than this are not scrubbed from text: they would match everywhere. */
export const minSecretLength = 3

/** Hard cap of one body excerpt in characters. */
export const maxExcerpt = 4000

// Names whose values are credentials, in headers, query strings, forms and JSON.
const sensitiveName =
  'authorization|proxy-authorization|cookie|set-cookie|x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|token|auth|password|passwd|pwd|secret|client[_-]?secret|session(?:[_-]?id)?|sid|otp|pin|cvv|card[_-]?number'
const pair = new RegExp(
  `\\b(${sensitiveName})(\\s*[:=]\\s*)((?:Bearer|Basic|Digest)\\s+)?("[^"]*"|'[^']*'|[^\\s,;&"']+)`,
  'gi',
)
const jsonPair = new RegExp(
  `("[\\w-]*(?:${sensitiveName})[\\w-]*"\\s*:\\s*)("(?:\\\\.|[^"\\\\])*"|[^,}\\]\\s]+)`,
  'gi',
)
const bearer = /\b(Bearer|Basic|Digest)\s+[\w.~+/=-]{8,}/g
// A Cookie or Set-Cookie header line: its whole value, every cookie in it, to the end of the line.
const cookieLine = /\b((?:set-)?cookie)(\s*:[ \t]*)[^\r\n]*/gi
const url = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`]+/gi

/** The forms a secret value takes in text: as typed, URL-encoded and JSON-escaped. */
function forms(secrets: Iterable<string>) {
  const all = new Set<string>()
  for (const s of secrets)
    if (s.length >= minSecretLength)
      for (const f of [s, encodeURIComponent(s), JSON.stringify(s).slice(1, -1)]) all.add(f)
  // Longest first, so a secret containing another is replaced whole.
  return [...all].sort((a, b) => b.length - a.length)
}

const scrub = (text: string, secrets: Iterable<string>) =>
  forms(secrets).reduce((t, s) => t.split(s).join(redacted), text)

/** A request URL as recorded: origin and path, at most 500 characters, secrets removed. */
export function redactUrl(raw: string, secrets: Iterable<string> = []) {
  try {
    const u = new URL(raw)
    return scrub(u.origin + u.pathname, secrets).slice(0, 500)
  } catch {
    return redacted
  }
}

/** Free text (an error, a check value, an excerpt) with credentials and secrets removed. */
export function redactText(text: string, secrets: Iterable<string> = []) {
  return scrub(text, secrets)
    .replace(url, (m) => {
      try {
        const u = new URL(m)
        return u.origin === 'null'
          ? m.replace(/[?#].*/, '')
          : u.origin + u.pathname + (u.search || u.hash ? '?' + redacted : '')
      } catch {
        return redacted
      }
    })
    .replace(jsonPair, `$1"${redacted}"`)
    .replace(cookieLine, `$1$2${redacted}`)
    .replace(pair, `$1$2${redacted}`)
    .replace(bearer, `$1 ${redacted}`)
}

// Formats the redactor handles. Others (HTML, XML, forms, scripts) are withheld, not passed through.
const textual = /^(text\/plain|application\/([\w.+-]*\+)?json)\s*(;|$)/i

/** Whether a response of this Content-Type may be kept as an excerpt: JSON or plain text. */
export const excerptable = (contentType: string) => textual.test(contentType.trim())

/**
 * An approved response body as a redacted text excerpt of at most `max` characters (capped at
 * maxExcerpt). Undefined for content other than JSON and plain text.
 */
export function excerpt(
  body: string,
  contentType: string,
  secrets: Iterable<string> = [],
  max = 1000,
) {
  if (!excerptable(contentType)) return undefined
  const limit = Math.max(0, Math.min(max, maxExcerpt))
  // Redact more than is kept, so a secret cut at the limit cannot survive in part.
  const text = redactText(body.slice(0, limit * 2 + 200), secrets)
  return text.length > limit ? text.slice(0, Math.max(0, limit - 1)) + '…' : text
}

type SavedTarget = { value: string; frame?: { value: string }[] }
type SavedStep = {
  id?: string
  action: string
  target: string | SavedTarget
  value: string
  /** Drag destination. */
  to?: SavedTarget
  /** Upload file: kept with its name, type and size, never its contents. */
  file?: { name: string; size: number; data: string }
  /** Check screenshot: kept with its dimensions and size, never its PNG bytes. */
  baseline?: { width?: number; height?: number; size: number; data: string }
}

/** A numeric or date input may itself be a sensitive Fill. Apply the same
 * disclosure rule to case metadata as to the corresponding step snapshot. */
export function redactCaseInfo(
  info: CaseInfo | undefined,
  steps: SavedStep[],
  secrets: Iterable<string>,
  shown: ReadonlySet<string> = new Set(),
) {
  if (!info) return undefined
  const known = [...secrets]
  const withheld = new Set(
    steps
      .filter((s) => s.action === 'Fill' && hasLiteral(s.value) && !(s.id && shown.has(s.id)))
      .map((s) => s.value),
  )
  return {
    ...info,
    inputs: Object.fromEntries(
      Object.entries(info.inputs).map(([key, value]) => [
        key,
        withheld.has(value) ? redacted : redactText(value, known),
      ]),
    ),
  }
}

/**
 * A test definition as saved with a run (its snapshot): uploaded files' contents left out, known
 * secrets scrubbed from every step's target, destination and value, URL queries removed from page and request targets, and values redacted as
 * free text. A Fill value with literal text (anything but variable references) is withheld until
 * its step has typed it into a field classified as not sensitive (`shown`, by step ID): a step
 * that never ran, failed before typing or typed into a sensitive field keeps the placeholder. The
 * runner executes the original; only this copy is persisted or bundled.
 */
export function redactTest<T extends { steps: SavedStep[] }>(
  test: T,
  secrets: Iterable<string>,
  shown: ReadonlySet<string> = new Set(),
): T {
  const known = [...secrets]
  const path = (t: string) => {
    const text = redactText(t, known)
    return /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : text.replace(/[?#].*$/s, '?' + redacted)
  }
  const element = <E extends SavedTarget>(t: E): E => ({
    ...t,
    value: scrub(t.value, known),
    ...(t.frame && { frame: t.frame.map((f) => ({ ...f, value: scrub(f.value, known) })) }),
  })
  if (!Array.isArray(test.steps)) return test
  return {
    ...test,
    steps: test.steps.map((s) => ({
      ...s,
      target: typeof s.target === 'string' ? path(s.target) : element(s.target),
      ...(s.to && { to: element(s.to) }),
      // Evidence shows an uploaded file's name and size only. A rerun restores the step whole.
      ...(s.file && { file: { ...s.file, name: scrub(s.file.name, known), data: '' } }),
      ...(s.baseline && { baseline: { ...s.baseline, data: '' } }),
      // Counts, statuses and diff thresholds are numbers, never secrets, and must stay valid.
      value: ['Check count', 'Check request', 'Check screenshot'].includes(s.action)
        ? s.value
        : s.action === 'Fill' && hasLiteral(s.value) && !(s.id && shown.has(s.id))
          ? redacted
          : redactText(s.value, known),
    })),
  }
}

/**
 * A run's saved test (redactTest) and the IDs of the steps whose saved copy differs from the
 * definition that ran (Run.redactedSteps), compared step by step rather than by searching for
 * the placeholder: removing a query or scrubbing part of a value changes a step without it, and
 * a test may contain the placeholder text itself.
 */
export function snapshot<T extends { steps: SavedStep[] }>(
  test: T,
  secrets: Iterable<string>,
  shown?: ReadonlySet<string>,
) {
  const saved = redactTest(test, secrets, shown)
  const steps = Array.isArray(test.steps) ? test.steps : []
  const redactedSteps = steps.flatMap((s, i) =>
    JSON.stringify(s) === JSON.stringify(saved.steps[i]) ? [] : [s.id ?? ''],
  )
  return { test: saved, redactedSteps }
}

/**
 * The steps a rerun executes: the parent's snapshot, with each step redaction changed taken whole
 * from `source` (the published version it ran, or the unchanged draft) by step ID. `ids` are the
 * run's recorded Run.redactedSteps; runs saved without them fall back to finding the placeholder.
 * Undefined when such a step is missing from `source`: a placeholder is never executed.
 */
export function restoreSteps<S extends SavedStep>(
  snapshot: S[],
  source: readonly S[],
  ids?: readonly string[],
): S[] | undefined {
  const steps: S[] = []
  for (const s of snapshot) {
    const changed = ids ? !!s.id && ids.includes(s.id) : needsRestore(s)
    const step = changed ? source.find((o) => o.id === s.id) : s
    if (!step) return undefined
    steps.push(step)
  }
  // A recorded step that is not in the snapshot cannot be restored either.
  if (ids?.some((id) => !snapshot.some((s) => s.id === id))) return undefined
  return steps
}

/** Whether a saved step of a run recorded without Run.redactedSteps holds the placeholder. */
export const needsRestore = (s: SavedStep) => JSON.stringify(s).includes(redacted)
