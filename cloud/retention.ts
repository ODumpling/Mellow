import type { Purge, RetentionDays, RetentionSettings } from '../src/cloud.ts'
import type { Db, Queryable } from './db.ts'
import { HttpError, notFound } from './errors.ts'
import type { ObjectStore } from './storage.ts'

// Retention and purge (#28). Each project keeps detailed evidence (the objects of its attempts'
// bundles) for `evidenceDays` and summaries (runs, their attempts with step results and timings,
// and evidence manifests) for `summaryDays`, by default 14 and 90 days (PLAN.md). A project
// without its own setting follows the deployment default, where 0 keeps that kind of record.
// `applyRetention` runs hourly in the API (cloud/server.ts):
//
//   evidence older than evidenceDays   objects deleted, the manifest marked expired; the report
//                                      shows the step summary (src/CloudReport.tsx)
//   runs older than summaryDays        deleted with their attempts, manifests and any objects left;
//                                      runs with a queued or running attempt are kept
//   deleted tests without runs         deleted with their versions
//
// A purge (`purgeRuns`) removes selected runs the same way at once, whatever their age, and logs
// who purged which run IDs. Reports of deleted tests stay until one of these removes them.

export const defaultRetention: RetentionDays = { evidenceDays: 14, summaryDays: 90 }

/** A project's retention: its own days (null follows the default), the defaults and the result. */
export async function retentionSettings(
  db: Queryable,
  project: string,
  defaults: RetentionDays,
): Promise<RetentionSettings> {
  const [p] = await db.query<{ evidenceDays: number | null; summaryDays: number | null }>(
    `SELECT evidence_days AS "evidenceDays", summary_days AS "summaryDays" FROM projects
 WHERE id = $1`,
    [project],
  )
  if (!p) throw notFound('Project')
  return {
    evidenceDays: p.evidenceDays ?? defaults.evidenceDays,
    summaryDays: p.summaryDays ?? defaults.summaryDays,
    project: p,
    defaults,
  }
}

/** Set a project's retention. Detailed evidence may not outlive the summary it belongs to. */
export async function setRetention(
  db: Queryable,
  project: string,
  days: { evidenceDays: number | null; summaryDays: number | null },
  defaults: RetentionDays,
) {
  const evidence = days.evidenceDays ?? defaults.evidenceDays
  const summary = days.summaryDays ?? defaults.summaryDays
  if (summary > 0 && evidence > summary)
    throw new HttpError(400, 'Keep detailed evidence no longer than summaries')
  await db.query('UPDATE projects SET evidence_days = $2, summary_days = $3 WHERE id = $1', [
    project,
    days.evidenceDays,
    days.summaryDays,
  ])
  return retentionSettings(db, project, defaults)
}

/** Days of a kind of record for a project row `p`: its own, or the default. */
const daysOf = (column: string, param: string) => `coalesce(p.${column}, ${param})`

/**
 * Apply every project's retention as of `now`: expire detailed evidence, delete runs whose summary
 * is due, then deleted tests that no longer have runs. Returns how many of each.
 */
export async function applyRetention(
  db: Db,
  store: ObjectStore,
  defaults: RetentionDays,
  now = new Date(),
) {
  const expired = await expireEvidence(db, store, defaults.evidenceDays, now)
  const days = daysOf('summary_days', '$2::int')
  const due = await db.query<{ id: string }>(
    `SELECT r.id::text FROM runs r JOIN projects p ON p.id = r.project_id
 WHERE ${days} > 0 AND r.created_at < $1::timestamptz - ${days} * interval '1 day'
 AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.run_id = r.id AND a.state IN ('queued', 'running'))
 ORDER BY r.created_at`,
    [now.toISOString(), defaults.summaryDays],
  )
  // In batches, so a backlog never holds one long transaction.
  let runs = 0
  for (let i = 0; i < due.length; i += 100)
    runs += (
      await deleteRuns(
        db,
        store,
        due.slice(i, i + 100).map((r) => r.id),
      )
    ).runs
  const tests = await db.query(
    `DELETE FROM tests t WHERE t.deleted_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM run_items i
 WHERE i.project_id = t.project_id AND i.test_id = t.id) RETURNING t.id`,
  )
  return { expired, runs, tests: tests.length }
}

/**
 * Delete the objects of bundles older than their project's evidence days as of `now`. The
 * manifest, its index and the attempt's summary stay, marked expired. Returns how many bundles
 * expired.
 */
export async function expireEvidence(
  db: Db,
  store: ObjectStore,
  defaultDays: number,
  now = new Date(),
) {
  const days = daysOf('evidence_days', '$2::int')
  const due = await db.query<{ attempt: string; prefix: string }>(
    `SELECT b.attempt_id::text AS attempt, b.prefix FROM evidence_bundles b
 JOIN projects p ON p.id = b.project_id
 WHERE b.expired_at IS NULL AND ${days} > 0
 AND b.created_at < $1::timestamptz - ${days} * interval '1 day' ORDER BY b.created_at`,
    [now.toISOString(), defaultDays],
  )
  for (const b of due) {
    const names = await db.query<{ name: string }>(
      'SELECT name FROM evidence_objects WHERE attempt_id = $1',
      [b.attempt],
    )
    // Objects first: a failure leaves the manifest unexpired, so the next pass retries.
    await store.delete(names.map((o) => b.prefix + o.name))
    await db.transaction(async (tx) => {
      await tx.query('DELETE FROM evidence_objects WHERE attempt_id = $1', [b.attempt])
      await tx.query('UPDATE evidence_bundles SET expired_at = $2 WHERE attempt_id = $1', [
        b.attempt,
        now.toISOString(),
      ])
    })
  }
  return due.length
}

/**
 * Delete runs with everything they hold: items, attempts (summaries), evidence manifests and
 * objects. Objects go first, so a storage failure deletes nothing from the database and a retry
 * finds them again; never the other way round, which could orphan objects. The runs are marked
 * `purging` before their objects are listed: marking waits for evidence uploads storing their
 * manifests, and later uploads are refused (storeBundle), so every object is listed. Reruns of a
 * deleted run keep their own records and lose only the link to it.
 */
async function deleteRuns(db: Db, store: ObjectStore, ids: string[]) {
  if (!ids.length) return { runs: 0, attempts: 0, objects: 0 }
  await db.query('UPDATE runs SET purging = true WHERE id = ANY($1::uuid[])', [ids])
  const objects = await db.query<{ key: string }>(
    `SELECT b.prefix || o.name AS key FROM evidence_objects o
 JOIN evidence_bundles b ON b.attempt_id = o.attempt_id WHERE b.run_id = ANY($1::uuid[])`,
    [ids],
  )
  await store.delete(objects.map((o) => o.key))
  return db.transaction(async (tx) => {
    const [{ attempts }] = await tx.query<{ attempts: number }>(
      'SELECT count(*)::int AS attempts FROM attempts WHERE run_id = ANY($1::uuid[])',
      [ids],
    )
    const runs = await tx.query('DELETE FROM runs WHERE id = ANY($1::uuid[]) RETURNING id', [ids])
    return { runs: runs.length, attempts, objects: objects.length }
  })
}

/**
 * Purge selected runs of a project now (sensitive records), whatever retention says. All or
 * nothing: a run of another project or that does not exist is not found, and a run still queued
 * or running must be cancelled first. The purge is logged without the records' contents.
 */
export async function purgeRuns(
  db: Db,
  store: ObjectStore,
  project: string,
  user: string,
  runIds: string[],
) {
  const ids = [...new Set(runIds)]
  const found = await db.query<{ id: string; active: boolean }>(
    `SELECT r.id::text, EXISTS (SELECT 1 FROM attempts a WHERE a.run_id = r.id
 AND a.state IN ('queued', 'running')) AS active
 FROM runs r WHERE r.project_id = $1 AND r.id = ANY($2::uuid[])`,
    [project, ids],
  )
  if (found.length !== ids.length) throw notFound('Run')
  if (found.some((r) => r.active))
    throw new HttpError(409, 'Cancel or wait for running tests before purging their run')
  const purged = await deleteRuns(db, store, ids)
  await db.query(
    `INSERT INTO purges (project_id, user_id, run_ids, attempts, objects)
 VALUES ($1, $2, $3::uuid[], $4, $5)`,
    [project, user, ids, purged.attempts, purged.objects],
  )
  return purged
}

/** A project's purges, newest first. */
export function listPurges(db: Queryable, project: string, limit = 50) {
  return db.query<Purge>(
    `SELECT g.id::text, u.name AS "user", g.run_ids::text[] AS "runIds", g.attempts, g.objects,
 round(extract(epoch FROM g.created_at) * 1000)::float8 AS created
 FROM purges g LEFT JOIN users u ON u.id = g.user_id WHERE g.project_id = $1
 ORDER BY g.created_at DESC, g.id LIMIT $2`,
    [project, limit],
  )
}
