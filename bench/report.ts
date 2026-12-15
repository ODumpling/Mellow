// Report and app benchmark (PLAN.md §4, #31). Measures, against the acceptance budgets:
// - failed step visible on a cold report load, local and cloud, under a throttled network
// - moving to a prefetched adjacent step, under the same network
// - local app ready to edit, from launching the desktop app
// Usage: npm run bench:report -- --trials 30 --app-trials 15
import { _electron, chromium, type Browser, type Page } from 'playwright'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { loadavg, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { bootCloud } from '../cloud/testing.ts'
import { startWorker } from '../cloud/worker.ts'
import { dbBackend } from '../cloud/dbbackend.ts'
import { isFinal } from '../cloud/attempts.ts'
import { configureBrowsers } from '../server/browser.ts'
import { start } from '../server/index.ts'
import { memoryStore } from '../server/cloud.ts'
import { journey } from '../server/reference.ts'
import { stepLinkHash } from '../src/cloud.ts'
import { SCHEMA_VERSION } from '../src/definition.ts'
import type { ReportIndex } from '../src/report.ts'
import { describeMachine, machine, markdown, median, p95, type Machine } from './machine.ts'

const repo = resolve(import.meta.dirname, '..')

/** PLAN.md §4: 20 Mbps and 50 ms latency, applied with Chromium's network emulation (CDP). */
export const throttled = { mbps: 20, latencyMs: 50, cloudLatencyMs: 50 }
export const budgets = { coldMs: 2000, adjacentMs: 100, readyMs: 3000 }

type Network = typeof throttled
type Log = (s: string) => void

/** Throttle every request the page makes (document, app bundle, API and evidence). */
async function throttle(p: Page, n: Network) {
  const cdp = await p.context().newCDPSession(p)
  await cdp.send('Network.enable')
  const bytesPerSecond = (n.mbps * 1e6) / 8
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false,
    latency: n.latencyMs,
    downloadThroughput: bytesPerSecond,
    uploadThroughput: bytesPerSecond,
  })
}

/**
 * In the page: the time (performance.now(), from navigation start) at which step `n` (1-based) is
 * on screen in the three-pane report: selected in the step list, its screenshot loaded, its
 * requests listed and, for a failed step, its check outcome shown. Polled once per frame.
 */
function shown({ n, failed }: { n: number; failed: boolean }) {
  const line = document.querySelector('.steps .line.current')
  if (!line?.textContent?.startsWith(n + '. ')) return false
  const img = document.querySelector<HTMLImageElement>('.viewer .screen img')
  if (!img || img.alt !== 'After step ' + n || !img.complete || !img.naturalWidth) return false
  if (failed && !document.querySelector('.viewer .error')) return false
  const inspector = document.querySelector('.inspector')
  if (!inspector || inspector.textContent!.includes('Loading requests')) return false
  return performance.now()
}

/** Resolves once no request of the page has been in flight for `quietMs`. */
function settled(p: Page, quietMs = 150) {
  let inflight = 0,
    timer: NodeJS.Timeout | undefined
  return new Promise<void>((done) => {
    const check = () => {
      clearTimeout(timer)
      if (!inflight) timer = setTimeout(finish, quietMs)
    }
    const up = () => (inflight++, clearTimeout(timer))
    const down = () => ((inflight = Math.max(0, inflight - 1)), check())
    function finish() {
      p.off('request', up).off('requestfinished', down).off('requestfailed', down)
      done()
    }
    p.on('request', up).on('requestfinished', down).on('requestfailed', down)
    check()
  })
}

/** Press ArrowLeft and time it from the key event until the previous step is on screen. */
async function stepBack(p: Page, n: number) {
  await p.evaluate(() =>
    addEventListener('keydown', () => ((window as any).__key = performance.now()), {
      capture: true,
      once: true,
    }),
  )
  await p.keyboard.press('ArrowLeft')
  const at = await p.waitForFunction(shown, { n, failed: false }, { polling: 'raf' })
  return ((await at.jsonValue()) as number) - (await p.evaluate(() => (window as any).__key))
}

export type ReportSample = { report: 'local' | 'cloud'; coldMs: number; adjacentMs: number[] }

/**
 * Build a failed local run and a failed cloud attempt of the 30-step reference journey, then open
 * each report `trials` times in a fresh browser context (empty cache) under the throttled network.
 */
export async function benchReport({
  trials = 30,
  moves = 5,
  network = throttled,
  log = console.log as Log,
} = {}) {
  configureBrowsers({ override: 'managed' })
  const root = mkdtempSync(join(tmpdir(), 'mellow-bench-report-'))
  const cloud = await bootCloud()
  const cloudOrigin = new URL(cloud.url).origin,
    direct = globalThis.fetch
  const worker = startWorker({ backend: dbBackend(cloud), root: join(root, 'worker'), pollMs: 30 })
  const credentials = memoryStore()
  await credentials.save({ url: cloud.url.replace(/\/$/, ''), token: cloud.token })
  const local = await start(0, join(root, 'workspace'), {
    credentials,
    browser: { override: 'managed' },
  })
  let browser: Browser | undefined
  try {
    const api = async <T = any>(path: string, body?: unknown): Promise<T> => {
      const r = await fetch(local.origin + '/api/' + path, {
        method: body ? 'POST' : 'GET',
        headers: { 'x-mellow': '1', ...(body ? { 'content-type': 'application/json' } : {}) },
        body: JSON.stringify(body),
      })
      if (!r.ok) throw Error(path + ': ' + (await r.text()))
      return r.json() as Promise<T>
    }
    const baseUrl = local.origin + '/reference/staging/'
    log('Running the reference journey locally and in the cloud…')
    // Local: a test of the reference journey run by the desktop service against staging.
    const test = await api('tests', { name: 'Reference journey', steps: journey })
    const env = await api('envs', { name: 'Reference staging', url: baseUrl })
    const queued = await api('runs', { test: test.id, env: env.id })
    // Cloud: the same journey published, run by a worker and uploaded as an evidence bundle.
    const version = { schema: SCHEMA_VERSION, name: 'Reference journey', steps: journey }
    const put = await cloud.call('/v1/tests/reference/versions/1', {
      method: 'PUT',
      body: {
        ...version,
        test: 'reference',
        number: 1,
        summary: 'Bench',
        created: Date.now(),
        revision: 1,
      },
    })
    if (put.status >= 300) throw Error('Publish failed: ' + JSON.stringify(put.body))
    const started = await cloud.call('/v1/runs', {
      body: { testId: 'reference', target: { baseUrl } },
    })
    if (started.status !== 201) throw Error('Cloud run failed: ' + JSON.stringify(started.body))
    let cloudRun: any
    for (let i = 0; i < 1200; i++) {
      cloudRun = (await cloud.call('/v1/runs/' + started.body.id)).body
      if (isFinal(cloudRun.status)) break
      await new Promise((r) => setTimeout(r, 50))
    }
    let run: ReportIndex = await api('runs/' + queued.id + '/index')
    for (let i = 0; i < 1200 && !['Passed', 'Failed', 'Cancelled'].includes(run.status); i++) {
      await new Promise((r) => setTimeout(r, 50))
      run = await api('runs/' + queued.id + '/index')
    }
    if (run.failed === undefined) throw Error('The local run did not fail: ' + run.status)
    const attempt = cloudRun.items[0].attempts.at(-1)
    if (attempt.state !== 'failed') throw Error('The cloud attempt did not fail: ' + attempt.state)
    const failed = run.failed + 1
    const link = stepLinkHash({
      runId: started.body.id,
      attemptId: attempt.id,
      stepId: journey[run.failed].id,
    })
    const fixture = {
      steps: journey.length,
      failedStep: failed,
      requests: (await api('runs/' + queued.id)).requests.length,
      images: new Set(run.frames.map((f) => f.image).filter(Boolean)).size,
    }

    // The desktop service fetches cloud evidence over the internet too: add the same latency to
    // each of its requests to the cloud, on top of the throttled browser. Bandwidth is shaped once,
    // in the browser, so this overstates the cloud report's load time slightly.
    globalThis.fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input)
      if (url.startsWith(cloudOrigin))
        await new Promise((r) => setTimeout(r, network.cloudLatencyMs))
      return direct(input, init)
    }
    browser = await chromium.launch()
    const m = machine(browser.version())
    const samples: ReportSample[] = []
    for (let t = 0; t < trials; t++) {
      // Alternate which report goes first so drift does not favour one.
      const order = t % 2 ? (['cloud', 'local'] as const) : (['local', 'cloud'] as const)
      for (const report of order) {
        const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
        try {
          const p = await context.newPage()
          p.setDefaultTimeout(30_000)
          await throttle(p, network)
          const quiet = settled(p)
          if (report === 'cloud') await p.goto(local.origin + '/' + link)
          else {
            // The desktop app opens at the test library; the report is two clicks away.
            await p.goto(local.origin)
            await p.getByRole('button', { name: 'Runs', exact: true }).click()
            await p.locator('.tr:not(.th)').first().click()
          }
          const at = await p.waitForFunction(shown, { n: failed, failed: true }, { polling: 'raf' })
          const coldMs = (await at.jsonValue()) as number
          await quiet
          const adjacentMs: number[] = []
          for (let k = 1; k <= moves && failed - k >= 1; k++) {
            adjacentMs.push(await stepBack(p, failed - k))
            // Let the next neighbour's prefetch finish, so every move is to a prefetched step.
            await settled(p)
          }
          samples.push({ report, coldMs, adjacentMs })
          log(
            `trial ${t + 1}/${trials} ${report}: cold ${Math.round(coldMs)} ms, adjacent ` +
              adjacentMs.map((x) => Math.round(x)).join('/') +
              ' ms',
          )
        } finally {
          await context.close()
        }
      }
    }
    return { machine: m, network, trials, moves, fixture, samples }
  } finally {
    globalThis.fetch = direct
    await browser?.close()
    await local.app.close()
    await worker.stop()
    await cloud.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10 })
  }
}

export type AppSample = {
  /** false: TypeScript compiled afresh (TSX_DISABLE_CACHE), as on the first start after an update. */
  compileCache: boolean
  launchMs: number
  libraryMs: number
  editorMs: number
}

/**
 * Local app ready to edit: launch the desktop app on a fresh workspace (first start, so the
 * example tests are created too), wait for the test library, open the first test and wait for
 * its editor. `electron` launches the Electron shell as `npm run desktop` does (after the build);
 * `service` starts the local service in a new Node process and opens it in Chromium instead, for
 * machines without the Electron binary.
 */
export async function benchApp({
  trials = 15,
  mode = existsSync(join(repo, 'node_modules/electron/dist'))
    ? ('electron' as const)
    : ('service' as const),
  warmup = 1,
  log = console.log as Log,
} = {}) {
  if (!existsSync(join(repo, 'dist/index.html'))) throw Error('Run npm run build first')
  const samples: AppSample[] = []
  for (let t = -warmup; t < trials; t++) {
    const workspace = mkdtempSync(join(tmpdir(), 'mellow-bench-app-'))
    const env: Record<string, string> = { ...(process.env as Record<string, string>) }
    delete env.ELECTRON_RUN_AS_NODE
    // Every other start compiles the TypeScript sources afresh instead of using tsx's cache.
    const compileCache = t % 2 === 0
    if (compileCache) delete env.TSX_DISABLE_CACHE
    else env.TSX_DISABLE_CACHE = '1'
    let close = async () => {}
    try {
      const t0 = performance.now()
      let page: Page
      let launchMs: number
      if (mode === 'electron') {
        const app = await _electron.launch({
          args: [repo],
          cwd: repo,
          env: { ...env, MELLOW_WORKSPACE: workspace },
        })
        close = () => app.close()
        page = await app.firstWindow()
        launchMs = performance.now() - t0
      } else {
        const child = spawn(process.execPath, ['--import', 'tsx', join(repo, 'server/index.ts')], {
          cwd: repo,
          env: { ...env, PORT: '0', MELLOW_WORKSPACE: workspace },
          stdio: ['ignore', 'pipe', 'inherit'],
        })
        const origin = await new Promise<string>((done, fail) => {
          let out = ''
          child.stdout!.on('data', (d) => {
            out += d
            const m = out.match(/Mellow ready at (\S+)/)
            if (m) done(m[1])
          })
          child.on('exit', (code) => fail(Error('The service exited: ' + code)))
        })
        const b = await chromium.launch()
        const exited = new Promise((done) => child.once('exit', done))
        close = async () => {
          await b.close()
          // tsx relays SIGTERM to its loader, so the service may outlive it.
          child.kill('SIGKILL')
          // Windows keeps the workspace's files locked until the process is gone.
          await exited
        }
        page = await b.newPage({ viewport: { width: 1390, height: 900 } })
        launchMs = performance.now() - t0
        await page.goto(origin)
      }
      page.setDefaultTimeout(30_000)
      const first = page.locator('.tr:not(.th)').first()
      await first.waitFor()
      const libraryMs = performance.now() - t0
      await first.locator('div').first().click()
      await page.getByLabel('Test name').waitFor()
      await page.getByRole('group', { exact: true, name: 'Step 1' }).waitFor()
      const editorMs = performance.now() - t0
      if (t < 0) continue
      samples.push({ compileCache, launchMs, libraryMs, editorMs })
      log(
        `app ${t + 1}/${trials} (${mode}${compileCache ? '' : ', no compile cache'}): window ${Math.round(launchMs)} ms, library ` +
          `${Math.round(libraryMs)} ms, editor ${Math.round(editorMs)} ms`,
      )
    } finally {
      await close().catch(() => {})
      // Retries: on Windows, Chromium and Electron release their files a moment after exiting.
      rmSync(workspace, { recursive: true, force: true, maxRetries: 10 })
    }
  }
  return { mode, trials, warmup, samples }
}

const ms = (n: number) => Math.round(n) + ' ms'
const verdict = (ok: boolean) => (ok ? 'PASS' : 'FAIL')
export function reportTable(
  r: Awaited<ReturnType<typeof benchReport>>,
  a?: Awaited<ReturnType<typeof benchApp>>,
  loadEnd = loadavg(),
) {
  const of = (report: ReportSample['report']) => r.samples.filter((s) => s.report === report)
  const cold = (report: ReportSample['report']) => of(report).map((s) => s.coldMs)
  const adjacent = (report: ReportSample['report']) => of(report).flatMap((s) => s.adjacentMs)
  const net = `${r.network.mbps} Mbps, ${r.network.latencyMs} ms`
  const cloudNet = `${net} + ${r.network.cloudLatencyMs} ms per cloud request`
  const rows = [['Metric', 'Budget', 'p95', 'Median', 'Max', 'Samples', 'Result']]
  const add = (name: string, budget: number, xs: number[]) =>
    rows.push([
      name,
      '< ' + ms(budget),
      ms(p95(xs)),
      ms(median(xs)),
      ms(Math.max(...xs)),
      String(xs.length),
      verdict(p95(xs) < budget),
    ])
  for (const report of ['cloud', 'local'] as const) {
    const label = report === 'cloud' ? 'Cloud report (shared step link)' : 'Local report'
    const n = report === 'cloud' ? cloudNet : net
    add(`${label}: failed step visible on cold load (${n})`, budgets.coldMs, cold(report))
    add(`${label}: move to prefetched adjacent step (${n})`, budgets.adjacentMs, adjacent(report))
  }
  if (a) {
    const how = a.mode === 'electron' ? 'Electron' : 'service + Chromium'
    add(
      `Local app ready to edit (${how}, fresh workspace)`,
      budgets.readyMs,
      a.samples.map((s) => s.editorMs),
    )
  }
  const m: Machine = r.machine
  const info = [
    ['Measurement', 'Value'],
    [
      'Fixture',
      `${r.fixture.steps}-step reference journey, ${r.fixture.requests} requests, ` +
        `${r.fixture.images} distinct screenshots, fails at step ${r.fixture.failedStep}`,
    ],
    ['Trials', `${r.trials} cold loads per report, ${r.moves} adjacent moves each`],
  ]
  if (a) {
    const pick = (k: 'launchMs' | 'libraryMs') => a.samples.map((s) => s[k])
    info.push(
      [
        'App window open (median / p95)',
        `${ms(median(pick('launchMs')))} / ${ms(p95(pick('launchMs')))}`,
      ],
      [
        'App test library listed (median / p95)',
        `${ms(median(pick('libraryMs')))} / ${ms(p95(pick('libraryMs')))}`,
      ],
      [
        'App ready to edit with / without compile cache (p95)',
        `${ms(p95(a.samples.filter((s) => s.compileCache).map((s) => s.editorMs)))} / ` +
          ms(p95(a.samples.filter((s) => !s.compileCache).map((s) => s.editorMs))),
      ],
      ['App trials', `${a.trials} (+${a.warmup} warm-up discarded), fresh workspace each`],
    )
  }
  info.push([
    'Load average at start / end',
    `${m.load.join(' ')} / ${loadEnd.map((n) => n.toFixed(1)).join(' ')}`,
  ])
  return [`Machine: ${describeMachine(m)}`, '', markdown(rows), '', markdown(info)].join('\n')
}

if (process.argv[1]?.endsWith('report.ts')) {
  const arg = (name: string, d: number) => {
    const i = process.argv.indexOf('--' + name)
    return i > 0 ? Number(process.argv[i + 1]) : d
  }
  const r = await benchReport({ trials: arg('trials', 30), moves: arg('moves', 5) })
  const a =
    arg('app-trials', 15) > 0 ? await benchApp({ trials: arg('app-trials', 15) }) : undefined
  const out = join(import.meta.dirname, 'results')
  mkdirSync(out, { recursive: true })
  writeFileSync(join(out, 'report.json'), JSON.stringify({ ...r, app: a }, null, 2))
  const text = reportTable(r, a)
  writeFileSync(join(out, 'report.md'), text + '\n')
  console.log('\n' + text + '\n\nWrote ' + join(out, 'report.json'))
}
