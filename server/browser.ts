import { chromium, type Browser, type LaunchOptions } from 'playwright'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join, posix, win32 } from 'node:path'
import type { BrowserInfo } from '../src/browser.ts'

// Which Chromium runs tests. The tester app prefers an installed Chrome or Chromium, so it needs
// no download of its own; Playwright's managed Chromium (`npm run browser`, or Download Chromium
// in the app) is the fallback, and the only browser cloud workers use unless MELLOW_BROWSER says
// otherwise. An installed browser older than the managed one's major version minus `window`, or
// one that fails to launch, is skipped in favour of the managed one.

export type Candidate = { name: string; path: string }
/** Where to look. Every field is injectable so detection never depends on this machine. */
export type BrowserSetup = {
  /** MELLOW_BROWSER: an executable path, or `managed` to skip installed browsers. */
  override?: string
  /** Installed browsers to try, in order. Default: the usual Chrome and Chromium locations. */
  candidates?: Candidate[]
  /** Playwright's managed Chromium executable. */
  managed?: string
  exists?: (path: string) => boolean
  /** Downloads the managed Chromium. Default: `playwright install chromium`. */
  install?: () => Promise<void>
}
/** The executable a launch uses; `managed` launches Playwright's own Chromium (no path). */
export type Choice = { source: 'env' | 'installed' | 'managed'; name: string; path?: string }

let configured: BrowserSetup = {}
/** Replace the defaults for this process (tests). Clears the cached version probe. */
export function configureBrowsers(setup: BrowserSetup) {
  configured = setup
  probed = undefined
}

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
 * The usual install locations of Chrome and Chromium on `platform`, joined with that platform's
 * path separators whichever platform this runs on.
 */
export function installedCandidates(
  platform = process.platform,
  env: Record<string, string | undefined> = process.env,
): Candidate[] {
  const chrome = 'Google Chrome'
  if (platform === 'darwin')
    return [
      ...['/Applications', posix.join(homedir(), 'Applications')].map((d) => ({
        name: chrome,
        path: posix.join(d, 'Google Chrome.app/Contents/MacOS/Google Chrome'),
      })),
      { name: 'Chromium', path: '/Applications/Chromium.app/Contents/MacOS/Chromium' },
    ]
  if (platform === 'win32')
    // Machine-wide installs (64-bit, then 32-bit), then the per-user install.
    return [...new Set([env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA])]
      .filter((d): d is string => !!d)
      .map((d) => ({
        name: chrome,
        path: win32.join(d, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      }))
  return [
    { name: chrome, path: '/usr/bin/google-chrome-stable' },
    { name: chrome, path: '/usr/bin/google-chrome' },
    { name: 'Chromium', path: '/usr/bin/chromium' },
    { name: 'Chromium', path: '/usr/bin/chromium-browser' },
    { name: 'Chromium', path: '/snap/bin/chromium' },
  ]
}

const settings = (setup: BrowserSetup) => ({
  override: 'override' in setup ? setup.override : process.env.MELLOW_BROWSER || undefined,
  candidates: setup.candidates ?? installedCandidates(),
  managed: setup.managed ?? chromium.executablePath(),
  exists: setup.exists ?? existsSync,
})

/**
 * The browsers to try, best first: MELLOW_BROWSER alone when it names a path; otherwise each
 * installed browser found (unless `installed` is false or MELLOW_BROWSER is `managed`), then the
 * managed Chromium when it is downloaded. Empty when there is nothing to launch.
 */
export function findBrowsers(setup: BrowserSetup = configured, installed = true): Choice[] {
  const s = settings(setup)
  if (s.override && s.override !== 'managed') {
    if (!s.exists(s.override)) throw Error('MELLOW_BROWSER does not exist: ' + s.override)
    const name = /chrome/i.test(s.override) ? 'Google Chrome' : 'Chromium'
    return [{ source: 'env', name, path: s.override }]
  }
  const found: Choice[] =
    installed && s.override !== 'managed'
      ? s.candidates
          .filter((c) => s.exists(c.path))
          .map((c) => ({ source: 'installed', name: c.name, path: c.path }))
      : []
  if (s.exists(s.managed)) found.push({ source: 'managed', name: 'Chromium' })
  return found
}

const missing =
  'No compatible Chrome or Chromium was found. Download Chromium in the app or run `npm run browser`.'
const launched = new WeakMap<Browser, Choice>()

/** What launchBrowser opened: source, name, path and version, e.g. Google Chrome 159.0.8154.59. */
export const describeBrowser = (b: Browser): Choice & { version: string } => ({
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
  { installed = true, setup = configured }: { installed?: boolean; setup?: BrowserSetup } = {},
): Promise<Browser> {
  const choices = findBrowsers(setup, installed)
  let problem = missing
  for (const c of choices) {
    // An installed browser is a preference, not a requirement: fall through to the next one.
    try {
      const b = await chromium.launch({ ...options, ...(c.path ? { executablePath: c.path } : {}) })
      launched.set(b, c)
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

let probed: Promise<Pick<BrowserInfo, 'source' | 'name' | 'path' | 'version' | 'error'>> | undefined
let installing: Promise<void> | undefined
let installError = ''

/** What local runs launch, with its version from one headless launch, cached once found. */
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
  const found = await probed
  return {
    ...found,
    managed: s.exists(s.managed),
    installing: !!installing,
    ...(installError ? { error: installError } : {}),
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
