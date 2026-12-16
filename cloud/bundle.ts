import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import type { RequestInfo, Run } from '../src/model.ts'
import { evidenceCap, stepRequests, type Scope } from '../src/evidence.ts'
import { reportIndex, type ReportIndex } from '../src/report.ts'
import type { AttemptState } from './attempts.ts'

// Detailed evidence bundles, built on the worker from an attempt's report and temp directory and
// handed to its backend (cloud/workerbackend.ts), which stores them (cloud/evidence.ts). A worker
// uploads one for a failed, cancelled, infrastructure_error or interrupted attempt, or for any
// attempt of a diagnostic run; a passing attempt keeps only the compact summary on
// attempts.result. A bundle is:
//   steps/<scope>.json.gz    gzipped { requests: RequestInfo[] } for one scope (a step index,
//                            'setup' or 'teardown'): exactly what stepRequests() shows for it
//   images/<sha256>.jpg      step screenshots, stored once per content hash
// plus a BundleIndex in Postgres (evidence_bundles.report_index) that maps every scope to its
// objects, so a viewer renders the focus (failed) step first and fetches the rest on demand.

/** Reason a bundle was uploaded. */
export type EvidenceReason = Exclude<AttemptState, 'queued' | 'running' | 'passed'> | 'diagnostic'
export type Outcome = Exclude<AttemptState, 'queued' | 'running'>

/** Whether an attempt with this outcome uploads a detailed bundle, and why. */
export function evidenceReason(outcome: Outcome, diagnostic: boolean): EvidenceReason | undefined {
  if (outcome !== 'passed') return outcome
  return diagnostic ? 'diagnostic' : undefined
}

export type ScopeEvidence = {
  /** Requests stepRequests() shows for this scope. */
  requests: number
  /** Object names (relative to the bundle) holding this scope's request records and image. */
  objects: { requests?: string; image?: string }
  /** Evidence of this scope left out to stay under the size cap. 'excerpts': its request records
   * are kept without their body excerpts. */
  omitted?: ('requests' | 'image' | 'excerpts')[]
}

export type Omitted = {
  /** Distinct images left out. */
  images: number
  /** Request chunks (scopes) left out, and the request records they held. */
  requestChunks: number
  requests: number
  /** Approved body excerpts removed from the request records kept. */
  excerpts: number
  /** The runner already dropped screenshots while capturing (Run.truncated). */
  capture?: boolean
}

/** What the viewer loads first. ReportIndex (src/report.ts) plus where each scope's evidence is. */
export type BundleIndex = ReportIndex & {
  format: 1
  /** Step index to show first: the failed step, else the interrupted or last step. */
  focus?: number
  /** Keyed by scope: '0', '1', … for steps, 'setup' and 'teardown'. */
  evidence: Record<string, ScopeEvidence>
  omitted: Omitted
}

export type BundleObject = {
  name: string
  kind: 'requests' | 'image'
  /** Step IDs (or 'setup' / 'teardown') the object belongs to. */
  steps: string[]
  body: Buffer
  /** Uncompressed size. */
  raw: number
  sha256: string
}

/** Default hard cap of one bundle (PLAN.md: 10 MB for failed evidence). */
export const defaultMaxBytes = evidenceCap

/** Settings from the environment: CLOUD_EVIDENCE_MAX_BYTES, and CLOUD_EVIDENCE_DAYS and
 * CLOUD_SUMMARY_DAYS, the retention of projects without their own (cloud/retention.ts). */
export function evidenceOptions() {
  const days = (name: string) => {
    const v = process.env[name]
    return v !== undefined && v !== '' ? Number(v) : undefined
  }
  return {
    maxBytes: Number(process.env.CLOUD_EVIDENCE_MAX_BYTES) || undefined,
    retentionDays: days('CLOUD_EVIDENCE_DAYS'),
    summaryDays: days('CLOUD_SUMMARY_DAYS'),
  }
}

const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')

/**
 * Build an attempt's bundle from its report and temp directory. Never exceeds `maxBytes`. When
 * everything does not fit, optional body excerpts go first (other steps', then the focus step's).
 * Then the focus step's requests and image are kept (reserved for failure details), then request
 * chunks, nearest the focus first, then images, nearest first. What does not fit is left out and
 * counted. The runner keeps an attempt's evidence under the default cap while capturing
 * (server/engine.ts), so at that cap the focus step's evidence always fits.
 */
export function buildBundle(run: Run, dir: string, maxBytes = defaultMaxBytes) {
  // A configured cap may be lower, never above the hard cap.
  maxBytes = Math.min(maxBytes, defaultMaxBytes)
  const report = reportIndex(run)
  const n = run.frames.length
  const interrupted = run.frames.findIndex((f) => f.interrupted)
  const focus = report.failed ?? (interrupted >= 0 ? interrupted : n ? n - 1 : undefined)
  const scopes: Scope[] = ['setup', ...run.frames.map((_, i) => i), 'teardown']
  const label = (s: Scope) => (typeof s === 'number' ? (run.frames[s].step ?? String(s)) : s)
  const position = (s: Scope) => (s === 'setup' ? -1 : s === 'teardown' ? n : s)
  const distance = (s: Scope) => Math.abs(position(s) - (focus ?? n))

  type Candidate = BundleObject & {
    scopes: Scope[]
    rank: number
    required: boolean
    count: number
    /** Requests whose records are kept without their body excerpts. */
    stripped?: string[]
  }
  const candidates: Candidate[] = []
  const chunk = (s: Scope, requests: RequestInfo[]): Candidate => {
    const json = JSON.stringify({ requests })
    const body = gzipSync(json)
    return {
      name: `steps/${s}.json.gz`,
      kind: 'requests',
      steps: [label(s)],
      scopes: [s],
      body,
      raw: Buffer.byteLength(json),
      sha256: sha(body),
      required: s === focus,
      rank: distance(s),
      count: requests.length,
    }
  }
  const chunks = new Map<Scope, RequestInfo[]>()
  for (const s of scopes) {
    const requests = stepRequests(run, s)
    if (!requests.length) continue
    chunks.set(s, requests)
    candidates.push(chunk(s, requests))
  }
  const images = new Map<string, Candidate>()
  for (const [i, f] of run.frames.entries()) {
    if (!f.image || !/^[0-9a-f]{64}\.jpg$/.test(f.image) || !existsSync(join(dir, f.image)))
      continue
    const body = readFileSync(join(dir, f.image))
    const hash = sha(body)
    const seen = images.get(hash)
    if (seen) {
      seen.steps.push(label(i))
      seen.scopes.push(i)
      seen.required ||= i === focus
      seen.rank = Math.min(seen.rank, distance(i))
      continue
    }
    const image: Candidate = {
      name: `images/${hash}.jpg`,
      kind: 'image',
      steps: [label(i)],
      scopes: [i],
      body,
      raw: body.length,
      sha256: hash,
      required: i === focus,
      // Images rank after every request chunk: they go first when space runs out.
      rank: n + 2 + distance(i),
      count: 1,
    }
    images.set(hash, image)
    candidates.push(image)
  }

  // Over the cap: drop body excerpts, other steps' first, then the focus step's too if its
  // evidence alone does not fit.
  const size = (list: Candidate[]) => list.reduce((t, c) => t + c.body.length, 0)
  const strip = (focused: boolean) => {
    for (const [i, c] of candidates.entries()) {
      const s = c.scopes[0]
      const requests = chunks.get(s)
      if (c.kind !== 'requests' || !requests || (s === focus) !== focused) continue
      const cut = requests.filter((q) => q.excerpt !== undefined)
      if (!cut.length) continue
      candidates[i] = chunk(
        s,
        requests.map((q) =>
          q.excerpt === undefined
            ? q
            : { ...q, excerpt: undefined, excerptWithheld: 'size' as const },
        ),
      )
      candidates[i].stripped = cut.map((q) => q.id + ' ' + q.url)
    }
  }
  if (size(candidates) > maxBytes) strip(false)
  if (size(candidates.filter((c) => c.required)) > maxBytes) strip(true)

  // The failure screenshot is packed before the failed step's requests, so a tight cap keeps it.
  const image = (c: Candidate) => Number(c.required && c.kind === 'image')
  candidates.sort(
    (a, b) => Number(b.required) - Number(a.required) || image(b) - image(a) || a.rank - b.rank,
  )
  const kept: Candidate[] = []
  const dropped: Candidate[] = []
  let bytes = 0
  for (const c of candidates)
    if (bytes + c.body.length <= maxBytes) {
      kept.push(c)
      bytes += c.body.length
    } else dropped.push(c)

  const evidence: Record<string, ScopeEvidence> = {}
  for (const s of scopes)
    evidence[String(s)] = {
      requests:
        s === 'setup'
          ? report.setup
          : s === 'teardown'
            ? report.teardown
            : report.frames[s].requests,
      objects: {},
    }
  for (const c of kept)
    for (const s of c.scopes) {
      evidence[String(s)].objects[c.kind === 'image' ? 'image' : 'requests'] = c.name
      if (c.stripped) (evidence[String(s)].omitted ??= []).push('excerpts')
    }
  for (const c of dropped)
    for (const s of c.scopes)
      (evidence[String(s)].omitted ??= []).push(c.kind === 'image' ? 'image' : 'requests')

  const omitted: Omitted = {
    images: dropped.filter((c) => c.kind === 'image').length,
    requestChunks: dropped.filter((c) => c.kind === 'requests').length,
    requests: dropped.filter((c) => c.kind === 'requests').reduce((t, c) => t + c.count, 0),
    excerpts: new Set(kept.flatMap((c) => c.stripped ?? [])).size,
    ...(run.truncated ? { capture: true } : {}),
  }
  const index: BundleIndex = { ...report, format: 1, focus, evidence, omitted }
  const objects: BundleObject[] = kept.map(({ name, kind, steps, body, raw, sha256 }) => ({
    name,
    kind,
    steps,
    body,
    raw,
    sha256,
  }))
  return { index, objects, bytes, rawBytes: kept.reduce((t, c) => t + c.raw, 0), omitted }
}

export type Bundle = ReturnType<typeof buildBundle>

/** What a worker hands its backend for an attempt: the bundle built locally and why. */
export type EvidenceUpload = Bundle & { reason: EvidenceReason }

/** The upload for an attempt with this outcome, or undefined when it keeps no detailed evidence. */
export function attemptEvidence(
  run: Run,
  dir: string,
  outcome: Outcome,
  diagnostic: boolean,
  maxBytes?: number,
): EvidenceUpload | undefined {
  const reason = evidenceReason(outcome, diagnostic)
  if (!reason || (!run.frames.length && !run.requests.length)) return undefined
  return { ...buildBundle(run, dir, maxBytes), reason }
}
