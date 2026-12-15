import { z } from 'zod'
import { parseDefinition, type Definition, type Step, type Test } from './definition.ts'
import type { Summary } from './model.ts'

// Publishing model shared by the editor and the service. Browser-safe: no Node imports.
//
// A test's stored definition is its draft: the editor autosaves it and its `version` is the edit
// revision. Publishing copies the draft into a new, numbered, immutable version with a change
// summary. Runs execute a published version (or, explicitly, the draft) and record which.

/** Required change summary for a published version. */
export const changeSummary = z
  .string()
  .trim()
  .min(1, 'Describe what changed')
  .max(500, 'Keep the change summary under 500 characters')

/** An immutable published version of a test. */
export type Version = Definition & {
  /** Test ID. */
  test: string
  number: number
  summary: string
  created: number
  /** Draft revision that was published. */
  revision: number
  /** Version the published draft was based on. */
  base?: number
}
/** A version without its steps, for history lists. */
export type VersionInfo = Omit<Version, 'steps'> & { steps: number }

/** A library test plus whether its draft differs from its latest published version. */
export type Listed = Test & { changed?: boolean }

/**
 * Why publishing or autosaving was refused. `draft`: the stored draft changed since the editor
 * loaded it. `stale`: a newer version was published after the draft's base version.
 */
export type Conflict = {
  kind: 'draft' | 'stale'
  /** Latest published version number. */
  latest?: number
  /** Base version the editor sent. */
  base?: number
}

// PostgreSQL JSONB can reorder object keys in cell, assignment and binding maps.
function stableJSON(value: unknown) {
  return JSON.stringify(value, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  )
}

export function definitionKey(value: unknown) {
  const def = parseDefinition(value)
  return def.cases ? stableJSON(def) : JSON.stringify(def)
}

export function caseSummary({ cases }: Pick<Definition, 'cases'>) {
  if (!cases) return ''
  const { dataset, included } = cases
  return (
    ' · ' +
    dataset.name +
    ' r' +
    dataset.revision +
    ' · ' +
    (included?.length ?? dataset.rows.length) +
    ' of ' +
    dataset.rows.length +
    ' cases'
  )
}

/** True when two definitions describe the same test (name, steps and every other field). */
export function sameDefinition(a: unknown, b: unknown) {
  try {
    return definitionKey(a) === definitionKey(b)
  } catch {
    return false
  }
}

/** How one step differs between a version and a draft, matched by stable step ID. */
export type StepChange = {
  id: string
  /** The step in the compared version, with its 1-based position. */
  before?: Step
  was?: number
  /** The step in the draft, with its 1-based position. */
  after?: Step
  at?: number
  added: boolean
  removed: boolean
  /** Fields whose values differ, e.g. ['target']. */
  changed: string[]
  /** Its order relative to the other kept steps changed. */
  moved: boolean
}

/** Longest common subsequence of two lists of unique IDs. */
function common(a: string[], b: string[]) {
  const n = a.length,
    m = b.length
  const t = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      t[i][j] = a[i] === b[j] ? t[i + 1][j + 1] + 1 : Math.max(t[i + 1][j], t[i][j + 1])
  const keep = new Set<string>()
  for (let i = 0, j = 0; i < n && j < m;)
    if (a[i] === b[j]) {
      keep.add(a[i])
      i++
      j++
    } else if (t[i + 1][j] >= t[i][j + 1]) i++
    else j++
  return keep
}

/**
 * Step-level diff from `from` (e.g. the latest version) to `to` (e.g. the draft), by stable step
 * ID. Steps keep the draft's order; removed steps appear where they were. A step counts as moved
 * when it is not part of the longest run of kept steps that stayed in order, so one insertion
 * does not mark every later step as moved.
 */
export function diffSteps(from: Step[], to: Step[]): StepChange[] {
  const old = new Map(from.map((s, i) => [s.id, i]))
  const now = new Set(to.map((s) => s.id))
  const inOrder = common(
    from.filter((s) => now.has(s.id)).map((s) => s.id),
    to.filter((s) => old.has(s.id)).map((s) => s.id),
  )
  const out: StepChange[] = to.map((after, i) => {
    const w = old.get(after.id)
    const before = w === undefined ? undefined : from[w]
    const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after)])
    keys.delete('id')
    return {
      id: after.id,
      before,
      was: w === undefined ? undefined : w + 1,
      after,
      at: i + 1,
      added: !before,
      removed: false,
      changed: before
        ? [...keys].filter(
            (k) =>
              JSON.stringify((before as Record<string, unknown>)[k]) !==
              JSON.stringify((after as Record<string, unknown>)[k]),
          )
        : [],
      moved: !!before && !inOrder.has(after.id),
    }
  })
  let pos = 0
  for (const [i, before] of from.entries()) {
    if (now.has(before.id)) {
      pos = out.findIndex((c) => c.id === before.id) + 1
      continue
    }
    out.splice(pos++, 0, {
      id: before.id,
      before,
      was: i + 1,
      added: false,
      removed: true,
      changed: [],
      moved: false,
    })
  }
  return out
}

/** Match rows, columns and paths by stable IDs even after renames and reordering. */
function caseFields({ cases, steps }: Definition) {
  const fields = new Map<string, { label: string; text: string }>()
  if (!cases) return fields
  const { dataset, included, bindings, splits, assignments } = cases
  const columns = new Map(dataset.columns.map((c) => [c.id, c]))
  const rows = new Map(dataset.rows.map((r) => [r.id, r.label]))
  const stepNames = new Map(steps.map((s, i) => [s.id, i + 1 + '. ' + s.action]))
  const paths = new Map(splits.map((s) => [s.id, s]))
  const put = (key: string, label: string, text: string) => fields.set(key, { label, text })
  put('dataset', 'Dataset', dataset.name + ' r' + dataset.revision + ' (' + dataset.id + ')')
  put(
    'scope',
    'Coverage',
    included ? 'Selected · ' + included.map((id) => rows.get(id) ?? id).join(', ') : 'All cases',
  )
  for (const [i, { id, name, type, ...rules }] of dataset.columns.entries()) {
    put(
      'column/' + id,
      'Column',
      i +
        1 +
        '. ' +
        name +
        ' · ' +
        type +
        (Object.keys(rules).length ? ' ' + stableJSON(rules) : ''),
    )
  }
  for (const [i, row] of dataset.rows.entries()) {
    put('row/' + row.id, 'Case', i + 1 + '. ' + row.label)
    for (const [id, cell] of Object.entries(row.cells))
      put(
        'cell/' + row.id + '/' + id,
        row.label + ' · ' + (columns.get(id)?.name ?? id),
        (cell.mode ? cell.mode + ' ' : '') + JSON.stringify(cell.value),
      )
  }
  for (const [id, b] of Object.entries(bindings)) {
    const col = columns.get(b.columnId)
    put(
      'binding/' + id,
      'Binding · ' + (stepNames.get(id) ?? id),
      (col ? col.name + ' (' + col.type + ')' : 'Missing column') +
        ' · ' +
        b.columnId +
        (b.format ? ' · ' + b.format : ''),
    )
  }
  for (const [i, s] of splits.entries()) {
    put('split/' + s.id, 'Split', i + 1 + '. ' + s.name)
    for (const [j, path] of s.paths.entries())
      put(
        'path/' + s.id + '/' + path.id,
        s.name + ' · Path',
        j +
          1 +
          '. ' +
          path.name +
          ' · ' +
          path.stepIds
            .map((id) => (stepNames.get(id) ?? 'Missing step') + ' (' + id + ')')
            .join(' → '),
      )
  }
  for (const [row, choices] of Object.entries(assignments)) {
    for (const [id, path] of Object.entries(choices)) {
      const split = paths.get(id)
      put(
        'assignment/' + row + '/' + id,
        (rows.get(row) ?? row) + ' · ' + (split?.name ?? id),
        (split?.paths.find((p) => p.id === path)?.name ?? 'Missing path') + ' (' + path + ')',
      )
    }
  }
  return fields
}

function diffCases(from: Definition, to: Definition) {
  const a = caseFields(from),
    b = caseFields(to)
  const changes = []
  for (const key of new Set([...a.keys(), ...b.keys()])) {
    const before = a.get(key),
      after = b.get(key)
    if (before?.text !== after?.text)
      changes.push({
        key,
        label: after?.label ?? before!.label,
        before: before?.text,
        after: after?.text,
      })
  }
  return changes
}

/** Test-level diff: name change plus step changes and their counts. */
export function diffTests(from: Definition, to: Definition) {
  const steps = diffSteps(from.steps, to.steps)
  const count = (f: (c: StepChange) => boolean) => steps.filter(f).length
  return {
    cases: diffCases(from, to),
    name: from.name === to.name ? undefined : { from: from.name, to: to.name },
    steps,
    added: count((c) => c.added),
    removed: count((c) => c.removed),
    changed: count((c) => c.changed.length > 0),
    moved: count((c) => c.moved),
  }
}
export type TestDiff = ReturnType<typeof diffTests>

/** What a run executed: `v3`, `Draft from v2`, `Draft`, or `rev 4` for runs before publishing. */
export function ranLabel(r: Pick<Summary, 'published' | 'draft'> & { test: Partial<Test> }) {
  if (r.draft) return r.test.base ? 'Draft from v' + r.test.base : 'Draft'
  return r.published ? 'v' + r.published : 'rev ' + r.test.version
}

/** A library test's publishing state: `v3`, `v3 · draft changes` or `Unpublished draft`. */
export const testLabel = (t: Listed) =>
  t.published ? 'v' + t.published + (t.changed ? ' · draft changes' : '') : 'Unpublished draft'
