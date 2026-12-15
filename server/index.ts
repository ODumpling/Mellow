import Fastify from 'fastify'
import files from '@fastify/static'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, unlinkSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { randomUUID as id } from 'node:crypto'
import { z } from 'zod'
import {
  DEFAULT_CONCURRENCY,
  environment,
  active,
  address,
  workspaceSettings,
  type Env,
  type InspectorState,
  type PickerState,
  type Run,
  type WorkspaceSettings,
} from '../src/model.ts'
import {
  SCHEMA_VERSION,
  createStep,
  loadTest,
  organise,
  parseDefinition,
  upgrade,
  step,
  type Library,
  type Publication,
  type Step,
  type Test,
} from '../src/definition.ts'
import { reportIndex, stepEvidence, parseScope } from '../src/report.ts'
import {
  execute,
  openInspector,
  openPicker,
  preview,
  record,
  showTarget,
  type Control,
  type Recorder,
} from './engine.ts'
import { examples, demo, changed } from './demo.ts'
import { reference } from './reference.ts'
import { library, runnable } from './library.ts'
import { needsRestore, restoreSteps, snapshot as savedTest } from './redact.ts'
import { debugOptions, session } from './debugger.ts'
import { risks } from '../src/debugger.ts'
import { publishing, ConflictError } from './publishing.ts'
import { cloudSync, fileStore, type CredentialStore } from './cloud.ts'
import { browserInfo, configureBrowsers, installManaged, type BrowserSetup } from './browser.ts'

/** Built-in demo environments: read only and reset to the current origin on start. */
const builtIn = ['demo', 'fixed', 'changed']

/**
 * `headless` runs the repair picker and the Show in browser inspector without a window (tests).
 * `credentials` keeps the cloud API token: Electron passes the OS credential store; without one, a
 * plain file in the workspace is used and labelled as such. `browser` replaces where the browser
 * is looked for (tests); by default an installed Chrome or Chromium, else Playwright's Chromium.
 */
export async function start(
  port = 4173,
  root = resolve('.mellow'),
  options: { headless?: boolean; credentials?: CredentialStore; browser?: BrowserSetup } = {},
) {
  if (options.browser) configureBrowsers(options.browser)
  const app = Fastify()
  const images = join(root, 'images')
  mkdirSync(images, { recursive: true })
  const db = new DatabaseSync(join(root, 'workspace.sqlite'))
  db.exec('CREATE TABLE IF NOT EXISTS items(kind TEXT,id TEXT PRIMARY KEY,data TEXT)')
  function put<T extends { id: string }>(kind: string, item: T) {
    db.prepare('INSERT OR REPLACE INTO items VALUES(?,?,?)').run(
      kind,
      item.id,
      JSON.stringify(item),
    )
    return item
  }
  function all<T>(kind: string): T[] {
    return db
      .prepare('select data from items where kind=? order by rowid desc')
      .all(kind)
      .map((r) => JSON.parse(String(r.data)))
  }
  function get<T>(kind: string, key: string): T {
    const row = db.prepare('select data from items where kind=? and id=?').get(kind, key)
    if (!row) throw Error('Item no longer exists')
    return JSON.parse(String(row.data))
  }
  // Upgrade stored tests and run snapshots to the current definition format, in place and atomically.
  function migrate() {
    const rows = db
      .prepare(
        `SELECT kind,id,data FROM items WHERE (kind='test' AND IFNULL(json_extract(data,'$.schema'),0)<?)
 OR (kind='run' AND IFNULL(json_extract(data,'$.test.schema'),0)<?)`,
      )
      .all(SCHEMA_VERSION, SCHEMA_VERSION)
    if (!rows.length) return
    const update = db.prepare('UPDATE items SET data=? WHERE kind=? AND id=?')
    db.exec('BEGIN')
    try {
      for (const row of rows) {
        const item = JSON.parse(String(row.data))
        const next = row.kind === 'test' ? upgrade(item) : { ...item, test: upgrade(item.test) }
        update.run(JSON.stringify(next), String(row.kind), String(row.id))
      }
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
  }
  migrate()
  // Validate stored tests on load. An invalid test stays listed so it can be repaired and saved.
  function tests() {
    return all<Test>('test').map((t) => {
      try {
        return loadTest(t)
      } catch (e) {
        console.warn('Test ' + t.id + ' is invalid: ' + (e as Error).message)
        return t
      }
    })
  }
  // Keep evidence and full test snapshots out of the dashboard polling response.
  function summaries() {
    return db
      .prepare(
        `SELECT json_remove(data,'$.frames','$.requests','$.test.steps') AS data
 FROM items WHERE kind='run' ORDER BY json_extract(data,'$.created') DESC`,
      )
      .all()
      .map((row) => JSON.parse(String(row.data)))
  }
  const jobs = new Map<string, Control>()
  const remove = (kind: string, key: string) => {
    db.prepare('delete from items where kind=? and id=?').run(kind, key)
  }
  const store = { put, get, all, remove, jobs }
  function loadSettings(): WorkspaceSettings {
    const saved = all<{ id: string }>('pref').find((p) => p.id === 'settings')
    const parsed = workspaceSettings.safeParse(saved ?? {})
    return parsed.success ? parsed.data : { concurrency: DEFAULT_CONCURRENCY }
  }
  let settings: WorkspaceSettings = loadSettings()
  type PendingRun = { run: Run; ctrl: Control; envId: string }
  const runQueue: PendingRun[] = []
  const activeRuns = new Set<Promise<void>>()
  let runningCount = 0
  function drain() {
    while (runningCount < settings.concurrency && runQueue.length > 0) {
      const next = runQueue.shift()!
      if (next.ctrl.cancel) {
        jobs.delete(next.run.id)
        continue
      }
      runningCount++
      const task = (async () => {
        if (next.ctrl.cancel) return
        try {
          next.ctrl.variables = get<Env>('env', next.envId).variables
        } catch {}
        await execute(next.run, next.ctrl, images, () => put('run', next.run))
      })()
        .catch(console.error)
        .finally(() => {
          jobs.delete(next.run.id)
          activeRuns.delete(task)
          runningCount--
          drain()
        })
      activeRuns.add(task)
    }
  }
  let recording: Awaited<ReturnType<typeof record>> | undefined,
    starting = false,
    steps: Step[] = [],
    recorder: Recorder = {}
  let picker: Awaited<ReturnType<typeof openPicker>> | undefined,
    pickerState: PickerState | undefined
  let inspector: Awaited<ReturnType<typeof openInspector>> | undefined,
    inspectorState: InspectorState | undefined
  let origin = ''
  app.addHook('onRequest', async (req, res) => {
    if (
      'http://' + req.headers.host !== origin ||
      (req.url.startsWith('/api') &&
        (req.headers['x-mellow'] !== '1' || (req.headers.origin && req.headers.origin !== origin)))
    )
      return res.code(403).send()
    res.header('X-Frame-Options', 'DENY').header('Cache-Control', 'no-store')
  })
  app.setErrorHandler((err: Error, _, reply) =>
    err instanceof ConflictError
      ? reply.code(409).send({ message: err.message, conflict: err.conflict })
      : reply
          .code(400)
          .send({ message: err instanceof z.ZodError ? err.issues[0].message : err.message }),
  )
  const versions = publishing(app, store, db, (v) => sync.upload(v))
  const sync = cloudSync(
    app,
    options.credentials ?? fileStore(join(root, 'cloud-credentials.json')),
    versions,
    (test) => all<Test>('test').some((t) => t.id === test),
  )
  app.get('/demo/', async (_, res) => res.type('text/html').send(demo))
  app.get('/fixed/', async (_, res) => res.type('text/html').send(demo))
  app.get('/changed/', async (_, res) => res.type('text/html').send(changed))
  // Slow failure: still in flight when the next step starts, so the report can trace it across steps.
  app.post('/basket/demo/', async (_, res) => {
    await new Promise((resolve) => setTimeout(resolve, 1500))
    return res.code(500).send({ ok: false })
  })
  app.post('/basket/fixed/', async () => ({ ok: true }))
  app.post('/basket/changed/', async () => ({ ok: true }))
  app.get('/api/state', async () => ({
    tests: tests().map(versions.describe),
    envs: all<Env>('env'),
    runs: summaries(),
    settings,
    recording: !!recording || starting,
    paused: !!recording && !!recorder.paused,
    steps,
    picker: pickerState,
    inspector: inspectorState,
  }))
  app.get('/api/settings', async () => settings)
  const saveSettings = async (req: { body: unknown }) => {
    settings = workspaceSettings.parse(req.body)
    put('pref', { ...settings, id: 'settings' })
    drain()
    return settings
  }
  app.post('/api/settings', saveSettings)
  app.put('/api/settings', saveSettings)
  app.post('/api/tests', async (req) => {
    const body = (req.body ?? {}) as Partial<Test>,
      old = body.id ? get<Test>('test', body.id) : null
    if (old && old.version !== body.version)
      throw new ConflictError('This test changed in another window.', { kind: 'draft' })
    // Folder, tags, archive and publishing state change through their own routes, never the editor.
    const { folder, tags, archived, published, base }: Library & Publication = old ?? organise(body)
    return put<Test>('test', {
      ...parseDefinition(body),
      folder,
      tags,
      archived,
      published,
      base,
      id: old?.id || id(),
      version: (old?.version || 0) + 1,
      updated: Date.now(),
    })
  })
  app.post('/api/envs', async (req) => {
    const body = req.body as Env
    if (builtIn.includes(body.id)) throw Error('Built-in environments are read only')
    if (body.id) get('env', body.id)
    return put('env', { ...environment.parse(body), id: body.id || id() })
  })
  app.delete<{ Params: { kind: string; id: string } }>('/api/:kind/:id', async (req) => {
    const { kind, id: key } = req.params
    // Tests are deleted permanently through the confirmed library route.
    if (!['env', 'run'].includes(kind) || builtIn.includes(key)) throw Error('Invalid item')
    const imagesToRemove = new Set<string>()
    if (kind === 'run') {
      if (jobs.has(key)) throw Error('Stop this run before deleting it')
      for (const frame of get<Run>('run', key).frames)
        if (frame.image) imagesToRemove.add(frame.image)
      for (const run of all<Run>('run'))
        if (run.id !== key)
          for (const frame of run.frames) if (frame.image) imagesToRemove.delete(frame.image)
    }
    db.prepare('delete from items where kind=? and id=?').run(kind, key)
    for (const filename of imagesToRemove)
      if (/^[a-f0-9]{64}\.jpg$/.test(filename)) unlinkSync(join(images, filename))
    return { ok: true }
  })
  const runTarget = z.object({
    test: z.string().optional(),
    env: z.string().optional(),
    parent: z.string().optional(),
    /** Run the unpublished draft instead of the latest published version. */
    draft: z.boolean().optional(),
  })
  /** The test and environment a new run uses: the current test, or a report's snapshot. */
  function target(body: z.infer<typeof runTarget>) {
    const parent = body.parent ? get<Run>('run', body.parent) : undefined
    const current = runnable(store, parent?.test.id ?? body.test ?? '')
    // Reruns repeat exactly what the original executed; otherwise see versions.target.
    const { test, published, draft } = parent
      ? rerun(parent, current)
      : versions.target(current, body.draft)
    let env = body.env ? get<Env>('env', body.env) : parent?.env
    if (env && builtIn.includes(env.id)) env = get<Env>('env', env.id)
    if (!env) throw Error('Select an environment')
    return { parent, test, env, published, draft }
  }
  /** A rerun of `parent`: its snapshot is redacted, so the steps redaction changed (recorded in
   * `redactedSteps`; older runs: those holding the placeholder) come from the published version
   * it ran or, for a draft run, the draft only while it is the revision that ran
   * (`test.version`). Otherwise the rerun is refused rather than run with other values. */
  function rerun(parent: Run, current: Test) {
    const ids = parent.redactedSteps
    if (ids ? !ids.length : !parent.test.steps.some(needsRestore)) return parent
    let source: Test['steps'] | undefined
    if (!parent.published) {
      if (current.version === parent.test.version) source = current.steps
    } else
      try {
        source = versions.version(parent.test.id, parent.published).steps
      } catch {}
    const steps = source && restoreSteps(parent.test.steps, source, ids)
    if (!steps)
      throw Error(
        parent.published
          ? 'The original values of this run were redacted and its version is no longer available. Run the test instead.'
          : 'The original values of this run were redacted and its draft has changed since. Run the current draft instead.',
      )
    return { ...parent, test: { ...parent.test, steps } }
  }
  /** Recent runs of a test with step evidence, same environment first. */
  function previous(test: string, env: string): Run[] {
    return db
      .prepare(
        `SELECT data FROM items WHERE kind='run' AND json_extract(data,'$.test.id')=?
 AND json_array_length(data,'$.frames')>0
 ORDER BY json_extract(data,'$.env.id')=? DESC, json_extract(data,'$.created') DESC LIMIT 10`,
      )
      .all(test, env)
      .map((row) => JSON.parse(String(row.data)))
  }
  // The local browser and its version; the download is offered when none is found.
  app.get('/api/browser', async () => browserInfo())
  app.post('/api/browser/install', async () => {
    void installManaged()
    return browserInfo()
  })
  // Run to here warning: steps up to the chosen one that may change data.
  app.post('/api/risks', async (req) => {
    const body = runTarget.extend({ through: z.string() }).parse(req.body)
    const { test, env } = target(body)
    return { risks: risks(test.steps, body.through, previous(test.id, env.id)) }
  })
  app.post('/api/runs', async (req) => {
    const body = runTarget.extend(debugOptions.shape).parse(req.body)
    const { parent, test, env, published, draft } = target(body)
    const debugging = session(test, body, body.through ? previous(test.id, env.id) : undefined)
    // Variable values stay in the environment. Runs resolve them when they start.
    const { variables: _, ...snapshot } = env
    if (jobs.size >= 100) throw Error('Queue full. Wait for existing runs to finish.')
    const run: Run = {
      id: id(),
      test,
      ...(published ? { published } : {}),
      ...(draft ? { draft } : {}),
      env: snapshot,
      parent: parent?.id,
      status: 'Queued',
      created: Date.now(),
      duration: 0,
      frames: [],
      requests: [],
      ...(debugging ? { debug: debugging.debug } : {}),
    }
    const ctrl: Control = { ...debugging?.control }
    jobs.set(run.id, ctrl)
    // Saved without URL queries or literal Fill values; execute rescrubs known secrets as they
    // become known and shows literals typed into fields that are not sensitive.
    const saved = savedTest(run.test, [])
    const queued = put('run', { ...run, test: saved.test, redactedSteps: saved.redactedSteps })
    runQueue.push({ run, ctrl, envId: snapshot.id })
    queueMicrotask(drain)
    return queued
  })
  app.get<{ Params: { id: string } }>('/api/runs/:id', async (req) =>
    get<Run>('run', req.params.id),
  )
  app.get<{ Params: { id: string } }>('/api/runs/:id/index', async (req) =>
    reportIndex(get<Run>('run', req.params.id)),
  )
  app.get<{ Params: { id: string; scope: string } }>('/api/runs/:id/steps/:scope', async (req) =>
    stepEvidence(get<Run>('run', req.params.id), parseScope(req.params.scope)),
  )
  app.post<{ Params: { id: string; action: string } }>('/api/runs/:id/:action', async (req) => {
    const { id: key, action } = req.params,
      ctrl = jobs.get(key)
    if (!ctrl) throw Error('This run has finished')
    if (action === 'stop') {
      ctrl.cancel = true
      const r = get<Run>('run', key)
      if (r.status === 'Queued') {
        put('run', { ...r, status: 'Cancelled' })
        const idx = runQueue.findIndex((item) => item.run.id === key)
        if (idx >= 0) {
          runQueue.splice(idx, 1)
          jobs.delete(key)
        }
      }
      await ctrl.browser?.close()
    } else if (['pause', 'step', 'resume'].includes(action)) {
      ctrl.once = action === 'step'
      ctrl.paused = action === 'pause'
    } else throw Error('Unknown command')
    return { ok: true }
  })
  library(app, store)
  app.post('/api/record', async (req) => {
    if (recording || starting) throw Error('Recorder is busy')
    if (pickerState) throw Error('Close the repair picker first')
    if (inspectorState) throw Error('Close the Show in browser window first')
    // Start from the test's Open path, or from the environment's base URL with a new Open step.
    const { env, path } = z.object({ env: z.string(), path: z.string().optional() }).parse(req.body)
    const base = get<Env>('env', env).url
    const url = address(base, path ?? '.')
    starting = true
    steps = path === undefined ? [createStep({ action: 'Open', target: '.', value: '' })] : []
    recorder = { base }
    try {
      recording = await record(
        url,
        steps,
        () => {
          recording = undefined
        },
        false,
        recorder,
      )
      return { ok: true }
    } finally {
      starting = false
    }
  })
  app.post('/api/record/pause', async (req) => {
    const { paused } = z.object({ paused: z.boolean() }).parse(req.body)
    if (!recording) throw Error('Recording has finished')
    recorder.paused = paused
    return { paused }
  })
  app.post('/api/finish', async () => {
    await recording?.close()
    return steps
  })
  // Picker: replay the steps before a broken step in a visible browser and pick a new target, or,
  // without `step`, replay every step and pick an element for a new check. The service never saves
  // the pick; the editor saves it after the tester confirms.
  app.post('/api/picker', async (req) => {
    if (pickerState || inspectorState || recording || starting)
      throw Error('Close the open browser first')
    const body = z
      .object({
        env: z.string(),
        steps: z.array(step).min(1).max(200),
        step: z.string().optional(),
      })
      .parse(req.body)
    const index =
      body.step === undefined ? body.steps.length : body.steps.findIndex((s) => s.id === body.step)
    const env = get<Env>('env', body.env)
    const state: PickerState = (pickerState = { step: body.step, status: 'opening' })
    try {
      picker = await openPicker(
        env.url,
        body.steps,
        index,
        state,
        () => {
          if (pickerState === state) pickerState = picker = undefined
        },
        options.headless,
        env.variables,
      )
      return { ok: true }
    } catch (e) {
      pickerState = undefined
      throw e
    }
  })
  app.post('/api/picker/choose', async (req) => {
    const { choice } = z.object({ choice: z.number().int().min(0) }).parse(req.body)
    const candidate = pickerState?.candidates?.[choice]
    if (!picker || !candidate) throw Error('Pick an element first')
    pickerState!.choice = choice
    await preview(picker.page, candidate)
    return { ok: true }
  })
  app.post('/api/picker/close', async () => {
    await picker?.browser.close()
    pickerState = picker = undefined
    return { ok: true }
  })
  // Show in browser: replay the steps before the selected step in a visible browser, then highlight
  // the selected step's target there. Selecting another step highlights it in the open page.
  app.post('/api/inspect/open', async (req) => {
    if (pickerState || recording || starting) throw Error('Close the open browser first')
    const body = z
      .object({ env: z.string(), steps: z.array(step).min(1).max(200), step: z.string() })
      .parse(req.body)
    const index = body.steps.findIndex((s) => s.id === body.step)
    const env = get<Env>('env', body.env)
    await inspector?.browser.close()
    const state: InspectorState = (inspectorState = { step: body.step, status: 'opening' })
    try {
      inspector = await openInspector(
        env.url,
        body.steps,
        index,
        () => {
          if (inspectorState === state) inspectorState = inspector = undefined
        },
        options.headless,
        env.variables,
      )
      state.status = 'ready'
      const s = body.steps[index]
      if (typeof s.target !== 'string')
        state.matches = await showTarget(inspector.page, s.target, 'Step ' + (index + 1))
      return state
    } catch (e) {
      if (inspectorState === state) inspectorState = undefined
      throw e
    }
  })
  // Highlight a step's target in the open browser: Show in browser, else the recorder window.
  app.post('/api/inspect', async (req) => {
    const body = z.object({ step, index: z.number().int().min(0) }).parse(req.body)
    const page = inspector?.page ?? recording?.contexts()[0]?.pages()[0]
    if (!page || page.isClosed()) return { open: false }
    const s = body.step
    // Page steps (Open, Check URL) have no element to show: this clears the previous highlight.
    const shown = await showTarget(
      page,
      typeof s.target === 'string' ? undefined : s.target,
      'Step ' + (body.index + 1),
    )
    const matches = typeof s.target === 'string' ? undefined : shown
    if (inspector && inspectorState) Object.assign(inspectorState, { step: s.id, matches })
    return { open: true, step: s.id, matches }
  })
  app.post('/api/inspect/close', async () => {
    await inspector?.browser.close()
    inspectorState = inspector = undefined
    return { ok: true }
  })
  await app.register(files, { root: resolve('dist') })
  // Images are content-addressed, so a prefetched image is reused when its step is shown.
  await app.register(files, {
    root: images,
    prefix: '/images/',
    decorateReply: false,
    maxAge: '365d',
    immutable: true,
  })
  await app.register(reference)
  app.addHook('onClose', async () => {
    runQueue.length = 0
    for (const c of jobs.values()) {
      c.cancel = true
      await c.browser?.close()
    }
    await recording?.close()
    await picker?.browser.close()
    await inspector?.browser.close()
    await Promise.allSettled(activeRuns)
    db.close()
  })
  origin = await app.listen({ port, host: '127.0.0.1' })
  if (!all('init').length) {
    put('init', { id: 'init' })
    for (const [name, extra] of examples.slice().reverse())
      put<Test>('test', {
        ...parseDefinition({ name, steps: [{ action: 'Open', target: '.', value: '' }, ...extra] }),
        id: id(),
        version: 1,
        updated: Date.now(),
      })
  }
  versions.migrate()
  for (const [key, name] of [
    ['changed', 'Demo · Changed'],
    ['fixed', 'Demo · Fixed'],
    ['demo', 'Demo · Staging'],
  ]) {
    const existing = all<Env>('env').find((e) => e.id === key)
    if (!existing || existing.url !== origin + '/' + key + '/')
      put('env', { id: key, name, url: origin + '/' + key + '/' })
  }
  for (const run of summaries())
    if (active(run))
      put('run', { ...get<Run>('run', run.id), status: 'Cancelled', error: 'Service restarted' })
  // Test hooks: the open repair picker and Show in browser pages.
  return { origin, app, picker: () => picker?.page, inspector: () => inspector?.page }
}
if (process.argv[1]?.endsWith('index.ts'))
  start(Number(process.env.PORT || 4173), process.env.MELLOW_WORKSPACE || undefined).then(
    ({ origin }) => console.log('Mellow ready at ' + origin),
  )
