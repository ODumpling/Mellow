import {
  chromium,
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type LaunchOptions,
  type Page,
} from 'playwright'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, posix, win32 } from 'node:path'
import type {
  BrowserId,
  BrowserInfo,
  BrowserOption,
  BrowserPreference,
  BrowserProfile,
} from '../src/browser.ts'

// Which Chromium runs tests. The tester app prefers an installed Chrome or Chromium, so it needs
// no download of its own; Playwright's managed Chromium (`npm run browser`, or Download Chromium
// in the app) is the fallback, and the only browser cloud workers use unless MELLOW_BROWSER says
// otherwise. An installed browser older than the managed one's major version minus `window`, or
// one that fails to launch, is skipped in favour of the managed one. Microsoft Edge is used
// automatically only when nothing else is available.
//
// In Settings the tester can instead choose a browser (Chrome, Edge, Chromium or the managed one)
// and one of its profiles. A profile runs from a fresh copy of its folder: Chrome refuses
// automation of its own data folder (Edge too), and the open browser would hold it anyway. Runs
// therefore start with the profile's settings and site data but never change the real profile.
// Sign-ins come along too, except where the browser binds their encryption key to its own folder
// (app-bound encryption: Chrome and Edge on Windows); there runs start signed out.

/** An installed browser; `userData` is the folder that holds its profiles. */
export type Candidate = { id?: BrowserId; name: string; path: string; userData?: string }
/** Where to look. Every field is injectable so detection never depends on this machine. */
export type BrowserSetup = {
  /** MELLOW_BROWSER: an executable path, or `managed` to skip installed browsers. */
  override?: string
  /** Installed browsers to try, in order. Default: the usual Chrome, Chromium and Edge locations. */
  candidates?: Candidate[]
  /** Playwright's managed Chromium executable. */
  managed?: string
  exists?: (path: string) => boolean
  /** Downloads the managed Chromium. Default: `playwright install chromium`. */
  install?: () => Promise<void>
}
/** The executable a launch uses; `managed` launches Playwright's own Chromium (no path). */
export type Choice = { source: 'env' | 'installed' | 'managed' } & Partial<Candidate> & {
    name: string
  }

let configured: BrowserSetup = {}
/** Replace the defaults for this process (tests). Clears the cached version probe. */
export function configureBrowsers(setup: BrowserSetup) {
  configured = setup
  probed = undefined
}

let preference: BrowserPreference = {}
/** The browser and profile chosen in Settings; empty chooses automatically. */
export function preferBrowser(p: BrowserPreference) {
  preference = {
    ...(p.browser ? { browser: p.browser } : {}),
    ...(p.browser && p.browser !== 'managed' && p.profile ? { profile: p.profile } : {}),
  }
  probed = undefined
}
export const browserPreference = () => preference

const nodeRequire = createRequire(import.meta.url)
const playwrightDir = dirname(nodeRequire.resolve('playwright/package.json'))

/** Major version of the Chromium this Playwright release ships, e.g. 160. */
export const bundledMajor = (() => {
  try {
    const core = createRequire(join(playwrightDir, 'package.json')).resolve(
      'playwright-core/package.json',
    )
    const list = JSON.parse(readFileSync(join(dirname(core), 'browsers.json'), 'utf8')).browsers
    return Number(
      list.find((b: { name: string }) => b.name === 'chromium').browserVersion.split('.')[0],
    )
  } catch {
    return 0
  }
})()
/** Whether Playwright can drive a browser of this version: at most `window` majors behind. */
export const compatible = (version: string, window = 3) =>
  Number(version.split('.')[0]) >= bundledMajor - window

/**
 * The usual install and profile locations of Chrome, Chromium and Edge on `platform`, joined with
 * that platform's path separators whichever platform this runs on.
 */
export function installedCandidates(
  platform = process.platform,
  env: Record<string, string | undefined> = process.env,
): Candidate[] {
  // Paths for the given platform, whichever this runs on.
  const join = platform === 'win32' ? win32.join : posix.join
  const chrome = { id: 'chrome', name: 'Google Chrome' } as const
  const edge = { id: 'msedge', name: 'Microsoft Edge' } as const
  const chromium = { id: 'chromium', name: 'Chromium' } as const
  const home = env.HOME || homedir()
  if (platform === 'darwin') {
    const support = join(home, 'Library', 'Application Support')
    const apps = ['/Applications', join(home, 'Applications')]
    return [
      ...apps.map((d) => ({
        ...chrome,
        path: join(d, 'Google Chrome.app/Contents/MacOS/Google Chrome'),
        userData: join(support, 'Google', 'Chrome'),
      })),
      {
        ...chromium,
        path: '/Applications/Chromium.app/Contents/MacOS/Chromium',
        userData: join(support, 'Chromium'),
      },
      ...apps.map((d) => ({
        ...edge,
        path: join(d, 'Microsoft Edge.app/Contents/MacOS/Microsoft Edge'),
        userData: join(support, 'Microsoft Edge'),
      })),
    ]
  }
  if (platform === 'win32') {
    // Machine-wide installs (64-bit, then 32-bit), then the per-user install.
    const dirs = [
      ...new Set([env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA]),
    ].filter((d): d is string => !!d)
    const local = env.LOCALAPPDATA || join(home, 'AppData', 'Local')
    return [
      ...dirs.map((d) => ({
        ...chrome,
        path: join(d, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        userData: join(local, 'Google', 'Chrome', 'User Data'),
      })),
      ...dirs.map((d) => ({
        ...edge,
        path: join(d, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        userData: join(local, 'Microsoft', 'Edge', 'User Data'),
      })),
    ]
  }
  const config = env.XDG_CONFIG_HOME || join(home, '.config')
  const at =
    (b: { id: BrowserId; name: string }, userData: string) =>
    (path: string): Candidate => ({ ...b, path, userData })
  return [
    ...['/usr/bin/google-chrome-stable', '/usr/bin/google-chrome'].map(
      at(chrome, join(config, 'google-chrome')),
    ),
    ...['/usr/bin/chromium', '/usr/bin/chromium-browser'].map(
      at(chromium, join(config, 'chromium')),
    ),
    at(chromium, join(home, 'snap', 'chromium', 'common', 'chromium'))('/snap/bin/chromium'),
    ...['/usr/bin/microsoft-edge-stable', '/usr/bin/microsoft-edge'].map(
      at(edge, join(config, 'microsoft-edge')),
    ),
  ]
}

const settings = (setup: BrowserSetup) => ({
  override: 'override' in setup ? setup.override : process.env.MELLOW_BROWSER || undefined,
  candidates: setup.candidates ?? installedCandidates(),
  managed: setup.managed ?? chromium.executablePath(),
  exists: setup.exists ?? existsSync,
})

/**
 * The browsers to try, best first: MELLOW_BROWSER alone when it names a path; otherwise the
 * browser chosen in Settings alone when it is found; otherwise each installed Chrome or Chromium
 * found (unless `installed` is false or MELLOW_BROWSER is `managed`), then the managed Chromium
 * when it is downloaded, then Microsoft Edge. Empty when there is nothing to launch.
 */
export function findBrowsers(
  setup: BrowserSetup = configured,
  installed = true,
  prefer: BrowserPreference = preference,
): Choice[] {
  const s = settings(setup)
  if (s.override && s.override !== 'managed') {
    if (!s.exists(s.override)) throw Error('MELLOW_BROWSER does not exist: ' + s.override)
    const name = /chrome/i.test(s.override)
      ? 'Google Chrome'
      : /edge/i.test(s.override)
        ? 'Microsoft Edge'
        : 'Chromium'
    return [{ source: 'env', name, path: s.override }]
  }
  const local: Choice[] =
    installed && s.override !== 'managed'
      ? s.candidates
          .filter((c) => s.exists(c.path))
          .map((c) => ({ source: 'installed' as const, ...c }))
      : []
  const managed: Choice[] = s.exists(s.managed) ? [{ source: 'managed', name: 'Chromium' }] : []
  if (installed && s.override !== 'managed' && prefer.browser) {
    const chosen =
      prefer.browser === 'managed' ? managed : local.filter((c) => c.id === prefer.browser)
    if (chosen.length) return chosen.slice(0, 1)
  }
  return [
    ...local.filter((c) => c.id !== 'msedge'),
    ...managed,
    ...local.filter((c) => c.id === 'msedge'),
  ]
}

/**
 * A browser's profiles from its `Local State`, in the browser's own order; just `Default` when
 * the browser has not listed its profiles yet.
 */
export function listProfiles(userData: string | undefined): BrowserProfile[] {
  if (!userData) return []
  try {
    const state = JSON.parse(readFileSync(join(userData, 'Local State'), 'utf8')).profile ?? {}
    const cache: Record<string, { name?: string; user_name?: string }> = state.info_cache ?? {}
    const order: string[] = (state.profiles_order ?? []).filter((id: string) => id in cache)
    return [...order, ...Object.keys(cache).filter((id) => !order.includes(id))]
      .filter((id) => existsSync(join(userData, id)))
      .map((id) => ({
        id,
        name: cache[id].name || id,
        ...(cache[id].user_name ? { email: cache[id].user_name } : {}),
      }))
  } catch {
    return existsSync(join(userData, 'Default')) ? [{ id: 'Default', name: 'Default' }] : []
  }
}

/**
 * Whether the browser's cookies use app-bound encryption, which only the browser's own data folder
 * can decrypt: a copied profile is then signed out.
 */
export function signInsProtected(userData: string | undefined) {
  if (!userData) return false
  try {
    const state = JSON.parse(readFileSync(join(userData, 'Local State'), 'utf8'))
    return !!state.os_crypt?.app_bound_encrypted_key
  } catch {
    return false
  }
}

/** The browsers the tester can choose in Settings, each with its profiles. */
export function browserOptions(setup: BrowserSetup = configured): BrowserOption[] {
  const s = settings(setup)
  const options: BrowserOption[] = []
  for (const c of s.candidates)
    if (c.id && !options.some((o) => o.id === c.id) && s.exists(c.path))
      options.push({
        id: c.id,
        name: c.name,
        profiles: listProfiles(c.userData),
        ...(signInsProtected(c.userData) ? { signInsProtected: true } : {}),
      })
  if (s.exists(s.managed)) options.push({ id: 'managed', name: 'Chromium (Mellow)', profiles: [] })
  return options
}

const missing =
  'No compatible Chrome or Chromium was found. Download Chromium in the app or run `npm run browser`.'
type Launched = Pick<Choice, 'source' | 'name' | 'path' | 'id'> & { profile?: string }
const launched = new WeakMap<Browser, Launched>()
const remember = (b: Browser, c: Choice, profile?: string) =>
  launched.set(b, {
    source: c.source,
    name: c.name,
    ...(c.path ? { path: c.path } : {}),
    ...(c.id ? { id: c.id } : {}),
    ...(profile ? { profile } : {}),
  })

/**
 * What launchBrowser or openBrowser opened: source, name, path, version and the profile's name,
 * e.g. Google Chrome 159.0.8154.59.
 */
export const describeBrowser = (b: Browser): Launched & { version: string } => ({
  ...(launched.get(b) ?? { source: 'managed', name: 'Chromium' }),
  version: b.version(),
})

/**
 * Flags for browsers that execute runs. The compositor finishes every stage before it draws, so a
 * screenshot waits for one complete frame instead of the next vsync: about 17 ms instead of 30 ms
 * per step on the reference journey, with no extra CPU on idle or animated pages (#31).
 */
export const runArgs = ['--run-all-compositor-stages-before-draw']

/**
 * Launch the first compatible browser (see findBrowsers). Cloud workers pass `installed: false`
 * so they run the managed Chromium unless MELLOW_BROWSER names another.
 */
export async function launchBrowser(
  options: LaunchOptions = {},
  {
    installed = true,
    setup = configured,
    prefer = preference,
  }: { installed?: boolean; setup?: BrowserSetup; prefer?: BrowserPreference } = {},
): Promise<Browser> {
  const choices = findBrowsers(setup, installed, prefer)
  let problem = missing
  for (const c of choices) {
    // An installed browser is a preference, not a requirement: fall through to the next one.
    try {
      const b = await chromium.launch({ ...options, ...(c.path ? { executablePath: c.path } : {}) })
      remember(b, c)
      if (c.source !== 'installed' || compatible(b.version())) return b
      problem = c.name + ' ' + b.version() + ' is too old for this Playwright release'
      await b.close()
    } catch (e) {
      if (c.source !== 'installed') throw e
      problem = (e as Error).message
    }
  }
  throw Error(choices.length ? problem : missing)
}

// Profile folders that only make a copy slow, or would reopen the tester's own tabs.
const skipped = new Set([
  'Cache',
  'Code Cache',
  'GPUCache',
  'DawnCache',
  'DawnGraphiteCache',
  'DawnWebGPUCache',
  'GraphiteDawnCache',
  'GrShaderCache',
  'ShaderCache',
  'Service Worker/CacheStorage',
  'Service Worker/ScriptCache',
  'Sessions',
  'Sessions_Encrypted',
  'Extensions',
  'blob_storage',
  'History',
  'History-journal',
  'Favicons',
  'Favicons-journal',
  'Top Sites',
  'Top Sites-journal',
  'Visited Links',
  'LOCK',
  'lockfile',
])

/** Copies a folder without `skipped`; returns the files that could not be read (locked). */
async function copyTree(from: string, to: string, rel = ''): Promise<string[]> {
  await mkdir(to, { recursive: true })
  const failed: string[] = []
  const entries = await readdir(from, { withFileTypes: true }).catch(() => [])
  await Promise.all(
    entries.map(async (e) => {
      const path = rel ? rel + '/' + e.name : e.name
      if (skipped.has(path) || skipped.has(e.name)) return
      if (e.isDirectory())
        failed.push(...(await copyTree(join(from, e.name), join(to, e.name), path)))
      else if (e.isFile())
        await copyFile(join(from, e.name), join(to, e.name)).catch(() => void failed.push(path))
    }),
  )
  return failed
}

const removeDir = (dir: string) =>
  rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {})

/**
 * A copy of `profile` from a browser's `userData` folder in a new temporary folder, with the
 * browser's `Local State`, which holds the key that decrypts the profile's cookies. Fails when the
 * open browser keeps the profile's cookies locked, unless they could not be decrypted anyway.
 */
export async function copyProfile(userData: string, profile: string, browserName: string) {
  const dir = await mkdtemp(join(tmpdir(), 'mellow-profile-'))
  try {
    // Missing only before the browser first closes; without it, the copy is signed out.
    await copyFile(join(userData, 'Local State'), join(dir, 'Local State')).catch(() => {})
    const failed = await copyTree(join(userData, profile), join(dir, profile))
    if (failed.some((f) => /(^|\/)Cookies$/.test(f)) && !signInsProtected(userData))
      throw Error(
        'Close ' +
          browserName +
          ' to run with one of its profiles: it keeps the profile sign-ins locked while it is open',
      )
    return dir
  } catch (e) {
    await removeDir(dir)
    throw e
  }
}

/** A launched browser and the context to use in it (see openBrowser). */
export type Opened = {
  browser: Browser
  context: BrowserContext
  /** The context's first page: the profile's start page, or a new one. */
  page(): Promise<Page>
}

/**
 * Launch the local browser (see launchBrowser) with a new context made from `context`. When a
 * profile of the browser chosen in Settings is selected, the context is a copy of that profile
 * instead, removed again when the browser closes.
 */
export async function openBrowser(
  options: LaunchOptions = {},
  context: BrowserContextOptions = {},
  {
    setup = configured,
    prefer = preference,
  }: { setup?: BrowserSetup; prefer?: BrowserPreference } = {},
): Promise<Opened> {
  const page = (c: BrowserContext) => async () => c.pages()[0] ?? (await c.newPage())
  const [choice] = findBrowsers(setup, true, prefer)
  if (!prefer.profile || choice?.source !== 'installed' || choice.id !== prefer.browser) {
    const browser = await launchBrowser(options, { setup, prefer })
    try {
      const ctx = await browser.newContext(context)
      return { browser, context: ctx, page: page(ctx) }
    } catch (e) {
      await browser.close()
      throw e
    }
  }
  const profile = listProfiles(choice.userData).find((p) => p.id === prefer.profile)
  if (!profile) throw Error('The ' + choice.name + ' profile chosen in Settings no longer exists')
  const dir = await copyProfile(choice.userData!, profile.id, choice.name)
  try {
    const ctx = await chromium.launchPersistentContext(dir, {
      ...options,
      ...context,
      executablePath: choice.path,
      args: [...(options.args ?? []), '--profile-directory=' + profile.id],
      // The mock keychain and basic password store would hide the profile's saved sign-ins.
      ignoreDefaultArgs: ['--use-mock-keychain', '--password-store=basic'],
    })
    const browser = ctx.browser()!
    remember(browser, choice, profile.name)
    browser.on('disconnected', () => void removeDir(dir))
    return { browser, context: ctx, page: page(ctx) }
  } catch (e) {
    await removeDir(dir)
    throw e
  }
}

let probed:
  | Promise<
      Pick<BrowserInfo, 'source' | 'name' | 'path' | 'version' | 'error'> & { id?: BrowserId }
    >
  | undefined
let installing: Promise<void> | undefined
let installError = ''

/**
 * What local runs launch, with its version from one headless launch, cached once found, the
 * browsers and profiles that can be chosen, and the current choice.
 */
export async function browserInfo(setup: BrowserSetup = configured): Promise<BrowserInfo> {
  probed ??= launchBrowser({}, { setup }).then(
    async (b) => {
      const found = describeBrowser(b)
      await b.close()
      return found
    },
    // Not cached: a browser installed meanwhile is found next time.
    (e) => ((probed = undefined), { source: 'none' as const, error: (e as Error).message }),
  )
  const s = settings(setup)
  const { id, ...found } = await probed
  const options = browserOptions(setup)
  const profile =
    found.source === 'installed' && id === preference.browser && preference.profile
      ? options.find((o) => o.id === id)?.profiles.find((p) => p.id === preference.profile)?.name
      : undefined
  return {
    ...found,
    ...(profile ? { profile } : {}),
    managed: s.exists(s.managed),
    installing: !!installing,
    ...(installError ? { error: installError } : {}),
    options,
    preference,
  }
}

/** `playwright install chromium`, through Electron's Node when running inside Electron. */
function playwrightInstall() {
  return new Promise<void>((done, fail) => {
    const child = spawn(process.execPath, [join(playwrightDir, 'cli.js'), 'install', 'chromium'], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    let err = ''
    child.stderr.on('data', (d) => (err = (err + d).slice(-500)))
    child.on('error', fail)
    child.on('exit', (code) =>
      code === 0 ? done() : fail(Error(err.trim() || 'Download failed with code ' + code)),
    )
  })
}

/** Start downloading the managed Chromium in the background, once at a time. */
export function installManaged(setup: BrowserSetup = configured) {
  installError = ''
  installing ??= (setup.install ?? playwrightInstall)()
    .catch((e) => void (installError = (e as Error).message))
    .finally(() => {
      installing = undefined
      probed = undefined
    })
  return installing
}
