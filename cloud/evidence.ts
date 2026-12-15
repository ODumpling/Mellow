import type { AttemptState } from './attempts.ts'
import type { BundleIndex, EvidenceReason, EvidenceUpload, Omitted } from './bundle.ts'
import { pgCode, type Db } from './db.ts'
import { HttpError } from './errors.ts'
import type { Job } from './queue.ts'
import { contentMeta, evidencePrefix, type ObjectStore } from './storage.ts'

// Detailed evidence bundles: the worker builds one (cloud/bundle.ts) and the cloud stores its
// objects in the ObjectStore and its manifest in evidence_bundles / evidence_objects.
export * from './bundle.ts'

/**
 * Store an attempt's bundle, built by its worker (buildBundle): the objects in the ObjectStore,
 * then the manifest in the database. Objects are written before the manifest, so a manifest never
 * names a missing object; objects of a failed upload are deleted again. An attempt keeps one
 * bundle: a second upload (e.g. a remote worker retrying one whose reply was lost) is refused with
 * 409 before it writes anything, so it never overwrites or deletes the stored bundle's objects.
 * An overlapping upload that loses the race is refused too and leaves the winner's objects.
 */
export async function storeBundle(
  { db, store }: { db: Db; store: ObjectStore },
  job: Pick<Job, 'attemptId' | 'projectId' | 'runId'>,
  bundle: EvidenceUpload,
) {
  const prefix = evidencePrefix(job.projectId, job.runId, job.attemptId)
  const [stored] = await db.query('SELECT 1 FROM evidence_bundles WHERE attempt_id = $1', [
    job.attemptId,
  ])
  if (stored) throw new HttpError(409, 'This attempt already has evidence')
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
          bundle.reason,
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
    // An overlapping upload of the same attempt (a retry while the first was still being stored)
    // sends the same objects under the same names. Once its manifest is stored they are its objects:
    // refuse this upload without deleting them.
    const conflict =
      pgCode(e) === '23505' ||
      !!(
        await db
          .query('SELECT 1 FROM evidence_bundles WHERE attempt_id = $1', [job.attemptId])
          .catch(() => [])
      ).length
    if (conflict) throw new HttpError(409, 'This attempt already has evidence')
    await store.delete(written).catch(() => {})
    throw e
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
