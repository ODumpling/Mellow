import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import {
  bundledMajor,
  compatible,
  describeBrowser,
  findBrowsers,
  installedCandidates,
  launchBrowser,
  type BrowserSetup,
} from '../server/browser.ts'
import { start } from '../server/index.ts'
import { runnerBrowser, versionMismatch } from '../src/browser.ts'

// Detection never looks at this machine: candidates, the managed path and `exists` are injected.
const chrome = { name: 'Google Chrome', path: '/opt/chrome' }
const chromiumApp = { name: 'Chromium', path: '/opt/chromium' }
const only =
  (...present: string[]) =>
  (p: string) =>
    present.includes(p)
const setup = (over: Partial<BrowserSetup>): BrowserSetup => ({
  override: undefined,
  candidates: [chrome, chromiumApp],
  managed: '/opt/managed',
  ...over,
})

test('installed browsers come first, then the managed Chromium', () => {
  const all = setup({ exists: only('/opt/chrome', '/opt/chromium', '/opt/managed') })
  assert.deepEqual(findBrowsers(all), [
    { source: 'installed', name: 'Google Chrome', path: '/opt/chrome' },
    { source: 'installed', name: 'Chromium', path: '/opt/chromium' },
    { source: 'managed', name: 'Chromium' },
  ])
  // Cloud workers skip installed browsers.
  assert.deepEqual(findBrowsers(all, false), [{ source: 'managed', name: 'Chromium' }])
  // Missing candidates are skipped; nothing at all means a download is needed.
  assert.deepEqual(
    findBrowsers(setup({ exists: only('/opt/chromium') })).map((c) => c.path),
    ['/opt/chromium'],
  )
  assert.deepEqual(findBrowsers(setup({ exists: only() })), [])
})

test('MELLOW_BROWSER names one executable or forces the managed Chromium', () => {
  const exists = only('/opt/chrome', '/opt/managed', '/custom/google-chrome')
  assert.deepEqual(findBrowsers(setup({ override: '/custom/google-chrome', exists })), [
    { source: 'env', name: 'Google Chrome', path: '/custom/google-chrome' },
  ])
  assert.deepEqual(findBrowsers(setup({ override: 'managed', exists })), [
    { source: 'managed', name: 'Chromium' },
  ])
  assert.throws(
    () => findBrowsers(setup({ override: '/missing', exists })),
    /MELLOW_BROWSER does not exist/,
  )
})

test('usual install locations per platform', () => {
  assert.ok(
    installedCandidates('darwin').some(
      (c) => c.path === '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    ),
  )
  assert.ok(installedCandidates('linux').some((c) => c.path === '/usr/bin/google-chrome'))
  assert.deepEqual(
    installedCandidates('win32', { PROGRAMFILES: 'C:\\PF', LOCALAPPDATA: 'C:\\L' }).map((c) => [
      c.id,
      c.path,
      c.userData,
    ]),
    [
      [
        'chrome',
        'C:\\PF\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\L\\Google\\Chrome\\User Data',
      ],
      [
        'chrome',
        'C:\\L\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\L\\Google\\Chrome\\User Data',
      ],
      [
        'msedge',
        'C:\\PF\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\L\\Microsoft\\Edge\\User Data',
      ],
      [
        'msedge',
        'C:\\L\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\L\\Microsoft\\Edge\\User Data',
      ],
    ],
  )
  assert.deepEqual(
    installedCandidates('win32', {
      PROGRAMFILES: 'C:\\Program Files',
      'PROGRAMFILES(X86)': 'C:\\Program Files (x86)',
      LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local',
    }).map((c) => c.path),
    [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Users\\a\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Users\\a\\AppData\\Local\\Microsoft\\Edge\\Application\\msedge.exe',
    ],
  )
})

test('an installed browser must be recent enough for Playwright', () => {
  assert.ok(bundledMajor > 100)
  assert.ok(compatible(bundledMajor - 3 + '.0.1.2'))
  assert.ok(!compatible(bundledMajor - 4 + '.0.1.2'))
})

test('local and cloud browser versions are compared', () => {
  assert.equal(runnerBrowser('mellow/0.1.0 chromium/140.0.7339.16'), '140.0.7339.16')
  assert.equal(runnerBrowser(null), undefined)
  assert.equal(versionMismatch('140.0.7339.16', '140.0.7339.16'), undefined)
  assert.equal(versionMismatch('140.0.7339.16', '140.0.7339.80'), 'minor')
  assert.equal(versionMismatch('159.0.8154.59', '140.0.7339.16'), 'major')
  assert.equal(versionMismatch(undefined, '140.0.7339.16'), undefined)
})

test('an installed browser that cannot launch falls back to the managed Chromium', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mellow-browser-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const broken = join(dir, 'chrome')
  writeFileSync(broken, '#!/bin/sh\nexit 1\n')
  chmodSync(broken, 0o755)
  const b = await launchBrowser({}, { setup: { candidates: [{ name: 'Broken', path: broken }] } })
  try {
    assert.deepEqual(describeBrowser(b), {
      source: 'managed',
      name: 'Chromium',
      version: b.version(),
    })
  } finally {
    await b.close()
  }
  // MELLOW_BROWSER launches exactly that executable.
  const own = await launchBrowser({}, { setup: { override: chromium.executablePath() } })
  try {
    assert.equal(describeBrowser(own).source, 'env')
  } finally {
    await own.close()
  }
  await assert.rejects(
    launchBrowser({}, { setup: { override: undefined, candidates: [], managed: join(dir, 'x') } }),
    /No compatible Chrome or Chromium was found/,
  )
})

test('the app offers a managed download when no browser is found', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mellow-test-'))
  // Nothing installed and the managed Chromium "missing" until the fake download finishes.
  let downloaded = false
  let finish = () => {}
  const managed = chromium.executablePath()
  const { app, origin } = await start(0, dir, {
    headless: true,
    browser: {
      override: undefined,
      candidates: [],
      exists: (p) => p === managed && downloaded,
      install: () =>
        new Promise<void>((done) => (finish = done)).then(() => void (downloaded = true)),
    },
  })
  const browser = await chromium.launch()
  t.after(async () => {
    await browser.close()
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const api = async (path: string, body?: unknown) => {
    const r = await fetch(origin + '/api/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'x-mellow': '1', ...(body ? { 'content-type': 'application/json' } : {}) },
      body: JSON.stringify(body),
    })
    assert.equal(r.status, 200)
    return r.json() as Promise<any>
  }
  assert.deepEqual(await api('browser'), {
    source: 'none',
    error:
      'No compatible Chrome or Chromium was found. Download Chromium in the app or run `npm run browser`.',
    managed: false,
    installing: false,
    options: [],
    preference: {},
  })
  const p = await browser.newPage()
  p.setDefaultTimeout(7500)
  await p.goto(origin)
  const notice = p.getByRole('status').filter({ hasText: 'No compatible Chrome or Chromium' })
  await notice.waitFor()
  await notice.getByRole('button', { name: 'Download Chromium' }).click()
  await notice.getByText('Downloading Chromium').waitFor()
  assert.equal((await api('browser')).installing, true)
  finish()
  // Once downloaded, runs use the managed Chromium and the notice goes away.
  await notice.waitFor({ state: 'detached', timeout: 10_000 })
  const info = await api('browser')
  assert.equal(info.source, 'managed')
  assert.equal(info.managed, true)
  assert.match(info.version, /^\d+\.\d+/)
  // Settings > System shows the managed Chromium as the browser runner.
  await p.getByRole('button', { name: 'Settings', exact: true }).click()
  await p.getByRole('tab', { name: 'System' }).click()
  await p
    .locator('.settings-row', { hasText: 'Browser runner' })
    .getByText('Chromium ' + info.version)
    .waitFor()
  await p.getByRole('button', { name: /^Tests/ }).click()

  // Reports show the browser version a run used.
  await p
    .locator('.tr')
    .filter({ hasText: 'Add a notebook' })
    .getByText('Run', { exact: true })
    .click()
  await p.getByText('Failed', { exact: true }).waitFor({ timeout: 14000 })
  await p
    .locator('.reportTitle + p')
    .getByText('Chromium ' + info.version)
    .waitFor()
  const { runs } = await api('state')
  assert.deepEqual((await api('runs/' + runs[0].id)).browser, {
    name: 'Chromium',
    version: info.version,
  })
})
