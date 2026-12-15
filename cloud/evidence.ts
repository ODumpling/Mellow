import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import type { Run } from '../src/model.ts'
import { stepRequests, type Scope } from '../src/evidence.ts'
import { reportIndex, type ReportIndex } from '../src/report.ts'
import type { AttemptState } from './attempts.ts'
import type { Db } from './db.ts'
import type { Job } from './queue.ts'
import { contentMeta, evidencePrefix, type ObjectStore } from './storage.ts'

// Detailed evidence bundles. A worker uploads one for a failed, cancelled, infrastructure_error or
// interrupted attempt, or for any attempt of a diagnostic run; a passing attempt keeps only the
// compact summary on attempts.result. A bundle is:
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
  /** Evidence of this scope left out to stay under the size cap. */
  omitted?: ('requests' | 'image')[]
}

export type Omitted = {
  /** Distinct images left out. */
  images: number
  /** Request chunks (scopes) left out, and the request records they held. */
  requestChunks: number
  requests: number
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
export const defaultMaxBytes = 10 * 1024 * 1024

/** Settings from the environment: CLOUD_EVIDENCE_MAX_BYTES and CLOUD_EVIDENCE_DAYS. */
export function evidenceOptions() {
  const days = process.env.CLOUD_EVIDENCE_DAYS
  return {
    maxBytes: Number(process.env.CLOUD_EVIDENCE_MAX_BYTES) || undefined,
    retentionDays: days !== undefined && days !== '' ? Number(days) : undefined,
  }
}

const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')

/**
 * Build an attempt's bundle from its report and temp directory. Stays under `maxBytes`: the focus
 * step's requests and image are always kept (reserved for failure details); then request chunks,
 * nearest the focus first; then images, nearest first. What does not fit is left out and counted.
 */
export function buildBundle(run: Run, dir: string, maxBytes = defaultMaxBytes) {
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
  }
  const candidates: Candidate[] = []
  for (const s of scopes) {
    const requests = stepRequests(run, s)
    if (!requests.length) continue
    const json = JSON.stringify({ requests })
    const body = gzipSync(json)
    candidates.push({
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
    })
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

  candidates.sort((a, b) => Number(b.required) - Number(a.required) || a.rank - b.rank)
  const kept: Candidate[] = []
  const dropped: Candidate[] = []
  let bytes = 0
  for (const c of candidates)
    if (c.required || bytes + c.body.length <= maxBytes) {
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
    for (const s of c.scopes)
      evidence[String(s)].objects[c.kind === 'image' ? 'image' : 'requests'] = c.name
  for (const c of dropped)
    for (const s of c.scopes)
      (evidence[String(s)].omitted ??= []).push(c.kind === 'image' ? 'image' : 'requests')

  const omitted: Omitted = {
    images: dropped.filter((c) => c.kind === 'image').length,
    requestChunks: dropped.filter((c) => c.kind === 'requests').length,
    requests: dropped.filter((c) => c.kind === 'requests').reduce((t, c) => t + c.count, 0),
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

export type EvidenceOptions = { db: Db; store: ObjectStore; maxBytes?: number }

/**
 * The worker's `collect` hook: upload the attempt's bundle when its outcome calls for one, then
 * record the manifest. Objects are written before the manifest, so a manifest never names a
 * missing object; objects of a failed upload are deleted again.
 */
export function evidenceCollector({ db, store, maxBytes }: EvidenceOptions) {
  return async (job: Job, run: Run, dir: string, outcome: Outcome) => {
    const reason = evidenceReason(outcome, job.diagnostic)
    if (!reason || (!run.frames.length && !run.requests.length)) return
    const bundle = buildBundle(run, dir, maxBytes)
    const prefix = evidencePrefix(job.projectId, job.runId, job.attemptId)
    const written: string[] = []
    try {
      for (let i = 0; i < bundle.objects.length; i += 4) {
        // Settle the whole batch before failing, so every object written is known and deleted.
        const results = await Promise.allSettled(
          bundle.objects.slice(i, i + 4).map(async (o) => {
            await store.put(prefix + o.name, o.body)
            written.push(prefix + o.name)
          }),
        )
        const failed = results.find((r) => r.status === 'rejected')
        if (failed) throw failed.reason
      }
      await db.transaction(async (tx) => {
        await tx.query(
          `INSERT INTO evidence_bundles (attempt_id, project_id, run_id, reason, driver, prefix,
 report_index, object_count, bytes, raw_bytes, omitted)
 VALUES ($1, $2, $3, $4, $5, $6, $7::text::jsonb, $8, $9, $10, $11::text::jsonb)`,
          [
            job.attemptId,
            job.projectId,
            job.runId,
            reason,
            store.driver,
            prefix,
            JSON.stringify(bundle.index),
            bundle.objects.length,
            bundle.bytes,
            bundle.rawBytes,
            JSON.stringify(bundle.omitted),
          ],
        )
        for (const o of bundle.objects) {
          const meta = contentMeta(o.name)
          await tx.query(
            `INSERT INTO evidence_objects (attempt_id, project_id, name, kind, steps, content_type,
 content_encoding, size, sha256) VALUES ($1, $2, $3, $4, $5::text[], $6, $7, $8, $9)`,
            [
              job.attemptId,
              job.projectId,
              o.name,
              o.kind,
              o.steps,
              meta.contentType,
              meta.contentEncoding ?? null,
              o.body.length,
              o.sha256,
            ],
          )
        }
      })
    } catch (e) {
      await store.delete(written).catch(() => {})
      throw e
    }
  }
}

/** Download links last this long (seconds). */
export const linkSeconds = 300

/**
 * An attempt's evidence for the API: the manifest and index with short-lived links to every
 * object. Undefined when the attempt is not in the project (or not in the run). Attempts without
 * a bundle (passing, or no step ran) report `detailed: false` and their summary.
 */
export async function evidenceManifest(
  db: Db,
  store: ObjectStore,
  q: { project: string; run: string; attempt: string; origin: string },
) {
  const [attempt] = await db.query<{ state: AttemptState; result: unknown }>(
    'SELECT state, result FROM attempts WHERE id = $1 AND run_id = $2 AND project_id = $3',
    [q.attempt, q.run, q.project],
  )
  if (!attempt) return undefined
  const head = { runId: q.run, attemptId: q.attempt, state: attempt.state, summary: attempt.result }
  const [bundle] = await db.query<{
    reason: EvidenceReason
    prefix: string
    index: BundleIndex
    objects: number
    bytes: string
    rawBytes: string
    omitted: Omitted
    created: number
    expired: number | null
  }>(
    `SELECT reason, prefix, report_index AS index, object_count AS objects, bytes::text,
 raw_bytes::text AS "rawBytes", omitted,
 round(extract(epoch FROM created_at) * 1000)::float8 AS created,
 round(extract(epoch FROM expired_at) * 1000)::float8 AS expired
 FROM evidence_bundles WHERE attempt_id = $1 AND project_id = $2`,
    [q.attempt, q.project],
  )
  if (!bundle) return { ...head, detailed: false as const }
  const rows = await db.query<{
    name: string
    kind: 'requests' | 'image'
    steps: string[]
    contentType: string
    contentEncoding: string | null
    size: number
    sha256: string
  }>(
    `SELECT name, kind, steps, content_type AS "contentType", content_encoding AS "contentEncoding",
 size, sha256 FROM evidence_objects WHERE attempt_id = $1 AND project_id = $2 ORDER BY name`,
    [q.attempt, q.project],
  )
  const objects = await Promise.all(
    rows.map(async (o) => ({
      ...o,
      url: await store.signedUrl(bundle.prefix + o.name, linkSeconds, q.origin),
    })),
  )
  return {
    ...head,
    detailed: bundle.expired === null,
    reason: bundle.reason,
    created: bundle.created,
    ...(bundle.expired !== null ? { expired: bundle.expired } : {}),
    linksExpire: Date.now() + linkSeconds * 1000,
    totals: {
      objects: bundle.objects,
      bytes: Number(bundle.bytes),
      rawBytes: Number(bundle.rawBytes),
    },
    omitted: bundle.omitted,
    index: bundle.index,
    objects,
  }
}

export type EvidenceManifest = NonNullable<Awaited<ReturnType<typeof evidenceManifest>>>

/**
 * Retention: delete the objects of bundles older than `days` (PLAN.md: 14 days of detail). The
 * manifest row, its index and the attempt's summary stay, marked expired. Returns how many
 * bundles expired.
 */
export async function expireEvidence(db: Db, store: ObjectStore, days: number) {
  const due = await db.query<{ attempt: string; prefix: string }>(
    `SELECT attempt_id::text AS attempt, prefix FROM evidence_bundles
 WHERE expired_at IS NULL AND created_at < now() - $1 * interval '1 day' ORDER BY created_at`,
    [days],
  )
  for (const b of due) {
    const names = await db.query<{ name: string }>(
      'SELECT name FROM evidence_objects WHERE attempt_id = $1',
      [b.attempt],
    )
    await store.delete(names.map((o) => b.prefix + o.name))
    await db.transaction(async (tx) => {
      await tx.query('DELETE FROM evidence_objects WHERE attempt_id = $1', [b.attempt])
      await tx.query('UPDATE evidence_bundles SET expired_at = now() WHERE attempt_id = $1', [
        b.attempt,
      ])
    })
  }
  return due.length
}
