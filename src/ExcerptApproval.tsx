import { useId } from 'react'
import { EXCERPT_CHARS, MAX_EXCERPT_CHARS, bodyExcerpts, type BodyExcerpts } from './model'

// Approving response body excerpts for a run (engine Control.bodyExcerpts): URL prefixes relative
// to the environment, one per line, and a character limit per excerpt. Shared by the local run
// controls and the cloud run and rerun forms.

/** What the tester typed: prefixes one per line, and the limit as text. */
export type ExcerptDraft = { urls: string; maxChars: string }
export const noExcerpts: ExcerptDraft = { urls: '', maxChars: '' }

export const excerptDraft = (b?: BodyExcerpts | null): ExcerptDraft =>
  b ? { urls: b.urls.join('\n'), maxChars: b.maxChars ? String(b.maxChars) : '' } : noExcerpts

/** The approval a draft stands for: null when no prefix is given, or the first problem. */
export function parseExcerpts(d: ExcerptDraft): BodyExcerpts | null | { problem: string } {
  const urls = d.urls
    .split('\n')
    .map((u) => u.trim())
    .filter(Boolean)
  if (!urls.length) return null
  const parsed = bodyExcerpts.safeParse({
    urls,
    ...(d.maxChars.trim() ? { maxChars: Number(d.maxChars) } : {}),
  })
  if (parsed.success) return parsed.data
  const issue = parsed.error.issues[0]
  return {
    problem:
      issue.path[0] === 'maxChars'
        ? `Use a character limit from 1 to ${MAX_EXCERPT_CHARS.toLocaleString('en')}`
        : issue.message,
  }
}

export const excerptProblem = (v: ReturnType<typeof parseExcerpts>) =>
  v && 'problem' in v ? v.problem : ''

/** The approval when the draft is valid, else null. */
export const validExcerpts = (v: ReturnType<typeof parseExcerpts>) =>
  v && !('problem' in v) ? v : null

/** Include response excerpts for: URL prefixes and an optional character limit. */
export function ExcerptFields({
  value,
  onChange,
}: {
  value: ExcerptDraft
  onChange: (next: ExcerptDraft) => void
}) {
  const id = useId()
  const problem = excerptProblem(parseExcerpts(value))
  return (
    <fieldset className="excerpt-fields">
      <legend>Include response excerpts for</legend>
      <label htmlFor={id + 'urls'} className="sr-only">
        URL prefixes
      </label>
      <textarea
        id={id + 'urls'}
        rows={2}
        spellCheck={false}
        placeholder={'/api/basket\nOne URL prefix per line'}
        aria-describedby={id + 'hint'}
        aria-invalid={!!problem || undefined}
        value={value.urls}
        onChange={(e) => onChange({ ...value, urls: e.target.value })}
      />
      <label className="excerpt-limit">
        Characters per excerpt
        <input
          type="number"
          inputMode="numeric"
          min={1}
          max={MAX_EXCERPT_CHARS}
          placeholder={String(EXCERPT_CHARS)}
          value={value.maxChars}
          onChange={(e) => onChange({ ...value, maxChars: e.target.value })}
        />
      </label>
      <small id={id + 'hint'}>
        Paths are relative to the environment URL. Only JSON and plain text responses are kept,
        redacted. Leave empty to keep no response bodies.
      </small>
      {problem && (
        <small className="stop" role="alert">
          {problem}
        </small>
      )}
    </fieldset>
  )
}
