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
    .replace(pair, `$1$2${redacted}`)
    .replace(bearer, `$1 ${redacted}`)
}

const textual = /^(text\/|application\/([\w.+-]*\+)?(json|xml|x-www-form-urlencoded|javascript))/i

/**
 * An approved response body as a redacted text excerpt of at most `max` characters (capped at
 * maxExcerpt). Undefined for content that is not text.
 */
export function excerpt(
  body: string,
  contentType: string,
  secrets: Iterable<string> = [],
  max = 1000,
) {
  if (!textual.test(contentType.trim())) return undefined
  const limit = Math.max(0, Math.min(max, maxExcerpt))
  // Redact more than is kept, so a secret cut at the limit cannot survive in part.
  const text = redactText(body.slice(0, limit * 2 + 200), secrets)
  return text.length > limit ? text.slice(0, limit) + '…' : text
}
