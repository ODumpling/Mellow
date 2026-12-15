import { z } from 'zod'

// Versioned JSON test definition shared by the editor (src/main.tsx), the service (server/index.ts)
// and the runner (server/engine.ts). Browser-safe: no Node imports.
//
// Evolving the format:
// - Optional, additive fields (e.g. a step `disabled` flag or `timeout`) can be added to the step
//   schema without a version bump: older definitions simply lack them.
// - Changing the shape or meaning of existing fields (e.g. variable references in values, checks
//   with typed expectations) bumps SCHEMA_VERSION and adds a migration from the previous version
//   to `migrations`. Stored tests and run snapshots upgrade on service start.
//
// History: 1 added stable step IDs. 2 replaced element target strings with structured targets.

/** Current definition format. Stored as `schema`; `version` on a Test is its edit revision. */
export const SCHEMA_VERSION = 2

/** Constrained action set for the first release. */
export const actions = [
  'Open',
  'Click',
  'Fill',
  'Press',
  'Check text',
  'Check visible',
  'Check URL',
] as const
export type Action = (typeof actions)[number]

/** Stable step identifier, unique within a test. Survives edits, reorders and runs. */
export const stepId = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,64}$/, 'Step IDs use 1-64 letters, digits, - or _')

/** Actions whose target is a path or URL. Every other action targets an element. */
export const pageActions = ['Open', 'Check URL'] as const
const elementActions = ['Click', 'Fill', 'Press', 'Check text', 'Check visible'] as const
export const isPageAction = (a: Action) => (pageActions as readonly Action[]).includes(a)

/**
 * How an element target is found, in the recorder's order of preference: accessible role and
 * name, stable test ID (`data-testid`), field label, exact visible text, then CSS selector.
 * `any` is the schema 1 behaviour for plain text: a field label, exact text or button name.
 */
export const locatorKinds = ['role', 'testid', 'label', 'text', 'css', 'any'] as const
export type LocatorKind = (typeof locatorKinds)[number]
export const target = z
  .object({
    by: z.enum(locatorKinds),
    /** ARIA role such as button or textbox. Required with `by: 'role'`, absent otherwise. */
    role: z
      .string()
      .regex(/^[a-z]{2,30}$/, 'Use an ARIA role such as button')
      .optional(),
    /** Accessible name, test ID, label, exact text, CSS selector or plain text, per `by`. */
    value: z.string().trim().min(1, 'Enter a target for every step').max(2000),
  })
  .superRefine((t, ctx) => {
    if ((t.by === 'role') !== (t.role !== undefined))
      ctx.addIssue({
        code: 'custom',
        path: ['role'],
        message: t.by === 'role' ? 'Choose a role' : 'Only role targets have a role',
      })
  })
export type Target = z.infer<typeof target>

const value = z.string().max(4000)
const pageStep = {
  action: z.enum(pageActions),
  /** Path or URL, resolved against the environment. */
  target: z.string().trim().min(1, 'Enter a target for every step').max(2000),
  /** Unused. Empty. */
  value,
}
const elementStep = {
  action: z.enum(elementActions),
  target,
  /** Fill text, Press key or expected text for Check text. Empty otherwise. */
  value,
}
export const step = z.discriminatedUnion('action', [
  z.object({ id: stepId, ...pageStep }),
  z.object({ id: stepId, ...elementStep }),
])
/** A step before it has an ID, as sent by the recorder. */
export const stepDraft = z.discriminatedUnion('action', [z.object(pageStep), z.object(elementStep)])

export const definition = z.object({
  schema: z.literal(SCHEMA_VERSION),
  name: z.string().trim().min(1, 'Name your test').max(150),
  steps: z
    .array(step)
    .min(1, 'Add at least one step')
    .max(200)
    .superRefine((steps, ctx) => {
      const seen = new Set<string>()
      for (const [i, s] of steps.entries()) {
        if (seen.has(s.id))
          ctx.addIssue({ code: 'custom', path: [i, 'id'], message: 'Step IDs must be unique' })
        seen.add(s.id)
      }
    }),
})
/** A stored test: the definition plus its library identity and edit revision. */
export const storedTest = definition.extend({
  id: z.string(),
  version: z.number().int().min(0),
  updated: z.number(),
})

export type Step = z.infer<typeof step>
export type StepDraft = z.infer<typeof stepDraft>
/** Narrows a step to one whose target is a path or URL. */
export const isPageStep = <T extends StepDraft>(
  s: T,
): s is Extract<T, { action: (typeof pageActions)[number] }> => isPageAction(s.action)
export type Definition = z.infer<typeof definition>
export type Test = z.infer<typeof storedTest>

/** A fresh random step ID for new or recorded steps. */
export const newStepId = () => crypto.randomUUID().replaceAll('-', '').slice(0, 12)

/** A new step with a fresh ID. */
export const createStep = (fields: StepDraft): Step => ({ id: newStepId(), ...fields })

/**
 * Reads a schema 1 string target. `css=…`, `#id`, `.class`, `[attr]` and `//xpath` are selectors.
 * Other text keeps its original meaning: a field label, exact visible text or button name.
 */
export function legacyTarget(text: string): Target {
  const t = text.trim()
  if (t.startsWith('css=')) return { by: 'css', value: t.slice(4) }
  if (/^(#|\.|\[|\/\/)/.test(t)) return { by: 'css', value: t }
  return { by: 'any', value: t }
}

/** Plain-language description of a target, e.g. button “Add to basket”. */
export function describeTarget(t: Step['target']): string {
  if (typeof t === 'string') return t
  const quoted = '“' + t.value + '”'
  switch (t.by) {
    case 'role':
      return t.role + ' ' + quoted
    case 'testid':
      return 'test ID ' + quoted
    case 'label':
      return 'field ' + quoted
    case 'text':
      return 'text ' + quoted
    default:
      return t.value
  }
}

type Raw = Record<string, unknown>

/** Keep existing unique string IDs; give the rest deterministic IDs (`step-1`, …) by position. */
function assignIds(steps: unknown): unknown {
  if (!Array.isArray(steps)) return steps
  const taken = new Set<string>()
  const keep = steps.map((s) => {
    const id = s && typeof s === 'object' ? (s as Raw).id : undefined
    if (typeof id !== 'string' || !stepId.safeParse(id).success || taken.has(id)) return undefined
    taken.add(id)
    return id
  })
  return steps.map((s, i) => {
    if (!s || typeof s !== 'object') return s
    let id = keep[i]
    for (let n = i + 1; !id; n++) if (!taken.has('step-' + n)) taken.add((id = 'step-' + n))
    return { ...(s as Raw), id }
  })
}

/** Upgrades a definition from version `key` to `key + 1`. Never drops data. */
const migrations: Record<number, (d: Raw) => Raw> = {
  // 0: unversioned definitions saved before schema versions existed. Adds stable step IDs.
  0: (d) => ({ ...d, schema: 1, steps: assignIds(d.steps) }),
  // 1: string targets. Element targets become structured target descriptions with the same meaning.
  1: (d) => ({
    ...d,
    schema: 2,
    steps: Array.isArray(d.steps)
      ? d.steps.map((s: unknown) => {
          if (!s || typeof s !== 'object') return s
          const { action, target } = s as Raw
          if (typeof target !== 'string' || isPageAction(action as Action)) return s
          return { ...(s as Raw), target: legacyTarget(target) }
        })
      : d.steps,
  }),
}

/** Schema version of raw stored data. Unversioned data is version 0. */
export const schemaOf = (raw: unknown) => {
  const v = raw && typeof raw === 'object' ? (raw as Raw).schema : undefined
  return typeof v === 'number' ? v : 0
}

/** Structurally upgrades raw definition data to SCHEMA_VERSION, keeping every other field. */
export function upgrade<T extends object>(raw: T): T & { schema: number } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('Invalid test definition')
  let d = { ...raw } as Raw,
    v = schemaOf(d)
  if (!Number.isInteger(v) || v < 0) throw Error('Unknown test definition version')
  if (v > SCHEMA_VERSION) throw Error('This test was saved by a newer version of Mellow')
  for (; v < SCHEMA_VERSION; v++) d = migrations[v](d)
  return d as T & { schema: number }
}

function check<T>(schema: z.ZodType<T>, raw: unknown): T {
  const r = schema.safeParse(upgrade(raw as object))
  if (r.success) return r.data
  const issue = r.error.issues[0]
  const at = issue.path[0] === 'steps' && typeof issue.path[1] === 'number'
  throw Error((at ? 'Step ' + ((issue.path[1] as number) + 1) + ': ' : '') + issue.message)
}

/** Upgrade and validate a definition, e.g. an editor draft before saving. Drops library fields. */
export const parseDefinition = (raw: unknown): Definition => check(definition, raw)

/** Upgrade and validate a stored test loaded from the workspace. */
export const loadTest = (raw: unknown): Test => check(storedTest, raw)
