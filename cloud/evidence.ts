import type { CaseInfo } from '../src/caseTypes.ts'
import type { AttemptState } from './attempts.ts'
import type { BundleIndex, EvidenceReason, EvidenceUpload, Omitted } from './bundle.ts'
import { pgCode, type Db, type Queryable } from './db.ts'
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
 * A run being purged or already gone takes no evidence (410): the manifest is stored while the run
 * is locked and not marked for purging (cloud/retention.ts), and a refused upload deletes the
 * objects it wrote, so a purge never leaves objects it did not list.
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
  // Checked before writing anything, and again under the run's lock before the manifest.
  const runOpen = async (q: Queryable, lock = '') => {
    const [run] = await q.query<{ purging: boolean }>(
      `SELECT purging FROM runs WHERE id = $1 AND project_id = $2 ${lock}`,
      [job.runId, job.projectId],
    )
    if (!run || run.purging) throw new HttpError(410, 'This run was purged')
  }
  await runOpen(db)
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
      // FOR SHARE waits for a purge marking the run, which then lists this bundle's objects.
      await runOpen(tx, 'FOR SHARE')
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
  const [attempt] = await db.query<{
    caseInfo: CaseInfo | null
    state: AttemptState
    result: unknown
  }>(
    `SELECT a.state, a.result, coalesce(a.result->'caseInfo',i.case_info) AS "caseInfo" FROM attempts a JOIN run_items i ON i.id=a.item_id WHERE a.id = $1 AND a.run_id = $2 AND a.project_id = $3`,
    [q.attempt, q.run, q.project],
  )
  if (!attempt) return undefined
  const head = {
    ...(attempt.caseInfo && { caseInfo: attempt.caseInfo }),
    runId: q.run,
    attemptId: q.attempt,
    state: attempt.state,
    summary: attempt.result,
  }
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
