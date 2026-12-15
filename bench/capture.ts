// Capture-cost benchmark (PLAN.md §4). Runs the reference journey with capture on and off in
// paired trials and compares the results with the acceptance budgets. Usage: npm run bench -- --trials 30
import Fastify from 'fastify'
import { chromium } from 'playwright'
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { cpus, platform, release, tmpdir, totalmem } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { gzipSync } from 'node:zlib'
import { configureBrowsers } from '../server/browser.ts'
import { execute } from '../server/engine.ts'
import { journey, reference } from '../server/reference.ts'
import type { Run } from '../src/model.ts'
import { SCHEMA_VERSION } from '../src/definition.ts'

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
  nodeRssPeak: number
  browserRssPeak: number
  tempPeak: number
}

const median = (xs: number[]) => quantile(xs, 0.5)
function quantile(xs: number[], q: number) {
  const s = [...xs].sort((a, b) => a - b)
  if (!s.length) return NaN
  const at = (s.length - 1) * q,
    lo = Math.floor(at)
  return s[lo] + (s[Math.ceil(at)] - s[lo]) * (at - lo)
}
const p95 = (xs: number[]) => quantile(xs, 0.95)

function size(path: string): number {
  try {
    const st = statSync(path)
    if (!st.isDirectory()) return st.size
    return readdirSync(path).reduce((n, f) => n + size(join(path, f)), 0)
  } catch {
    return 0 // Files disappear while Chromium runs.
  }
}
// Chromium processes descended from this one (browser, renderer, GPU and utility): summed
// resident memory, which double counts shared pages so is an upper bound, and profile dirs.
async function browserProcesses() {
  const { stdout } = await promisify(execFile)('ps', ['-A', '-ww', '-o', 'pid=,ppid=,rss=,args='], {
    maxBuffer: 64 * MB,
  })
  const rows = stdout
    .trim()
    .split('\n')
    .map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/))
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
        const dir = args.match(/--user-data-dir=(\S+)/)?.[1]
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
  rmSync(dir, { recursive: true, force: true })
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
  const machine = {
    cpu: cpus()[0]?.model ?? 'unknown',
    cores: cpus().length,
    memoryGB: Math.round(totalmem() / 1024 ** 3),
    os: platform() + ' ' + release(),
    node: process.version,
    chromium: probe.version(),
  }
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
    rmSync(root, { recursive: true, force: true })
  }
  return { machine, trials, warmup, attempts, summary: summarise(attempts) }
}

function summarise(attempts: Attempt[]) {
  const pick = (variant: Attempt['variant'], capture: boolean) =>
    attempts.filter((a) => a.variant === variant && a.capture === capture)
  const overhead = (variant: Attempt['variant']) => {
    const on = pick(variant, true),
      off = pick(variant, false)
    return median(on.map((a, i) => (a.ms - off[i].ms) / off[i].ms)) * 100
  }
  const failOn = pick('failing', true),
    passOn = pick('passing', true),
    all = attempts
  return {
    overheadPct: overhead('failing'),
    passingOverheadPct: overhead('passing'),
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
    uploadFailedP95: p95(failOn.map((a) => a.uploadBytes)),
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
      `${s.overheadPct.toFixed(1)}% (${Math.round(s.ms.failingOn)} vs ${Math.round(s.ms.failingOff)} ms)`,
      pass(s.overheadPct <= 10),
    ],
    [
      'Passing evidence uploaded per test (images + gzip run JSON)',
      '≤ 100 KB',
      `${kb(s.uploadPassing)} median, ${kb(s.uploadPassingMax)} max (${s.passingImages} images; ${kb(s.passingEvidence)} stored)`,
      pass(s.uploadPassingMax <= 100 * KB),
    ],
    [
      'Failed evidence per test, p95',
      '≤ 5 MB',
      `${mb(s.failedEvidenceP95)} (${s.failedImages} images)`,
      pass(s.failedEvidenceP95 <= 5 * MB),
    ],
    [
      'Failed evidence per test, max',
      '≤ 10 MB hard cap',
      mb(s.failedEvidenceMax),
      pass(s.failedEvidenceMax <= 10 * MB),
    ],
    [
      'Failed step visible on cold report load',
      '< 2 s p95 at 20 Mbps, 50 ms',
      'not measured: this harness measures capture, not report navigation over a shaped network',
      'n/a',
    ],
    [
      'Move to prefetched adjacent step',
      '< 100 ms p95',
      'not measured: this harness does not measure report navigation latency',
      'n/a',
    ],
    [
      'Local app ready to edit',
      '< 3 s on reference laptop',
      'not measured: no agreed reference laptop; Electron start is outside this harness',
      'n/a',
    ],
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
      'Upload volume (images + gzip run JSON)',
      `failed p95 ${mb(s.uploadFailedP95)}, passing ${kb(s.uploadPassing)}`,
    ],
    ['Passing summary only (gzip run JSON, no images)', kb(s.passingMetaGzip)],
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
  ]
  const md = (t: string[][]) =>
    [t[0], t[0].map(() => '---'), ...t.slice(1)].map((r) => '| ' + r.join(' | ') + ' |').join('\n')
  return [
    `Machine: ${m.cpu}, ${m.cores} cores, ${m.memoryGB} GB, ${m.os}, Node ${m.node}, Chromium ${m.chromium}`,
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
