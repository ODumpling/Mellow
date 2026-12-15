import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import {
  browserOptions,
  copyProfile,
  describeBrowser,
  findBrowsers,
  installedCandidates,
  listProfiles,
  openBrowser,
  signInsProtected,
  type BrowserSetup,
  type Candidate,
} from '../server/browser.ts'
import { start } from '../server/index.ts'

// Choosing the test browser and profile (server/browser.ts). Detection is injected; the profile
// tests use Playwright's Chromium as a stand-in "installed" browser with its own profiles folder.

const chrome: Candidate = { id: 'chrome', name: 'Google Chrome', path: '/opt/chrome' }
const edge: Candidate = { id: 'msedge', name: 'Microsoft Edge', path: '/opt/edge' }
const setup = (...present: string[]): BrowserSetup => ({
  override: undefined,
  candidates: [edge, chrome],
  managed: '/opt/managed',
  exists: (p) => present.includes(p),
})

test('Edge is found on every platform and used automatically only as a last resort', () => {
  for (const platform of ['win32', 'darwin', 'linux'] as const)
    assert.ok(
      installedCandidates(platform, { LOCALAPPDATA: 'C:\\L', PROGRAMFILES: 'C:\\PF' }).some(
        (c) => c.id === 'msedge' && c.userData,
      ),
    )
  assert.deepEqual(
    findBrowsers(setup('/opt/edge', '/opt/chrome', '/opt/managed')).map((c) => c.name),
    ['Google Chrome', 'Chromium', 'Microsoft Edge'],
  )
  assert.deepEqual(
    findBrowsers(setup('/opt/edge')).map((c) => c.name),
    ['Microsoft Edge'],
  )
})

test('the browser chosen in Settings is used alone while it is installed', () => {
  const all = setup('/opt/edge', '/opt/chrome', '/opt/managed')
  assert.deepEqual(findBrowsers(all, true, { browser: 'msedge' }), [
    { source: 'installed', ...edge },
  ])
  assert.deepEqual(findBrowsers(all, true, { browser: 'managed' }), [
    { source: 'managed', name: 'Chromium' },
  ])
  // A browser that is no longer installed falls back to the automatic order.
  assert.deepEqual(
    findBrowsers(setup('/opt/chrome'), true, { browser: 'msedge' }).map((c) => c.name),
    ['Google Chrome'],
  )
  // Cloud workers ignore the choice.
  assert.deepEqual(findBrowsers(all, false, { browser: 'msedge' }), [
    { source: 'managed', name: 'Chromium' },
  ])
})

test('profiles are read from the browser Local State', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mellow-userdata-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  assert.deepEqual(listProfiles(dir), [])
  for (const p of ['Default', 'Profile 2']) mkdirSync(join(dir, p))
  writeFileSync(
    join(dir, 'Local State'),
    JSON.stringify({
      profile: {
        profiles_order: ['Profile 2', 'Default'],
        info_cache: {
          Default: { name: 'Personal' },
          'Profile 2': { name: 'Work', user_name: 'tester@example.com' },
          // Listed but deleted from disk.
          'Profile 3': { name: 'Gone' },
        },
      },
    }),
  )
  assert.deepEqual(listProfiles(dir), [
    { id: 'Profile 2', name: 'Work', email: 'tester@example.com' },
    { id: 'Default', name: 'Personal' },
  ])
  const options = browserOptions({
    candidates: [{ ...edge, userData: dir }, { ...edge, path: '/other/edge' }, chrome],
    managed: '/opt/managed',
    exists: (p) => ['/opt/edge', '/other/edge', '/opt/managed'].includes(p),
  })
  assert.deepEqual(
    options.map((o) => [o.id, o.profiles.length]),
    [
      ['msedge', 2],
      ['managed', 0],
    ],
  )
})

test('a profile copy leaves out caches and open tabs', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mellow-userdata-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'Local State'), '{}')
  for (const d of ['Default/Cache', 'Default/Sessions', 'Default/Service Worker/CacheStorage'])
    mkdirSync(join(dir, d), { recursive: true })
  mkdirSync(join(dir, 'Default/Network'))
  mkdirSync(join(dir, 'Default/Local Storage'))
  for (const f of ['Cache/data_0', 'Network/Cookies', 'Preferences', 'Local Storage/x.ldb'])
    writeFileSync(join(dir, 'Default', f), f)
  const copy = await copyProfile(dir, 'Default', 'Chromium')
  t.after(() => rmSync(copy, { recursive: true, force: true }))
  assert.equal(signInsProtected(dir), false)
  writeFileSync(
    join(dir, 'Local State'),
    JSON.stringify({ os_crypt: { app_bound_encrypted_key: 'x' } }),
  )
  assert.equal(signInsProtected(dir), true)
  assert.ok(existsSync(join(copy, 'Local State')))
  assert.deepEqual(readdirSync(join(copy, 'Default')).sort(), [
    'Local Storage',
    'Network',
    'Preferences',
    'Service Worker',
  ])
  assert.deepEqual(readdirSync(join(copy, 'Default/Service Worker')), [])
  assert.ok(existsSync(join(copy, 'Default/Network/Cookies')))
})

/** A profiles folder made by Chromium itself, with one persistent cookie in `Default`. */
async function realProfile() {
  const userData = mkdtempSync(join(tmpdir(), 'mellow-userdata-'))
  // The full Chromium, not the headless shell, which keeps no Local State.
  const ctx = await chromium.launchPersistentContext(userData, {
    executablePath: chromium.executablePath(),
    ignoreDefaultArgs: ['--use-mock-keychain', '--password-store=basic'],
  })
  await ctx.addCookies([
    { name: 'signed', value: 'in', url: 'http://mellow.test/', expires: Date.now() / 1000 + 3600 },
  ])
  await ctx.close()
  const candidate: Candidate = {
    id: 'chromium',
    name: 'Chromium',
    path: chromium.executablePath(),
    userData,
  }
  return { userData, candidate }
}

// macOS keeps the cookie key in the keychain, which would prompt; Windows and Linux do not.
const cookies = process.platform !== 'darwin'

test('a chosen profile runs from a copy with its sign-ins', async (t) => {
  const { userData, candidate } = await realProfile()
  t.after(() => rmSync(userData, { recursive: true, force: true }))
  const [profile] = listProfiles(userData)
  assert.equal(profile.id, 'Default')
  const s: BrowserSetup = { override: undefined, candidates: [candidate] }
  const opened = await openBrowser(
    {},
    { timezoneId: 'Asia/Tokyo' },
    {
      setup: s,
      prefer: { browser: 'chromium', profile: 'Default' },
    },
  )
  const { browser, context } = opened
  const page = await opened.page()
  assert.equal(context.pages().length, 1)
  assert.equal(describeBrowser(browser).profile, profile.name)
  assert.equal(
    await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone),
    'Asia/Tokyo',
  )
  if (cookies)
    assert.deepEqual(
      (await context.cookies('http://mellow.test/')).map((c) => c.name + '=' + c.value),
      ['signed=in'],
    )
  // Changes stay in the copy.
  await context.addCookies([
    { name: 'extra', value: '1', url: 'http://mellow.test/', expires: Date.now() / 1000 + 3600 },
  ])
  await browser.close()
  const again = await openBrowser(
    {},
    {},
    { setup: s, prefer: { browser: 'chromium', profile: 'Default' } },
  )
  try {
    if (cookies)
      assert.deepEqual(
        (await again.context.cookies('http://mellow.test/')).map((c) => c.name),
        ['signed'],
      )
  } finally {
    await again.browser.close()
  }
  // Without a profile, the browser starts fresh.
  const fresh = await openBrowser({}, {}, { setup: s, prefer: { browser: 'chromium' } })
  try {
    assert.equal(describeBrowser(fresh.browser).profile, undefined)
    assert.deepEqual(await fresh.context.cookies(), [])
  } finally {
    await fresh.browser.close()
  }
  await assert.rejects(
    openBrowser({}, {}, { setup: s, prefer: { browser: 'chromium', profile: 'Profile 9' } }),
    /profile chosen in Settings no longer exists/,
  )
})

test('Settings chooses the browser and profile for local runs', async (t) => {
  const { userData, candidate } = await realProfile()
  const dir = mkdtempSync(join(tmpdir(), 'mellow-test-'))
  const browser: BrowserSetup = { override: undefined, candidates: [candidate] }
  let server = await start(0, dir, { headless: true, browser })
  t.after(async () => {
    await server.app.close()
    rmSync(dir, { recursive: true, force: true })
    rmSync(userData, { recursive: true, force: true })
  })
  const call = async (path: string, body?: unknown, method = body ? 'POST' : 'GET') => {
    const r = await fetch(server.origin + '/api/' + path, {
      method,
      headers: { 'x-mellow': '1', ...(body ? { 'content-type': 'application/json' } : {}) },
      body: JSON.stringify(body),
    })
    return { status: r.status, body: (await r.json()) as any }
  }
  const api = async (path: string, body?: unknown, method?: string) => {
    const r = await call(path, body, method)
    assert.equal(r.status, 200, JSON.stringify(r.body))
    return r.body
  }
  let info = await api('browser')
  assert.deepEqual(info.preference, {})
  assert.deepEqual(
    info.options.map((o: any) => [o.id, o.profiles.map((p: any) => p.id)]),
    [
      ['chromium', ['Default']],
      ['managed', []],
    ],
  )
  // Only installed browsers and existing profiles can be chosen.
  assert.equal((await call('browser', { browser: 'msedge' }, 'PUT')).status, 400)
  assert.equal(
    (await call('browser', { browser: 'chromium', profile: 'Profile 9' }, 'PUT')).status,
    400,
  )
  info = await api('browser', { browser: 'chromium', profile: 'Default' }, 'PUT')
  assert.deepEqual(info.preference, { browser: 'chromium', profile: 'Default' })
  assert.equal(info.source, 'installed')
  assert.equal(info.profile, info.options[0].profiles[0].name)

  // The choice survives a restart, and runs record the profile they started from.
  await server.app.close()
  server = await start(0, dir, { headless: true, browser })
  assert.deepEqual((await api('browser')).preference, { browser: 'chromium', profile: 'Default' })
  const { tests } = await api('state')
  const run = await api('runs', { test: tests[0].id, env: 'demo' })
  let report
  for (let i = 0; i < 300; i++) {
    report = await api('runs/' + run.id)
    if (!['Queued', 'Running', 'Paused'].includes(report.status)) break
    await new Promise((r) => setTimeout(r, 100))
  }
  assert.equal(report.browser.name, 'Chromium')
  assert.equal(report.browser.profile, info.profile)

  // Automatic again.
  info = await api('browser', {}, 'PUT')
  assert.deepEqual(info.preference, {})
  assert.equal(info.profile, undefined)
})
