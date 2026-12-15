import { z } from 'zod'

// Versioned JSON test definition shared by the editor (src/main.tsx), the service (server/index.ts)
// and the runner (server/engine.ts). Browser-safe: no Node imports.
//
// Evolving the format:
// - Optional, additive fields (e.g. a step `disabled` flag or `timeout`) can be added to the step
//   schema without a version bump: older definitions simply lack them.
// - Changing the shape or meaning of existing fields (e.g. a structured target, variable references
//   in values, checks with typed expectations) bumps SCHEMA_VERSION and adds a migration from the
//   previous version to `migrations`. Stored tests and run snapshots upgrade on service start.
//
// Versions: 0 unversioned. 1 stable step IDs. 2 variable references (`{{name}}`) in step values.

/** Current definition format. Stored as `schema`; `version` on a Test is its edit revision. */
export const SCHEMA_VERSION = 2

/** Constrained action set for the first release. */
export const actions = [
  'Open',
  'Click',
  'Fill',
  'Select',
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

const stepFields = {
  action: z.enum(actions),
  /** Open/Check URL: path or URL. Others: exact text, label, button name, #id or css=… */
  target: z.string().trim().min(1, 'Enter a target for every step').max(2000),
  /** Fill text, Select option(s), Press key or expected text for Check text. Empty otherwise.
   * May contain variable references, see `resolve`. */
  value: z.string().max(4000),
}
export const step = z.object({ id: stepId, ...stepFields })
/** A step before it has an ID, as sent by the recorder. */
export const stepDraft = z.object(stepFields)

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
/** Library organisation. Kept beside the definition: changing it never bumps the edit revision. */
export const library = z.object({
  folder: z.string().trim().max(80).optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
  /** When the test was archived. Archived tests are hidden by default and do not run. */
  archived: z.number().optional(),
})
/** A stored test: the definition plus its library identity, organisation and edit revision. */
export const storedTest = definition.extend({
  id: z.string(),
  version: z.number().int().min(0),
  updated: z.number(),
  ...library.shape,
})

export type Step = z.infer<typeof step>
export type StepDraft = z.infer<typeof stepDraft>
export type Definition = z.infer<typeof definition>
export type Test = z.infer<typeof storedTest>
export type Library = z.infer<typeof library>

/** A fresh random step ID for new or recorded steps. */
export const newStepId = () => crypto.randomUUID().replaceAll('-', '').slice(0, 12)

/** A new step with a fresh ID. */
export const createStep = (fields: StepDraft): Step => ({ id: newStepId(), ...fields })

/** The same steps with fresh IDs, for an independent copy of a test. */
export const copySteps = (steps: Step[]): Step[] =>
  steps.map(({ id: _, ...fields }) => ({ ...fields, id: newStepId() }))

/** Validate folder and tags. Blank folders and tags are dropped and duplicate tags merged. */
export function organise(raw: unknown): Pick<Library, 'folder' | 'tags'> {
  const r = raw && typeof raw === 'object' ? (raw as Raw) : {}
  const { folder, tags } = library.pick({ folder: true, tags: true }).parse({
    folder: r.folder || undefined,
    tags: Array.isArray(r.tags)
      ? r.tags.filter((t) => typeof t !== 'string' || t.trim())
      : r.tags || undefined,
  })
  const unique = [...new Set(tags)]
  return { ...(folder ? { folder } : {}), ...(unique.length ? { tags: unique } : {}) }
}

/** Environment variable name, referenced from step values as `{{name}}`. */
export const variableName = z
  .string()
  .regex(
    /^[A-Za-z_]\w{0,63}$/,
    'Variable names use letters, digits or _ and do not start with a digit',
  )

// `{{name}}` refers to a variable; `\{{` is a literal `{{`.
const reference = /\\\{\{|\{\{\s*([A-Za-z_]\w{0,63})\s*\}\}/g

/** A value that refers to the named variable. */
export const variable = (name: string) => '{{' + name + '}}'

/** A value that is exactly `text`, with anything that looks like a reference escaped. */
export const literal = (text: string) => text.replaceAll('{{', '\\{{')

/** Names of the variables a value or test refers to, in order of first use. */
export const variablesIn = (...values: string[]) => [
  ...new Set(values.flatMap((v) => [...v.matchAll(reference)].flatMap((m) => m[1] ?? []))),
]

/** Substitute variables at run time. Fails on a reference the environment does not define. */
export function resolve(value: string, vars: Record<string, string> = {}) {
  return value.replace(reference, (_, name?: string) => {
    if (!name) return '{{'
    if (!Object.hasOwn(vars, name))
      throw Error('Variable “' + name + '” is not set in this environment')
    return vars[name]
  })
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
  // 1: values become templates. Escape text that would now read as a variable reference.
  1: (d) => ({
    ...d,
    schema: 2,
    steps: Array.isArray(d.steps)
      ? d.steps.map((s) =>
          s && typeof s === 'object' && typeof (s as Raw).value === 'string'
            ? { ...(s as Raw), value: literal((s as Raw).value as string) }
            : s,
        )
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
