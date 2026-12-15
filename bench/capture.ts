// Capture-cost benchmark (PLAN.md §4). Runs the reference journey with capture on and off in
// paired trials and compares the results with the acceptance budgets. Usage: npm run bench -- --trials 30
import Fastify from 'fastify'
import { chromium } from 'playwright'
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { loadavg, tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { gzipSync } from 'node:zlib'
import { buildBundle } from '../cloud/bundle.ts'
import { summary } from '../cloud/worker.ts'
import { configureBrowsers } from '../server/browser.ts'
import { execute } from '../server/engine.ts'
import { journey, reference } from '../server/reference.ts'
import type { Run } from '../src/model.ts'
import { SCHEMA_VERSION } from '../src/definition.ts'
import { describeMachine, machine, markdown, median, p95 } from './machine.ts'

const KB = 1024,
  MB = KB * KB
export type Attempt = {
  variant: 'failing' | 'passing'
  capture: boolean
  status: Run['status']
  ms: number
  steps: number
  failedStep: number
  requests: number
  images: number
  imageBytes: number
  metaBytes: number
  metaGzipBytes: number
  evidenceBytes: number
  uploadBytes: number
  /** What a cloud worker records for the attempt: the step summary on attempts.result (JSON). */
  summaryBytes: number
  /** The detailed evidence bundle (cloud/bundle.ts): gzipped request chunks, images and index.
   * Uploaded for a failed attempt, and for a passing one only in a diagnostic run. */
  bundleBytes: number
  nodeRssPeak: number
  browserRssPeak: number
  tempPeak: number
}

function size(path: string): number {
  try {
    const st = statSync(path)
    if (!st.isDirectory()) return st.size
    return readdirSync(path).reduce((n, f) => n + size(join(path, f)), 0)
  } catch {
    return 0 // Files disappear while Chromium runs.
  }
}
// Every process as `pid ppid rss-in-KB command line` rows: `ps` on macOS and Linux; on Windows,
// which has no `ps`, Win32_Process through PowerShell (working set, Windows' resident memory).
async function processTable() {
  const run = promisify(execFile)
  if (process.platform !== 'win32')
    return (await run('ps', ['-A', '-ww', '-o', 'pid=,ppid=,rss=,args='], { maxBuffer: 64 * MB }))
      .stdout
  const script =
    'Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,WorkingSetSize,CommandLine' +
    " | ForEach-Object { '{0} {1} {2} {3}' -f $_.ProcessId, $_.ParentProcessId," +
    ' [math]::Round($_.WorkingSetSize / 1KB), $_.CommandLine }'
  const { stdout } = await run(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { maxBuffer: 64 * MB, windowsHide: true },
  )
  return stdout
}

// Chromium processes descended from this one (browser, renderer, GPU and utility): summed
// resident memory, which double counts shared pages so is an upper bound, and profile dirs.
async function browserProcesses() {
  const rows = (await processTable())
    .trim()
    .split(/\r?\n/)
    .map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s*(.*)$/))
    .filter((m) => !!m)
    .map((m) => [Number(m[1]), Number(m[2]), Number(m[3]), m[4]] as const)
  const tree = new Set([process.pid]),
    profiles = new Set<string>()
  let rss = 0,
    grew = true
  while (grew) {
    grew = false
    for (const [pid, ppid, kb, args] of rows)
      if (!tree.has(pid) && tree.has(ppid)) {
        tree.add(pid)
        grew = true
        if (!/chrom|headless/i.test(args)) continue
        rss += kb * KB
        // Windows quotes a path with spaces, around the whole argument or around the value.
        const dir = (args.match(/"--user-data-dir=([^"]*)"/) ??
          args.match(/--user-data-dir="([^"]*)"/) ??
          args.match(/--user-data-dir=(\S+)/))?.[1]
        if (dir) profiles.add(dir)
      }
  }
  return { rss, profiles }
}

async function attempt(
  origin: string,
  root: string,
  variant: Attempt['variant'],
  capture: boolean,
) {
  const dir = mkdtempSync(join(root, 'attempt-'))
  const run: Run = {
    id: variant + '-' + capture,
    test: {
      id: 'reference',
      schema: SCHEMA_VERSION,
      name: 'Reference journey',
      version: 1,
      updated: 0,
      steps: journey,
    },
    env: {
      id: variant,
      name: variant,
      url: origin + '/reference/' + (variant === 'failing' ? 'staging' : 'fixed') + '/',
    },
    status: 'Queued',
    created: Date.now(),
    duration: 0,
    frames: [],
    requests: [],
  }
  let nodeRssPeak = 0,
    browserRssPeak = 0,
    tempPeak = 0,
    sampling = Promise.resolve()
  const sample = () =>
    (sampling = sampling.then(async () => {
      nodeRssPeak = Math.max(nodeRssPeak, process.memoryUsage.rss())
      const c = await browserProcesses().catch(() => ({ rss: 0, profiles: [] }))
      browserRssPeak = Math.max(browserRssPeak, c.rss)
      tempPeak = Math.max(
        tempPeak,
        [...c.profiles].reduce((n, d) => n + size(d), size(dir)),
      )
    }))
  const timer = setInterval(sample, 250)
  const t0 = performance.now()
  // Persist the run snapshot after every step, as the service does with SQLite.
  await execute(run, { capture }, dir, () =>
    writeFileSync(join(dir, 'run.json'), JSON.stringify(run)),
  )
  const ms = performance.now() - t0
  clearInterval(timer)
  await sampling
  const images = readdirSync(dir).filter((f) => f.endsWith('.jpg'))
  const imageBytes = images.reduce((n, f) => n + size(join(dir, f)), 0)
  tempPeak = Math.max(tempPeak, size(dir))
  const bundle = capture ? buildBundle(run, dir) : undefined
  rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
  const meta = Buffer.from(JSON.stringify(run))
  const metaGzipBytes = gzipSync(meta).length
  return {
    variant,
    capture,
    status: run.status,
    ms,
    steps: run.test.steps.length,
    failedStep: run.frames.findIndex((f) => f.error) + 1,
    requests: run.requests.length,
    images: images.length,
    imageBytes,
    metaBytes: meta.length,
    metaGzipBytes,
    evidenceBytes: imageBytes + meta.length,
    uploadBytes: imageBytes + metaGzipBytes,
    summaryBytes: Buffer.byteLength(JSON.stringify(summary(run))),
    bundleBytes: bundle ? bundle.bytes + Buffer.byteLength(JSON.stringify(bundle.index)) : 0,
    nodeRssPeak,
    browserRssPeak,
    tempPeak,
  } satisfies Attempt
}

export async function bench({
  trials = 30,
  warmup = 1,
  log = console.log as (s: string) => void,
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'mellow-bench-'))
  const app = Fastify()
  await app.register(reference)
  const origin = await app.listen({ port: 0, host: '127.0.0.1' })
  // Measure Playwright's Chromium, as recorded results do, never an installed Chrome.
  configureBrowsers({ override: 'managed' })
  const probe = await chromium.launch()
  const m = machine(probe.version())
  await probe.close()
  const attempts: Attempt[] = []
  try {
    for (let w = 0; w < warmup; w++) await attempt(origin, root, 'failing', true)
    for (let t = 0; t < trials; t++) {
      // Alternate which mode goes first so warm caches and drift do not favour one side.
      const order = t % 2 ? [false, true] : [true, false]
      for (const variant of ['failing', 'passing'] as const)
        for (const capture of order) attempts.push(await attempt(origin, root, variant, capture))
      const last = attempts.slice(-4)
      log(
        `trial ${t + 1}/${trials}: ` +
          last
            .map((a) => `${a.variant}/${a.capture ? 'on' : 'off'} ${Math.round(a.ms)}ms`)
            .join(', '),
      )
    }
  } finally {
    await app.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10 })
  }
  return { machine: m, trials, warmup, attempts, summary: summarise(attempts) }
}

function summarise(attempts: Attempt[]) {
  const pick = (variant: Attempt['variant'], capture: boolean) =>
    attempts.filter((a) => a.variant === variant && a.capture === capture)
  const paired = (variant: Attempt['variant']) => {
    const on = pick(variant, true),
      off = pick(variant, false)
    return on.map((a, i) => ((a.ms - off[i].ms) / off[i].ms) * 100)
  }
  const overhead = (variant: Attempt['variant']) => median(paired(variant))
  const failOn = pick('failing', true),
    passOn = pick('passing', true),
    all = attempts
  return {
    overheadPct: overhead('failing'),
    passingOverheadPct: overhead('passing'),
    overheadP95: p95(paired('failing')),
    passingSummary: median(passOn.map((a) => a.summaryBytes)),
    passingSummaryMax: Math.max(...passOn.map((a) => a.summaryBytes)),
    passingBundle: median(passOn.map((a) => a.bundleBytes)),
    failedBundleP95: p95(failOn.map((a) => a.bundleBytes)),
    failedBundleMax: Math.max(...failOn.map((a) => a.bundleBytes)),
    ms: {
      failingOn: median(failOn.map((a) => a.ms)),
      failingOff: median(pick('failing', false).map((a) => a.ms)),
      passingOn: median(passOn.map((a) => a.ms)),
      passingOff: median(pick('passing', false).map((a) => a.ms)),
    },
    steps: failOn[0]?.steps ?? 0,
    failedStep: median(failOn.map((a) => a.failedStep)),
    requests: median(failOn.map((a) => a.requests)),
    passingRequests: median(passOn.map((a) => a.requests)),
    statuses: [...new Set(attempts.map((a) => a.variant + ':' + a.status))],
    passingEvidence: median(passOn.map((a) => a.evidenceBytes)),
    passingEvidenceMax: Math.max(...passOn.map((a) => a.evidenceBytes)),
    uploadPassingMax: Math.max(...passOn.map((a) => a.uploadBytes)),
    passingImages: median(passOn.map((a) => a.images)),
    passingMetaGzip: median(passOn.map((a) => a.metaGzipBytes)),
    failedEvidenceP95: p95(failOn.map((a) => a.evidenceBytes)),
    failedEvidenceMax: Math.max(...failOn.map((a) => a.evidenceBytes)),
    failedImages: median(failOn.map((a) => a.images)),
    uploadPassing: median(passOn.map((a) => a.uploadBytes)),
    nodeRssPeak: Math.max(...all.map((a) => a.nodeRssPeak)),
    browserRssOn: median(attempts.filter((a) => a.capture).map((a) => a.browserRssPeak)),
    browserRssOff: median(attempts.filter((a) => !a.capture).map((a) => a.browserRssPeak)),
    browserRssMax: Math.max(...all.map((a) => a.browserRssPeak)),
    tempOn: median(attempts.filter((a) => a.capture).map((a) => a.tempPeak)),
    tempOff: median(attempts.filter((a) => !a.capture).map((a) => a.tempPeak)),
    tempMax: Math.max(...all.map((a) => a.tempPeak)),
  }
}

const kb = (n: number) => (n / KB).toFixed(1) + ' KB'
const mb = (n: number) => (n / MB).toFixed(2) + ' MB'
const pass = (ok: boolean) => (ok ? 'PASS' : 'FAIL')
export function table(r: Awaited<ReturnType<typeof bench>>) {
  const s = r.summary,
    m = r.machine
  const rows = [
    ['Metric', 'Budget', 'Measured', 'Result'],
    [
      'Median execution overhead (paired, failing journey)',
      '≤ 10%',
      `${s.overheadPct.toFixed(1)}% (${Math.round(s.ms.failingOn)} vs ${Math.round(s.ms.failingOff)} ms); paired p95 ${s.overheadP95.toFixed(1)}%`,
      pass(s.overheadPct <= 10),
    ],
    [
      'Passing evidence uploaded per test (step summary JSON on attempts.result)',
      '≤ 100 KB',
      `${kb(s.passingSummary)} median, ${kb(s.passingSummaryMax)} max (no images or request records)`,
      pass(s.passingSummaryMax <= 100 * KB),
    ],
    [
      'Failed evidence uploaded per test, p95 (bundle: gzip request chunks, images, index)',
      '≤ 5 MB',
      `${mb(s.failedBundleP95)} (${s.failedImages} images; ${mb(s.failedEvidenceP95)} on the worker)`,
      pass(s.failedBundleP95 <= 5 * MB),
    ],
    [
      'Failed evidence per test, max',
      '≤ 10 MB hard cap',
      `${mb(s.failedBundleMax)} uploaded, ${mb(s.failedEvidenceMax)} on the worker`,
      pass(Math.max(s.failedBundleMax, s.failedEvidenceMax) <= 10 * MB),
    ],
    [
      'Failed step visible on cold report load',
      '< 2 s p95 at 20 Mbps, 50 ms',
      'see npm run bench:report',
      'n/a',
    ],
    ['Move to prefetched adjacent step', '< 100 ms p95', 'see npm run bench:report', 'n/a'],
    ['Local app ready to edit', '< 3 s on reference laptop', 'see npm run bench:report', 'n/a'],
  ]
  const info = [
    ['Measurement', 'Value'],
    [
      'Reference journey',
      `${s.steps} steps, ${s.requests} requests (passing ${s.passingRequests}), fails at step ${s.failedStep}`,
    ],
    ['Statuses', s.statuses.join(', ')],
    [
      'Median overhead, passing journey',
      `${s.passingOverheadPct.toFixed(1)}% (${Math.round(s.ms.passingOn)} vs ${Math.round(s.ms.passingOff)} ms)`,
    ],
    [
      'Passing attempt in full (images + gzip run JSON, as the local app keeps it)',
      `${kb(s.uploadPassing)} median, ${kb(s.uploadPassingMax)} max (${s.passingImages} images; ${kb(s.passingEvidence)} stored)`,
    ],
    ['Passing attempt of a diagnostic run (bundle, uploaded on request)', kb(s.passingBundle)],
    ['Passing run JSON without images, gzip', kb(s.passingMetaGzip)],
    ['Worker Node RSS peak', mb(s.nodeRssPeak)],
    [
      'Chromium RSS peak (process tree, ps)',
      `capture on ${mb(s.browserRssOn)}, off ${mb(s.browserRssOff)} median; max ${mb(s.browserRssMax)}`,
    ],
    [
      'Temp disk peak per attempt (evidence + Chromium profile)',
      `capture on ${mb(s.tempOn)}, off ${mb(s.tempOff)} median; max ${mb(s.tempMax)}`,
    ],
    ['Evidence upload time', 'not measured: no object storage or upload path exists locally'],
    ['Cost per 1,000 attempts', 'not measured: no cloud worker pricing'],
    [
      'Load average at start / end',
      `${m.load.join(' ')} / ${loadavg()
        .map((n) => n.toFixed(1))
        .join(' ')}`,
    ],
  ]
  const md = markdown
  return [
    `Machine: ${describeMachine(m)}`,
    `Trials: ${r.trials} paired (+${r.warmup} warm-up discarded), order alternated per pair`,
    '',
    md(rows),
    '',
    md(info),
  ].join('\n')
}

if (process.argv[1]?.endsWith('capture.ts')) {
  const arg = (name: string, d: number) => {
    const i = process.argv.indexOf('--' + name)
    return i > 0 ? Number(process.argv[i + 1]) : d
  }
  const r = await bench({ trials: arg('trials', 30), warmup: arg('warmup', 1) })
  const out = join(import.meta.dirname, 'results')
  mkdirSync(out, { recursive: true })
  writeFileSync(join(out, 'latest.json'), JSON.stringify(r, null, 2))
  const text = table(r)
  writeFileSync(join(out, 'latest.md'), text + '\n')
  console.log('\n' + text + '\n\nWrote ' + join(out, 'latest.json'))
}
