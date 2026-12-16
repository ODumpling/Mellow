import { describeFile, describeTarget, type Step, type Test } from './definition.ts'
import { expectedRequest } from './checks.ts'

// Editor rules shared by the dashboard and tests. Browser-safe: no Node imports.

const quote = (v: string) => '“' + v + '”'

/** A step as a plain-language sentence, e.g. Click button “Add to basket”. */
export function describeStep(s: Step): string {
  if (typeof s.target === 'string') {
    if (s.action === 'Open') return s.target === '.' ? 'Open the start page' : 'Open ' + s.target
    if (s.action === 'Check URL') return 'Check the address is ' + s.target
    if (s.action === 'Check request')
      return 'Check request ' + expectedRequest(s).replace(' → ', ' returned ')
    if (s.action === 'Check screenshot')
      return 'Check page screenshot (≤ ' + s.value + '% diff)'
    return s.action + ' ' + s.target
  }
  const t = describeTarget(s.target)
  switch (s.action) {
    case 'Click':
      return 'Click ' + t
    case 'Fill':
      return s.value ? 'Fill ' + t + ' with ' + quote(s.value) : 'Clear ' + t
    case 'Select':
      return 'Select ' + quote(s.value.split('\n').join('”, “')) + ' in ' + t
    case 'Press':
      return 'Press ' + (s.value || 'a key') + ' in ' + t
    case 'Hover':
      return 'Hover over ' + t
    case 'Upload file':
      return s.file.name ? 'Upload ' + describeFile(s.file) + ' to ' + t : 'Upload a file to ' + t
    case 'Drag':
      return 'Drag ' + t + ' to ' + describeTarget(s.to)
    case 'Check text':
      return 'Check ' + t + ' shows ' + quote(s.value)
    case 'Check visible':
      return 'Check ' + t + ' is visible'
    case 'Check value':
      return 'Check ' + t + ' has value ' + quote(s.value)
    case 'Check count':
      return 'Check ' + t + ' matches ' + s.value + (s.value === '1' ? ' element' : ' elements')
    case 'Check screenshot':
      return 'Check screenshot of ' + t + ' (≤ ' + s.value + '% diff)'
    default:
      return s.action + ' ' + t + (s.value ? ' ' + quote(s.value) : '')
  }
}

/** The steps with `steps[from]` moved to position `to`, clamped to the list. Same array if unmoved. */
export function moveStep<T>(steps: T[], from: number, to: number): T[] {
  const end = Math.max(0, Math.min(steps.length - 1, to))
  if (from === end || !steps[from]) return steps
  const next = [...steps]
  const [s] = next.splice(from, 1)
  next.splice(end, 0, s)
  return next
}

/** The step enabled or disabled. Enabled steps have no `disabled` field. */
export function setDisabled(s: Step, disabled: boolean): Step {
  const { disabled: _, ...rest } = s
  return (disabled ? { ...rest, disabled: true } : rest) as Step
}

/** The part of a draft that undo restores. Service fields (ID, revision) always stay current. */
export type Content = Pick<Test, 'name' | 'steps' | 'cases'>
export const content = (t: Content): Content => ({
  name: t.name,
  steps: t.steps,
  ...(t.cases && { cases: t.cases }),
})

/**
 * Undo history for the editor. `past` ends with the most recent snapshot. Changes with the same
 * `key` (e.g. typing into one field) within `merge` ms form one undo level.
 */
export type History = { past: Content[]; future: Content[]; key?: string; at?: number }
export const UNDO_LEVELS = 100
export const emptyHistory = (): History => ({ past: [], future: [] })

/** Record `before`, the content just replaced by an edit. */
export function record(h: History, before: Content, key?: string, now = Date.now(), merge = 1000) {
  if (key && key === h.key && h.at !== undefined && now - h.at < merge)
    return { ...h, at: now, future: [] }
  return { past: [...h.past, before].slice(-UNDO_LEVELS), future: [], key, at: now }
}

/** Step back: the content to restore and the new history, or undefined with nothing to undo. */
export function undo(h: History, current: Content) {
  const restore = h.past.at(-1)
  if (!restore) return undefined
  return {
    restore,
    history: { past: h.past.slice(0, -1), future: [...h.future, current] } as History,
  }
}

/** Step forward again after undo. */
export function redo(h: History, current: Content) {
  const restore = h.future.at(-1)
  if (!restore) return undefined
  return {
    restore,
    history: { past: [...h.past, current], future: h.future.slice(0, -1) } as History,
  }
}

/**
 * Where recorded steps go: after the step they were recorded from, before the step whose replay
 * failed (recording from there), or at the end when neither is set.
 */
export type RecordPlace = { after?: string; before?: string }
/** A replay before recording that stopped at a failing step. The recorder window stays open. */
export type ReplayFailure = { step: string; index: number; error: string }

/**
 * The steps with `recorded` inserted at `place`. Existing steps keep their IDs and order. A place
 * whose step is no longer in the test appends.
 */
export function insertRecorded(steps: Step[], recorded: Step[], place: RecordPlace = {}): Step[] {
  const before = place.before ? steps.findIndex((s) => s.id === place.before) : -1
  const after = place.after ? steps.findIndex((s) => s.id === place.after) : -1
  const at = before >= 0 ? before : after >= 0 ? after + 1 : steps.length
  return [...steps.slice(0, at), ...recorded, ...steps.slice(at)]
}
