import { z } from 'zod'
import { caseSchema } from './caseSchema.ts'

// Versioned JSON test definition shared by the editor (src/main.tsx), the service (server/index.ts)
// and the runner (server/engine.ts). Browser-safe: no Node imports.
//
// Evolving the format:
// - Optional, additive fields (e.g. a step `disabled` flag or `timeout`) can be added to the step
//   schema without a version bump: older definitions simply lack them.
// - Changing the shape or meaning of existing fields (e.g. checks with typed expectations) bumps
//   SCHEMA_VERSION and adds a migration from the previous version to `migrations`. Stored tests
//   and run snapshots upgrade on service start.
//
// Versions: 0 unversioned. 1 stable step IDs. 2 variable references (`{{name}}`) in step values.
// 3 structured element targets instead of target strings. Check value, Check count and
// Check request were added to schema 3 as new step kinds, without changing existing steps.
// 4 requires case-aware readers so old runners cannot silently run every path together.
// 5 element targets may name the frame they are in (`target.frame`). Older runners would look
// for those elements in the main frame, so they must not read schema 5 tests.
// 6 adds Hover, Upload file (with its file kept in the step) and Drag (with a destination `to`).
// Older services refuse schema 6 tests instead of failing on, or skipping, steps they cannot run.
// 7 adds Check screenshot (with an optional baseline PNG and max diff % threshold).

/** Current definition format. Stored as `schema`; `version` on a Test is its edit revision. */
export const SCHEMA_VERSION = 7

/** Constrained action set for the first release. */
export const actions = [
  'Open',
  'Click',
  'Fill',
  'Select',
  'Press',
  'Hover',
  'Upload file',
  'Drag',
  'Check text',
  'Check visible',
  'Check value',
  'Check count',
  'Check URL',
  'Check request',
  'Check screenshot',
] as const
export type Action = (typeof actions)[number]

/** Stable step identifier, unique within a test. Survives edits, reorders and runs. */
export const stepId = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,64}$/, 'Step IDs use 1-64 letters, digits, - or _')

/** Actions whose target is a path, URL or URL pattern. Every other action targets an element. */
export const pageActions = ['Open', 'Check URL', 'Check request'] as const
const elementActions = [
  'Click',
  'Fill',
  'Select',
  'Press',
  'Hover',
  'Check text',
  'Check visible',
  'Check value',
] as const
/** Read-only checks. Each one reports its expected and actual values. */
export const checks = [
  'Check text',
  'Check visible',
  'Check value',
  'Check count',
  'Check URL',
  'Check request',
  'Check screenshot',
] as const satisfies readonly Action[]
export const isCheck = (a: Action) => (checks as readonly Action[]).includes(a)
/** HTTP methods a Check request step can expect. Absent means any method. */
export const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const
export const isPageAction = (a: Action) => (pageActions as readonly Action[]).includes(a)

/**
 * How an element target is found, in the recorder's order of preference: accessible role and
 * name, stable test ID (`data-testid`), field label, exact visible text, then CSS selector.
 * `any` is the schema 1 behaviour for plain text: a field label, exact text or button name.
 */
export const locatorKinds = ['role', 'testid', 'label', 'text', 'css', 'any'] as const
export type LocatorKind = (typeof locatorKinds)[number]

/**
 * How a child frame is found within its parent document, in the recorder's order of preference:
 * the frame element's `name` or `title` attribute, a pattern its `src` attribute contains (path
 * only, without query or fragment), then its position among the parent's frames (0-based).
 */
export const frameKinds = ['name', 'title', 'src', 'index'] as const
export type FrameKind = (typeof frameKinds)[number]
export const frameRef = z
  .object({
    by: z.enum(frameKinds),
    value: z.string().trim().min(1, 'Enter a frame name, title, src or index').max(2000),
  })
  .superRefine((f, ctx) => {
    if (f.by === 'index' && !/^\d{1,3}$/.test(f.value))
      ctx.addIssue({ code: 'custom', path: ['value'], message: 'Enter a frame index, e.g. 0' })
  })
export type FrameRef = z.infer<typeof frameRef>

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
    /** Frames to enter from the page, outermost first. Absent for the main frame. */
    frame: z.array(frameRef).min(1).max(8).optional(),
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
  action: z.enum(['Open', 'Check URL']),
  /** Path or URL, resolved against the environment. */
  target: z.string().trim().min(1, 'Enter a target for every step').max(2000),
  /** Unused. Empty. */
  value,
}
const elementStep = {
  action: z.enum(elementActions),
  target,
  /** Fill text, Select option(s), Press key, expected text for Check text or expected value for
   * Check value. Empty otherwise. May contain variable references, see `resolve`. */
  value,
}
/** Checks how many elements the target matches. Exempt from the exactly-one-match rule. */
const countStep = {
  action: z.literal('Check count'),
  target,
  /** Expected number of matching elements. */
  value: z.string().regex(/^\d{1,4}$/, 'Enter the expected number of elements, e.g. 1'),
}
/** Checks that a request made so far in the test completed with the expected status. */
const requestStep = {
  action: z.literal('Check request'),
  /** URL pattern: a path or URL resolved against the environment. `*` matches any characters. */
  target: z.string().trim().min(1, 'Enter a URL pattern, e.g. /basket/*').max(2000),
  /** Expected status, e.g. 200, or a class such as 2xx. */
  value: z.string().regex(/^[1-5](\d\d|xx)$/, 'Enter a status such as 200 or 2xx'),
  /** Expected HTTP method. Absent matches any method. */
  method: z.enum(methods).optional(),
}
/** Largest file an Upload file step may keep, and largest total of a test's files, in bytes. */
export const maxFileBytes = 256 * 1024
export const maxTestFileBytes = 512 * 1024
/** Bytes that a base64 string decodes to. */
export const base64Bytes = (data: string) =>
  (data.length / 4) * 3 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0)
/**
 * A file kept with the step (and so with every published version), so local runs and cloud
 * workers upload the same bytes. Evidence shows only its name and size: run snapshots keep no
 * `data` (server/redact.ts).
 */
export const attachment = z
  .object({
    /** File name only, as the page sees it. */
    name: z
      .string()
      .trim()
      .min(1, 'Choose a file to upload')
      .max(255)
      .regex(/^[^/\\\0-\x1f]+$/, 'Use a file name without folders'),
    /** Media type, e.g. image/png. Absent when unknown. */
    type: z
      .string()
      .regex(/^[\w.+-]{1,60}\/[\w.+-]{1,60}$/, 'Use a media type such as image/png')
      .optional(),
    /** Size in bytes. */
    size: z.number().int().min(0),
    /** Contents, base64. */
    data: z.string().regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/, {
      message: 'The file contents are not valid base64',
    }),
  })
  .superRefine((f, ctx) => {
    if (f.size > maxFileBytes)
      ctx.addIssue({
        code: 'custom',
        path: ['size'],
        message: 'Files to upload can be at most ' + formatBytes(maxFileBytes),
      })
    else if (base64Bytes(f.data) !== f.size)
      ctx.addIssue({ code: 'custom', path: ['size'], message: 'The file size does not match it' })
  })
export type Attachment = z.infer<typeof attachment>
/** Chooses `file` in the target: a file input, or an element that opens a file chooser. */
const uploadStep = {
  action: z.literal('Upload file'),
  target,
  /** Unused. Empty. */
  value: z.literal(''),
  file: attachment,
}
/** Drags the target (source) onto `to` (destination). Both may be in frames. */
const dragStep = {
  action: z.literal('Drag'),
  target,
  /** Unused. Empty. */
  value: z.literal(''),
  to: target,
}
/** Largest baseline PNG a Check screenshot step may keep, and total per test, in bytes. */
export const maxScreenshotBytes = 1024 * 1024
export const maxTestScreenshotBytes = 4 * 1024 * 1024
/** A baseline PNG image kept with a Check screenshot step. Run snapshots strip `data`. */
export const screenshotBaseline = z
  .object({
    width: z.number().int().min(1).optional(),
    height: z.number().int().min(1).optional(),
    size: z.number().int().min(1),
    data: z.string().regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/, {
      message: 'The baseline image is not valid base64',
    }),
  })
  .superRefine((b, ctx) => {
    if (b.size > maxScreenshotBytes)
      ctx.addIssue({
        code: 'custom',
        path: ['size'],
        message: 'Baseline screenshots can be at most ' + formatBytes(maxScreenshotBytes),
      })
    else if (base64Bytes(b.data) !== b.size)
      ctx.addIssue({
        code: 'custom',
        path: ['size'],
        message: 'The baseline image size does not match it',
      })
  })
export type ScreenshotBaseline = z.infer<typeof screenshotBaseline>
/** Compares a viewport ('page') or element screenshot against a saved baseline PNG. */
const screenshotStep = {
  action: z.literal('Check screenshot'),
  target: z.union([z.literal('page'), target]),
  /** Maximum allowed pixel difference percentage, e.g. 0 or 0.5. */
  value: z
    .string()
    .regex(/^(?:100(?:\.0{1,2})?|\d{1,2}(?:\.\d{1,2})?)$/, 'Enter a max diff percentage from 0 to 100, e.g. 0.5'),
  baseline: screenshotBaseline.optional(),
}
/** Editor state kept on every step. Optional and additive: no schema version bump. */
const stepFlags = {
  /** Disabled steps stay in the test but the runner skips them. `false` is stored as absent. */
  disabled: z
    .boolean()
    .transform((v) => v || undefined)
    .optional(),
}
export const step = z.discriminatedUnion('action', [
  z.object({ id: stepId, ...pageStep, ...stepFlags }),
  z.object({ id: stepId, ...elementStep, ...stepFlags }),
  z.object({ id: stepId, ...countStep, ...stepFlags }),
  z.object({ id: stepId, ...requestStep, ...stepFlags }),
  z.object({ id: stepId, ...uploadStep, ...stepFlags }),
  z.object({ id: stepId, ...dragStep, ...stepFlags }),
  z.object({ id: stepId, ...screenshotStep, ...stepFlags }),
])
/** A step before it has an ID, as sent by the recorder. */
export const stepDraft = z.discriminatedUnion('action', [
  z.object(pageStep),
  z.object(elementStep),
  z.object(countStep),
  z.object(requestStep),
  z.object(uploadStep),
  z.object(dragStep),
  z.object(screenshotStep),
])

export const definition = z.object({
  cases: caseSchema.optional(),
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
      // Files are kept in the definition: keep every saved version a modest size.
      const files = steps.reduce((n, s) => n + (s.action === 'Upload file' ? s.file.size : 0), 0)
      if (files > maxTestFileBytes)
        ctx.addIssue({
          code: 'custom',
          message:
            'Files to upload in one test can add up to at most ' + formatBytes(maxTestFileBytes),
        })
      const baselines = steps.reduce(
        (n, s) => n + (s.action === 'Check screenshot' ? (s.baseline?.size ?? 0) : 0),
        0,
      )
      if (baselines > maxTestScreenshotBytes)
        ctx.addIssue({
          code: 'custom',
          message:
            'Baseline screenshots in one test can add up to at most ' +
            formatBytes(maxTestScreenshotBytes),
        })
    }),
})
/** Library organisation. Kept beside the definition: changing it never bumps the edit revision. */
export const library = z.object({
  folder: z.string().trim().max(80).optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
  /** When the test was archived. Archived tests are hidden by default and do not run. */
  archived: z.number().optional(),
})
/** Publishing state, managed by the service (server/publishing.ts). Never set by the editor. */
export const publication = z.object({
  /** Latest published version number. Absent until the test is first published. */
  published: z.number().int().min(1).optional(),
  /** Published version the draft was last based on. */
  base: z.number().int().min(1).optional(),
})
/**
 * A stored test: its autosaved draft definition plus library identity, organisation, edit
 * revision and publishing state. Published versions are stored separately and never change.
 */
export const storedTest = definition.extend({
  id: z.string(),
  version: z.number().int().min(0),
  updated: z.number(),
  ...library.shape,
  ...publication.shape,
})

export type Step = z.infer<typeof step>
export type StepDraft = z.infer<typeof stepDraft>
/** Narrows a step to one whose target is a path or URL. */
export const isPageStep = <T extends StepDraft>(
  s: T,
): s is Extract<T, { action: (typeof pageActions)[number] }> => isPageAction(s.action)
export type Definition = z.infer<typeof definition>
export type Test = z.infer<typeof storedTest>
export type Library = z.infer<typeof library>
export type Publication = z.infer<typeof publication>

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

/** Whether a value has text other than variable references, e.g. a literal typed value. */
export const hasLiteral = (value: string) =>
  value.replace(reference, (m, name?: string) => (name ? '' : m)) !== ''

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

/** Plain-language description of one frame, e.g. “payment” or src “/checkout/card”. */
export function describeFrameRef(f: FrameRef): string {
  const quoted = '“' + f.value + '”'
  switch (f.by) {
    case 'src':
      return 'src ' + quoted
    case 'index':
      return '#' + (Number(f.value) + 1)
    default:
      return quoted
  }
}

/** Plain-language description of a frame path, e.g. frame “checkout” › “payment”. */
export const describeFrame = (path: FrameRef[]) => 'frame ' + path.map(describeFrameRef).join(' › ')

/** Plain-language description of a target, e.g. button “Pay” in frame “payment”. */
export function describeTarget(t: Step['target']): string {
  if (typeof t === 'string') return t
  const quoted = '“' + t.value + '”'
  const where = t.frame?.length ? ' in ' + describeFrame(t.frame) : ''
  switch (t.by) {
    case 'role':
      return t.role + ' ' + quoted + where
    case 'testid':
      return 'test ID ' + quoted + where
    case 'label':
      return 'field ' + quoted + where
    case 'text':
      return 'text ' + quoted + where
    default:
      return t.value + where
  }
}

/** A size for people, e.g. 12 KB or 1.5 MB. */
export function formatBytes(n: number) {
  if (n < 1024) return n + (n === 1 ? ' byte' : ' bytes')
  const kb = n / 1024
  if (kb < 1024) return (kb < 10 ? Math.round(kb * 10) / 10 : Math.round(kb)) + ' KB'
  return Math.round((kb / 1024) * 10) / 10 + ' MB'
}

/** A file to upload as shown everywhere: its name and size, never its contents. */
export const describeFile = (f: Pick<Attachment, 'name' | 'size'>) =>
  '“' + f.name + '” (' + formatBytes(f.size) + ')'

/**
 * What a step acts on, for reports, diffs and lists: its target, plus a drag's destination or an
 * upload's file name and size.
 */
export function describeStepTarget(s: Step): string {
  if (s.action === 'Check screenshot') {
    const what = s.target === 'page' ? 'page' : describeTarget(s.target)
    return s.baseline ? what + ' (≤ ' + s.value + '% diff)' : what + ' (no baseline)'
  }
  const t = describeTarget(s.target)
  if (s.action === 'Drag') return t + ' to ' + describeTarget(s.to)
  if (s.action === 'Upload file') return t + ' · ' + describeFile(s.file)
  return t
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

/** Apply `f` to every object step, leaving anything else for validation to report. */
const mapSteps = (steps: unknown, f: (s: Raw) => Raw) =>
  Array.isArray(steps)
    ? steps.map((s: unknown) => (s && typeof s === 'object' ? f(s as Raw) : s))
    : steps

const escapeValue = (s: Raw) =>
  typeof s.value === 'string' ? { ...s, value: literal(s.value) } : s

/** Upgrades a definition from version `key` to `key + 1`. Never drops data. */
const migrations: Record<number, (d: Raw) => Raw> = {
  3: (d) => ({ ...d, schema: 4 }),
  // 4: element targets gain an optional frame path. Existing targets stay in the main frame.
  4: (d) => ({ ...d, schema: 5 }),
  // 5: Hover, Upload file and Drag steps are added. Existing steps are unchanged.
  5: (d) => ({ ...d, schema: 6 }),
  // 6: Check screenshot is added. Existing steps are unchanged.
  6: (d) => ({ ...d, schema: 7 }),
  // 0: unversioned definitions saved before schema versions existed. Adds stable step IDs.
  0: (d) => ({ ...d, schema: 1, steps: assignIds(d.steps) }),
  // 1: values become templates. Escape text that would now read as a variable reference.
  1: (d) => ({ ...d, schema: 2, steps: mapSteps(d.steps, escapeValue) }),
  // 2: string targets. Element targets become structured target descriptions with the same meaning.
  2: (d) => ({
    ...d,
    schema: 3,
    steps: mapSteps(d.steps, (s) =>
      typeof s.target !== 'string' || isPageAction(s.action as Action)
        ? s
        : { ...s, target: legacyTarget(s.target) },
    ),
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
  // Two unreleased builds each saved a different schema 2. The locator build already stored
  // structured (object) targets but never escaped values; give those values the 1 -> 2 escaping.
  if (
    v === 2 &&
    Array.isArray(d.steps) &&
    d.steps.some((s) => !!s?.target && typeof s.target === 'object')
  )
    d = { ...d, steps: mapSteps(d.steps, escapeValue) }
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
