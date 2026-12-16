import Fastify from 'fastify'
import files from '@fastify/static'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, rmSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { randomUUID as id } from 'node:crypto'
import { z } from 'zod'
import {
  DEFAULT_CONCURRENCY,
  environment,
  active,
  address,
  bodyExcerpts,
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
  variableName,
  variablesIn,
  step,
  type Library,
  type Publication,
  type Step,
  type Test,
} from '../src/definition.ts'
import { expandCases, validateDataset } from '../src/cases.ts'
import { datasetSchema } from '../src/caseSchema.ts'
import type { Dataset } from '../src/caseTypes.ts'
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
  type RecordFrom,
} from './engine.ts'
import {
  examples,
  demo,
  changed,
  checkout,
  changedCheckout,
  payment,
  studio,
  changedStudio,
} from './demo.ts'
import { reference } from './reference.ts'
import { library, runnable } from './library.ts'
import { suiteRoutes, suites } from './suites.ts'
import { DEFAULT_PROJECT, projects, scoped } from './projects.ts'
import { redactCaseInfo, needsRestore, restoreSteps, snapshot as savedTest } from './redact.ts'
import { debugOptions, session } from './debugger.ts'
import { risks, warning } from '../src/debugger.ts'
import { publishing, ConflictError } from './publishing.ts'
import { cloudSync, fileStore, type CredentialStore } from './cloud.ts'
import { secretFileStore, secretsFile, secretVault, type SecretStore } from './secrets.ts'
import { migrationCandidates, recordedSecrets } from '../src/secrets.ts'
import {
  browserInfo,
  browserOptions,
  configureBrowsers,
  installManaged,
  preferBrowser,
  type BrowserSetup,
} from './browser.ts'
import type { BrowserPreference } from '../src/browser.ts'

/** Built-in demo environments: read only and reset to the current origin on start. */
const builtIn = ['demo', 'fixed', 'changed']

/**
 * `headless` runs the recorder, the repair picker and the Show in browser inspector without a
 * window (tests).
 * `credentials` keeps the cloud API token: Electron passes the OS credential store; without one, a
 * plain file in the workspace is used and labelled as such. `secrets` keeps the values of secret
 * variables the same way (server/secrets.ts). `browser` replaces where the browser is looked for
 * (tests); by default an installed Chrome or Chromium, else Playwright's Chromium.
 */
export async function start(
  port = 4173,
  root = resolve('.mellow'),
  options: {
    headless?: boolean
    credentials?: CredentialStore
    secrets?: SecretStore
    browser?: BrowserSetup
  } = {},
) {
  if (options.browser) configureBrowsers(options.browser)
  const app = Fastify()
  const images = join(root, 'images')
  mkdirSync(images, { recursive: true })
  const db = new DatabaseSync(join(root, 'workspace.sqlite'))
  // Overwrite deleted content with zeros, so a plain value moved to the secret store does not
  // linger in free space of the database file.
  db.exec('PRAGMA secure_delete=ON')
  db.exec('CREATE TABLE IF NOT EXISTS items(kind TEXT,id TEXT PRIMARY KEY,data TEXT)')
  // Tests, environments, suites and runs belong to one project (server/projects.ts); everything
  // that existed before projects belongs to the default one. Preferences and markers are shared.
  if (
    !db
      .prepare('PRAGMA table_info(items)')
      .all()
      .some((c) => c.name === 'project')
  )
    db.exec(`ALTER TABLE items ADD COLUMN project TEXT NOT NULL DEFAULT '${DEFAULT_PROJECT}'`)
  let project = DEFAULT_PROJECT
  const where = (kind: string) => (scoped(kind) ? ' and project=?' : '')
  const args = (kind: string) => (scoped(kind) ? [project] : [])
  /** Saves an item. A new item joins the current project (or `owner`); an existing one stays in
   * its own, so a run that finishes after switching projects is saved where it started. Replacing
   * the row keeps lists newest first. */
  function put<T extends { id: string }>(kind: string, item: T, owner = project) {
    db.prepare(
      'INSERT OR REPLACE INTO items(kind,id,data,project) VALUES(?,?,?,COALESCE((SELECT project FROM items WHERE id=?),?))',
    ).run(kind, item.id, JSON.stringify(item), item.id, owner)
    return item
  }
  function all<T>(kind: string): T[] {
    return db
      .prepare('select data from items where kind=?' + where(kind) + ' order by rowid desc')
      .all(kind, ...args(kind))
      .map((r) => JSON.parse(String(r.data)))
  }
  function get<T>(kind: string, key: string): T {
    const row = db
      .prepare('select data from items where kind=? and id=?' + where(kind))
      .get(kind, key, ...args(kind))
    if (!row) throw Error('Item no longer exists')
    return JSON.parse(String(row.data))
  }
  /** An item of any project, for work that outlives a switch such as a queued run. */
  function anywhere<T>(kind: string, key: string): T
  function anywhere<T>(kind: string, key: string, optional: true): T | undefined
  function anywhere<T>(kind: string, key: string, optional = false) {
    const row = db.prepare('select data from items where kind=? and id=?').get(kind, key)
    if (!row && !optional) throw Error('Item no longer exists')
    return row ? (JSON.parse(String(row.data)) as T) : undefined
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
  // Keep evidence and full test snapshots out of the dashboard polling response. The current
  // project's runs, or every project's.
  function summaries(everywhere = false) {
    return db
      .prepare(
        `SELECT json_remove(data,'$.frames','$.requests','$.test.steps') AS data
 FROM items WHERE kind='run'${everywhere ? '' : ' AND project=?'}
 ORDER BY json_extract(data,'$.created') DESC`,
      )
      .all(...(everywhere ? [] : [project]))
      .map((row) => JSON.parse(String(row.data)))
  }
  const jobs = new Map<string, Control>()
  const remove = (kind: string, key: string) => {
    db.prepare('delete from items where kind=? and id=?' + where(kind)).run(
      kind,
      key,
      ...args(kind),
    )
  }
  const store = { put, get, all, remove, jobs, project: () => project }
  /** Deletes screenshots no remaining run shows. Images are shared by every project's runs. */
  function pruneImages(candidates: Set<string>) {
    if (!candidates.size) return
    for (const row of db.prepare("select data from items where kind='run'").all())
      for (const frame of (JSON.parse(String(row.data)) as Run).frames ?? []) {
        if (frame.image) candidates.delete(frame.image)
        if (frame.baselineImage) candidates.delete(frame.baselineImage)
        if (frame.diffImage) candidates.delete(frame.diffImage)
      }
    for (const filename of candidates)
      if (/^[a-f0-9]{64}\.(?:jpg|png)$/.test(filename))
        rmSync(join(images, filename), { force: true })
  }
  // A new workspace, before the demo is added: its default project is the demo project.
  const fresh = !db.prepare('SELECT 1 FROM items LIMIT 1').get()
  const workspaces = projects(
    app,
    store,
    db,
    () => project,
    (next) => {
      project = next
    },
    () =>
      recording || starting
        ? 'Finish recording before switching projects'
        : pickerState
          ? 'Close the repair picker before switching projects'
          : inspectorState
            ? 'Close the Show in browser window before switching projects'
            : undefined,
    {
      fresh,
      active: (run) => jobs.has(run),
      erased: async (envs, runs) => {
        for (const env of envs) await vault.remove(env)
        pruneImages(
          new Set((runs as Run[]).flatMap((r) => (r.frames ?? []).flatMap((f) => f.image ?? []))),
        )
      },
    },
  )
  // The browser and profile chosen in Settings, kept in the workspace.
  preferBrowser(
    all<BrowserPreference & { id: string }>('pref').find((p) => p.id === 'browser') ?? {},
  )
  function loadSettings(): WorkspaceSettings {
    const saved = all<{ id: string }>('pref').find((p) => p.id === 'settings')
    const parsed = workspaceSettings.safeParse(saved ?? {})
    return parsed.success ? parsed.data : { concurrency: DEFAULT_CONCURRENCY }
  }
  let settings: WorkspaceSettings = loadSettings()
  const vault = secretVault(options.secrets ?? secretFileStore(join(root, secretsFile)))
  /** Every value a run, picker or inspector can use: plain variables, then set secrets. */
  async function variablesOf(env: Env) {
    const secrets = env.secrets?.length ? await vault.values(env.id) : {}
    return { variables: { ...env.variables, ...secrets }, secrets: Object.values(secrets) }
  }
  /** Environments as the editor sees them: secret names and which are set, never their values.
   * An unavailable secret store shows every secret as not set; saving one reports the error. */
  function environments() {
    return Promise.all(
      all<Env>('env').map(async (e) =>
        e.secrets?.length
          ? { ...e, secretsSet: await vault.names(e.id).catch(() => [] as string[]) }
          : e,
      ),
    )
  }
  /** Plain variables kept plain after the migration offer, as `env:name`. */
  const kept = () =>
    all<{ id: string; kept?: string[] }>('pref').find((p) => p.id === 'secret-migration')?.kept ??
    []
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
          // The run's own environment, even after switching to another project.
          const env = anywhere<Env>('env', next.envId)
          next.ctrl.variables = env.variables
          // Secret values are known secrets from the start: redacted wherever they show up.
          const { variables, secrets } = await variablesOf(env)
          next.ctrl.variables = variables
          next.ctrl.secrets = [...(next.ctrl.secrets ?? []), ...secrets]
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
    recorder: Recorder = {},
    recordingEnv = ''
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
  app.get('/demo/checkout', async (_, res) => res.type('text/html').send(checkout))
  app.get('/fixed/checkout', async (_, res) => res.type('text/html').send(checkout))
  app.get('/changed/checkout', async (_, res) => res.type('text/html').send(changedCheckout))
  app.get('/demo/studio', async (_, res) => res.type('text/html').send(studio))
  app.get('/fixed/studio', async (_, res) => res.type('text/html').send(studio))
  app.get('/changed/studio', async (_, res) => res.type('text/html').send(changedStudio))
  // The card form is the one page the demo checkout embeds, so only it may be framed.
  for (const path of ['/demo/payment', '/fixed/payment', '/changed/card'])
    app.get(path, async (_, res) =>
      res.header('X-Frame-Options', 'SAMEORIGIN').type('text/html').send(payment),
    )
  // Slow failure: still in flight when the next step starts, so the report can trace it across steps.
  // Its JSON error carries a credential-named field, so an approved excerpt shows it redacted.
  app.post('/basket/demo/', async (_, res) => {
    await new Promise((resolve) => setTimeout(resolve, 1500))
    return res.code(500).send({
      ok: false,
      error: 'Basket service unavailable: stock lookup timed out',
      sessionToken: 'demo-' + id(),
    })
  })
  app.post('/basket/fixed/', async () => ({ ok: true }))
  app.post('/basket/changed/', async () => ({ ok: true }))
  app.get('/api/state', async () => ({
    // Read the project's lists before awaiting secret names, so a switch meanwhile cannot mix them.
    ...workspaces.state(),
    tests: tests().map(versions.describe),
    migrations: migrationCandidates(all<Env>('env'), kept(), builtIn),
    runs: summaries(),
    suites: suites(store),
    envs: await environments(),
    secretStore: { label: vault.label, secure: vault.secure },
    settings,
    recording: !!recording || starting,
    paused: !!recording && !!recorder.paused,
    steps,
    ...(recording ? { place: recorder.place, replayFailed: recorder.failed } : {}),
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
  // Dataset IDs are client-generated, so keep their namespace separate from items.
  db.exec(
    'CREATE TABLE IF NOT EXISTS datasets(id TEXT PRIMARY KEY, revision INTEGER NOT NULL, data TEXT NOT NULL)',
  )
  if (
    !db
      .prepare('PRAGMA table_info(datasets)')
      .all()
      .some((c) => c.name === 'project')
  )
    db.exec(`ALTER TABLE datasets ADD COLUMN project TEXT NOT NULL DEFAULT '${DEFAULT_PROJECT}'`)
  app.get('/api/datasets', async () =>
    db
      .prepare('SELECT data FROM datasets WHERE project=? ORDER BY rowid DESC')
      .all(project)
      .map((row) => JSON.parse(String(row.data)) as Dataset),
  )
  app.put<{ Params: { id: string } }>('/api/datasets/:id', async (req, reply) => {
    const dataset = datasetSchema.parse(req.body)
    if (dataset.id !== req.params.id) throw Error('Dataset ID does not match the URL')
    validateDataset(dataset)
    const saved = { ...dataset, revision: dataset.revision + 1 }
    const data = JSON.stringify(saved)
    const result =
      dataset.revision === 0
        ? db
            .prepare('INSERT OR IGNORE INTO datasets(id,revision,data,project) VALUES(?,?,?,?)')
            .run(saved.id, saved.revision, data, project)
        : db
            .prepare(
              'UPDATE datasets SET revision=?,data=? WHERE id=? AND revision=? AND project=?',
            )
            .run(saved.revision, data, saved.id, dataset.revision, project)
    if (!result.changes)
      return reply
        .code(409)
        .send({ message: 'This dataset changed in another window. Reload it before saving.' })
    return saved
  })
  // Save an environment. `secretValues` sets (text) or clears (null) secret values. They go to
  // the secret store before the environment is saved, and never into the workspace.
  app.post('/api/envs', async (req) => {
    const owner = project
    const body = req.body as Env & { secretValues?: unknown }
    if (builtIn.includes(body.id)) throw Error('Built-in environments are read only')
    const old = body.id ? get<Env>('env', body.id) : undefined
    const env = environment.parse(body)
    const values = z
      .record(variableName, z.string().min(1, 'Enter a value or clear it').max(4000).nullable())
      .optional()
      .parse(body.secretValues)
    const names = env.secrets ?? []
    const both = names.find((name) => Object.hasOwn(env.variables ?? {}, name))
    if (both) throw Error(both + ' is both a plain and a secret variable')
    if (names.length + Object.keys(env.variables ?? {}).length > 100)
      throw Error('Use up to 100 variables')
    const stray = Object.keys(values ?? {}).find((name) => !names.includes(name))
    if (stray) throw Error(stray + ' is not a secret variable')
    const key = old?.id ?? id()
    if (values || old?.secrets?.length) await vault.update(key, values ?? {}, names)
    const saved = put<Env>(
      'env',
      { ...env, secrets: names.length ? names : undefined, id: key },
      owner,
    )
    return names.length ? { ...saved, secretsSet: await vault.names(key) } : saved
  })
  // Move plain variables with secret-like names to the secret store, or keep them plain.
  app.post('/api/envs/migrate', async (req) => {
    const pick = z.array(z.object({ env: z.string(), name: variableName }))
    const body = z.object({ migrate: pick.default([]), keep: pick.default([]) }).parse(req.body)
    for (const key of new Set(body.migrate.map((m) => m.env))) {
      if (builtIn.includes(key)) throw Error('Built-in environments are read only')
      const env = get<Env>('env', key)
      const variables = { ...env.variables }
      const moved: Record<string, string> = {}
      for (const { name } of body.migrate.filter((m) => m.env === key))
        if (Object.hasOwn(variables, name)) {
          moved[name] = variables[name]
          delete variables[name]
        }
      if (!Object.keys(moved).length) continue
      await vault.update(key, moved)
      put<Env>('env', {
        ...env,
        variables,
        secrets: [...new Set([...(env.secrets ?? []), ...Object.keys(moved)])],
      })
    }
    if (body.keep.length)
      put('pref', {
        id: 'secret-migration',
        kept: [...new Set([...kept(), ...body.keep.map((m) => m.env + ':' + m.name)])],
      })
    return { migrations: migrationCandidates(all<Env>('env'), kept(), builtIn) }
  })
  app.delete<{ Params: { kind: string; id: string } }>('/api/:kind/:id', async (req) => {
    const { kind, id: key } = req.params
    // Tests are deleted permanently through the confirmed library route.
    if (!['env', 'run'].includes(kind) || builtIn.includes(key)) throw Error('Invalid item')
    const imagesToRemove = new Set<string>()
    get(kind, key)
    if (kind === 'run') {
      if (jobs.has(key)) throw Error('Stop this run before deleting it')
      for (const frame of get<Run>('run', key).frames)
        if (frame.image) imagesToRemove.add(frame.image)
    }
    remove(kind, key)
    if (kind === 'env') await vault.remove(key)
    pruneImages(imagesToRemove)
    return { ok: true }
  })
  const runTarget = z.object({
    test: z.string().optional(),
    env: z.string().optional(),
    parent: z.string().optional(),
    caseIds: z.array(z.string().min(1)).min(1).optional(),
    refreshDates: z.boolean().optional(),
    /** Run the unpublished draft instead of the latest published version. */
    draft: z.boolean().optional(),
  })
  /** The test and environment a new run uses: the current test, or a report's snapshot. */
  function target(body: z.infer<typeof runTarget>) {
    const parent = body.parent ? get<Run>('run', body.parent) : undefined
    const current = runnable(store, parent?.test.id ?? body.test ?? '')
    let env = body.env ? get<Env>('env', body.env) : parent?.env
    if (env && builtIn.includes(env.id)) env = get<Env>('env', env.id)
    if (!env) throw Error('Select an environment')
    const { test, published, draft } = parent ?? versions.target(current, body.draft)
    if (
      parent &&
      body.caseIds &&
      (body.caseIds.length !== 1 || body.caseIds[0] !== parent.caseInfo?.id)
    )
      throw Error('A retry must use the original case')
    if (!parent && body.caseIds && !test.cases)
      throw Error('This test no longer has the selected cases')
    const rows = parent
      ? [rerun(parent, current, env, body.refreshDates)]
      : expandCases(test, { ids: body.caseIds, at: Date.now(), timeZone: env.timeZone })
    if (!rows.length) throw Error('Select at least one case')
    return { parent, rows, env, published, draft }
  }
  /** Restore only from the exact source revision. For a case, compile its assigned
   * path before restoring steps so no template values can replace bound inputs. */
  function rerun(parent: Run, current: Test, env: Env, refreshDates = false) {
    const { test, caseInfo, redactedSteps: ids } = parent
    const refresh = refreshDates && !!caseInfo
    if (!refresh && (ids ? !ids.length : !test.steps.some(needsRestore))) return { test, caseInfo }
    let source
    if (parent.published) {
      try {
        source = versions.version(test.id, parent.published)
      } catch {}
    } else if (current.version === test.version) source = current
    if (!source)
      throw Error(
        refresh
          ? 'The original case revision is no longer available to recalculate dates.'
          : parent.published
            ? 'The original values of this run were redacted and its version is no longer available. Run the test instead.'
            : 'The original values of this run were redacted and its draft has changed since. Run the current draft instead.',
      )
    let original = source.steps,
      info = caseInfo
    if (caseInfo) {
      if (!source.cases) throw Error('The original case is no longer available')
      const [row] = expandCases(
        { ...test, ...parseDefinition(source) },
        {
          ids: [caseInfo.id],
          at: refresh ? Date.now() : caseInfo.at,
          timeZone: refresh ? env.timeZone : caseInfo.timeZone,
        },
      )
      if (row?.caseInfo?.id !== caseInfo.id) throw Error('The original case is no longer available')
      if (refresh) return row
      original = row.test.steps
      info = row.caseInfo
    }
    const steps = restoreSteps(test.steps, original, ids)
    if (!steps) throw Error('The original steps are no longer available')
    return { test: { ...test, steps }, caseInfo: info }
  }
  /** Recent runs of a test with step evidence, same environment first. */
  function previous(test: string, env: string, caseId?: string): Run[] {
    return db
      .prepare(
        `SELECT data FROM items WHERE kind='run' AND json_extract(data,'$.test.id')=?
 AND json_extract(data,'$.caseInfo.id') IS ? AND json_array_length(data,'$.frames')>0
 ORDER BY json_extract(data,'$.env.id')=? DESC, json_extract(data,'$.created') DESC LIMIT 10`,
      )
      .all(test, caseId ?? null, env)
      .map((row) => JSON.parse(String(row.data)))
  }
  // The local browser and its version; the download is offered when none is found.
  app.get('/api/browser', async () => browserInfo())
  // Choose the browser (or automatic) and one of its profiles (or a fresh one) for local runs.
  app.put('/api/browser', async (req) => {
    const body = z
      .object({
        browser: z.enum(['chrome', 'msedge', 'chromium', 'managed']).optional(),
        profile: z.string().max(200).optional(),
      })
      .parse(req.body)
    const option = browserOptions().find((o) => o.id === body.browser)
    if (body.browser && !option) throw Error('That browser is not installed')
    if (body.profile && !option?.profiles.some((p) => p.id === body.profile))
      throw Error('That profile no longer exists')
    put('pref', { id: 'browser', ...body })
    preferBrowser(body)
    return browserInfo()
  })
  app.post('/api/browser/install', async () => {
    void installManaged()
    return browserInfo()
  })
  // Run to here warning: steps up to the chosen one that may change data.
  app.post('/api/risks', async (req) => {
    const body = runTarget.extend({ through: z.string() }).parse(req.body)
    const { rows, env } = target(body)
    if (rows.length !== 1) throw Error('Select one case to debug')
    const [{ test, caseInfo }] = rows
    return { risks: risks(test.steps, body.through, previous(test.id, env.id, caseInfo?.id)) }
  })
  type Entry = { run: Run; ctrl: Control; queued: Run }
  /** The runs a request starts, not yet saved: one per case of the test, or one rerun. */
  async function prepare(body: z.infer<typeof runRequest>): Promise<Entry[]> {
    const { parent, rows, env, published, draft } = target(body)
    // A rerun keeps the original approval unless the request sets one (null: none).
    const approval =
      body.bodyExcerpts === undefined ? parent?.bodyExcerpts : (body.bodyExcerpts ?? undefined)
    const groupId = rows[0].caseInfo ? id() : undefined
    if (groupId) {
      // Validate the selection before saving anything. Read values afresh at execution time.
      const required = new Set<string>()
      for (const { test } of rows)
        for (const name of variablesIn(
          ...test.steps.filter((s) => !s.disabled).map((s) => s.value),
        ))
          required.add(name)
      if (required.size) {
        const { variables } = await variablesOf(get<Env>('env', env.id))
        const missing = [...required].filter((name) => !Object.hasOwn(variables, name))
        if (missing.length) throw Error('Missing environment variables: ' + missing.join(', '))
      }
    }
    const { variables: _, ...snapshot } = env
    const created = Date.now()
    return rows.map(({ test, caseInfo }) => {
      const debugging = session(
        test,
        body,
        body.through ? previous(test.id, env.id, caseInfo?.id) : undefined,
        rows.length,
      )
      const run: Run = {
        id: id(),
        test,
        ...(published ? { published } : {}),
        ...(draft ? { draft } : {}),
        env: snapshot,
        ...(caseInfo ? { caseInfo, groupId, groupSize: rows.length } : {}),
        parent: parent?.id,
        status: 'Queued',
        created,
        duration: 0,
        frames: [],
        requests: [],
        ...(debugging ? { debug: debugging.debug } : {}),
        ...(approval ? { bodyExcerpts: approval } : {}),
      }
      const ctrl: Control = {
        ...debugging?.control,
        ...(approval ? { bodyExcerpts: approval } : {}),
      }
      // Saved without URL queries or literal Fill values; execute rescrubs known secrets as they
      // become known and shows literals typed into fields that are not sensitive.
      const saved = savedTest(run.test, [])
      const queued = {
        ...run,
        caseInfo: redactCaseInfo(caseInfo, test.steps, []),
        test: saved.test,
        redactedSteps: saved.redactedSteps,
      }
      return { run, ctrl, queued }
    })
  }
  /** Save the runs together, then queue them. Each case is its own queued run, so cases share the
   * parallel run limit. */
  /** `owner` is the project the request started in: preparing may await secret values. */
  function enqueue(entries: Entry[], owner: string) {
    if (jobs.size + entries.length > 100)
      throw Error('Queue full. Wait for existing runs to finish.')
    db.exec('BEGIN')
    try {
      for (const { queued } of entries) put('run', queued, owner)
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
    for (const { run, ctrl } of entries) {
      jobs.set(run.id, ctrl)
      runQueue.push({ run, ctrl, envId: run.env.id })
    }
    queueMicrotask(drain)
    return entries[0].queued
  }
  const runRequest = runTarget
    .extend(debugOptions.shape)
    .extend({ bodyExcerpts: bodyExcerpts.nullable().optional() })
  app.post('/api/runs', async (req) => {
    const owner = project
    return enqueue(await prepare(runRequest.parse(req.body)), owner)
  })
  // A suite run: each member's latest published version (or its draft until first published), every
  // included case, in suite order.
  // Nothing is queued unless every member can run.
  suiteRoutes(app, store, async (tests, env, suite) => {
    const owner = project
    const entries: Entry[] = []
    for (const [position, test] of tests.entries())
      for (const entry of await prepare({ test, env }).catch((e: Error) => {
        const name = all<Test>('test').find((t) => t.id === test)?.name
        throw Error((name ? name + ': ' : '') + e.message)
      })) {
        const ref = { suite: { ...suite, position } }
        entries.push({
          ...entry,
          run: Object.assign(entry.run, ref),
          queued: { ...entry.queued, ...ref },
        })
      }
    return enqueue(entries, owner)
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
  // Record from step N: `steps` (the editor's steps for the active case) and `after`, the step
  // to record after. Replays the enabled steps up to it first, after the same data-change warning
  // as Run to here; `test` (and `caseId`) add its earlier runs' requests to the warning.
  const recordFrom = z.object({
    env: z.string(),
    steps: z.array(step).min(1).max(200),
    after: z.string(),
    test: z.string().optional(),
    /** The data-driven case the steps come from, for its earlier runs. */
    caseId: z.string().optional(),
  })
  const recordRisks = (body: z.infer<typeof recordFrom>) =>
    risks(
      body.steps,
      body.after,
      body.test ? previous(body.test, body.env, body.caseId) : undefined,
    )
  app.post('/api/record/risks', async (req) => ({ risks: recordRisks(recordFrom.parse(req.body)) }))
  app.post('/api/record', async (req) => {
    if (recording || starting) throw Error('Recorder is busy')
    if (pickerState) throw Error('Close the repair picker first')
    if (inspectorState) throw Error('Close the Show in browser window first')
    // Without `after`: start from the test's Open path, or from the environment's base URL with a
    // new Open step.
    const raw = (req.body ?? {}) as object
    const { env, path } = z.object({ env: z.string(), path: z.string().optional() }).parse(raw)
    const environment = get<Env>('env', env)
    const { url: base, timeZone } = environment
    let from: RecordFrom | undefined
    if ('after' in raw) {
      const body = recordFrom.extend({ confirmed: z.boolean().optional() }).parse(raw)
      // Refused until confirmed, like Run to here, when a replayed step may change data.
      const found = recordRisks(body)
      if (found.length && !body.confirmed) throw Error(warning(found))
      const index = body.steps.findIndex((s) => s.id === body.after) + 1
      // Replayed steps resolve secret variables too, like the picker and Show in browser.
      from = { base, steps: body.steps, index, vars: (await variablesOf(environment)).variables }
    }
    starting = true
    steps =
      !from && path === undefined ? [createStep({ action: 'Open', target: '.', value: '' })] : []
    recorder = { base, ...(from ? { place: { after: from.steps[from.index - 1].id } } : {}) }
    recordingEnv = env
    try {
      recording = await record(
        address(base, path ?? '.'),
        steps,
        () => {
          recording = undefined
        },
        options.headless,
        recorder,
        timeZone,
        from,
      )
      return { ok: true, ...(recorder.failed ? { failed: recorder.failed } : {}) }
    } finally {
      starting = false
    }
  })
  // After a failed replay: record from the step before the failure. New steps go before it.
  app.post('/api/record/continue', async () => {
    const failed = recorder.failed
    if (!recording || !failed) throw Error('Nothing to continue: the replay did not fail')
    recorder.place = { before: failed.step }
    delete recorder.failed
    recorder.paused = false
    return { place: recorder.place }
  })
  app.post('/api/record/pause', async (req) => {
    const { paused } = z.object({ paused: z.boolean() }).parse(req.body)
    if (!recording) throw Error('Recording has finished')
    if (recorder.failed) throw Error('Repair the failed step or record from there first')
    recorder.paused = paused
    return { paused }
  })
  // Ends recording. The editor inserts `steps` at `place` (the end when it is not set).
  // Values typed into sensitive fields are recorded as {{name}} references (server/capture.js).
  // Each new name becomes a secret variable of the recording environment, without a value yet.
  app.post('/api/finish', async () => {
    await recording?.close()
    try {
      const env = get<Env>('env', recordingEnv)
      const names = recordedSecrets(
        env,
        steps.map((s) => s.value),
      )
      if (names.length && !builtIn.includes(env.id))
        put<Env>('env', { ...env, secrets: [...(env.secrets ?? []), ...names] })
    } catch {}
    return { steps, place: recorder.place ?? {} }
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
        (await variablesOf(env)).variables,
        env.timeZone,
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
        (await variablesOf(env)).variables,
        env.timeZone,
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
  // The demo lives in the default project, unless that was deleted.
  const hasDemo = workspaces.has(DEFAULT_PROJECT)
  if (hasDemo && !all('init').length) {
    put('init', { id: 'init' })
    for (const [name, extra] of examples.slice().reverse())
      put<Test>(
        'test',
        {
          ...parseDefinition({
            name,
            steps: [{ action: 'Open', target: '.', value: '' }, ...extra],
          }),
          id: id(),
          version: 1,
          updated: Date.now(),
        },
        DEFAULT_PROJECT,
      )
  }
  versions.migrate()
  for (const [key, name] of [
    ['changed', 'Demo · Changed'],
    ['fixed', 'Demo · Fixed'],
    ['demo', 'Demo · Staging'],
  ]) {
    // The demo environments belong to the default project.
    if (!hasDemo) break
    const existing = anywhere<Env>('env', key, true)
    if (!existing || existing.url !== origin + '/' + key + '/')
      put('env', { id: key, name, url: origin + '/' + key + '/' }, DEFAULT_PROJECT)
  }
  for (const run of summaries(true))
    if (active(run))
      put('run', {
        ...anywhere<Run>('run', run.id),
        status: 'Cancelled',
        error: 'Service restarted',
      })
  // Test hooks: the open repair picker, Show in browser and recorder pages.
  return {
    origin,
    app,
    picker: () => picker?.page,
    inspector: () => inspector?.page,
    recorder: () => recording?.contexts()[0]?.pages()[0],
  }
}
if (process.argv[1]?.endsWith('index.ts'))
  start(Number(process.env.PORT || 4173), process.env.MELLOW_WORKSPACE || undefined).then(
    ({ origin }) => console.log('Mellow ready at ' + origin),
  )
