import type { FastifyInstance } from 'fastify'
import type { DatabaseSync } from 'node:sqlite'
import { randomUUID as id } from 'node:crypto'
import { z } from 'zod'
import { copyDefinition, validateCases } from '../src/cases.ts'
import { loadTest, organise, parseDefinition, type Test } from '../src/definition.ts'
import {
  changeSummary,
  definitionKey,
  sameDefinition,
  type Conflict,
  type Listed,
  type Version,
  type VersionInfo,
} from '../src/publishing.ts'
import type { Upload } from '../src/cloud.ts'

type Store = {
  put: <T extends { id: string }>(kind: string, item: T) => T
  get: <T>(kind: string, key: string) => T
  all: <T>(kind: string) => T[]
}

/** A refused write that would overwrite newer work. Sent as 409 with its details. */
export class ConflictError extends Error {
  constructor(
    message: string,
    readonly conflict: Conflict,
  ) {
    super(message)
  }
}

// Drafts and published versions. The stored test is the autosaved draft. Published versions live
// in their own insert-only table keyed by test and number, so a version can never be replaced or
// edited: publishing always adds the next number. Shaped for later sync: a version is a complete
// definition plus its number, summary and lineage (`base`), and stale bases are refused.
export function publishing(
  app: FastifyInstance,
  store: Store,
  db: DatabaseSync,
  /** Called after each publish, outside the transaction, e.g. to upload the version to the cloud. */
  onPublish?: (v: Version) => Promise<Upload | undefined>,
) {
  db.exec(`CREATE TABLE IF NOT EXISTS versions(test TEXT NOT NULL, number INTEGER NOT NULL,
 data TEXT NOT NULL, PRIMARY KEY(test, number))`)
  db.exec(`CREATE TRIGGER IF NOT EXISTS versions_immutable BEFORE UPDATE ON versions
 BEGIN SELECT RAISE(ABORT, 'Published versions cannot be changed'); END`)
  const row = db.prepare('SELECT data FROM versions WHERE test=? AND number=?')
  const rows = db.prepare('SELECT data FROM versions WHERE test=? ORDER BY number DESC')
  const insert = db.prepare('INSERT INTO versions VALUES(?,?,?)')
  const highest = db.prepare('SELECT MAX(number) AS n FROM versions WHERE test=?')
  const numbers = db.prepare('SELECT number FROM versions WHERE test=? ORDER BY number DESC')
  const { put, get } = store
  const stored = (key: string) => get<Test>('test', key)

  /** Latest published version number, if any. */
  const latest = (test: string) => Number(highest.get(test)?.n) || undefined
  /** A published version, upgraded to the current definition format on read. */
  function version(test: string, n: number): Version {
    const r = row.get(test, n)
    if (!r) throw Error('Version ' + n + ' does not exist')
    const v = JSON.parse(String(r.data)) as Version
    return { ...v, ...parseDefinition(v) }
  }
  function transaction<T>(fn: () => T) {
    db.exec('BEGIN')
    try {
      const out = fn()
      db.exec('COMMIT')
      return out
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
  }
  /** Every published version of a test, newest first. */
  const all = (test: string) => numbers.all(test).map((r) => version(test, Number(r.number)))
  /** Published version numbers held locally, newest first. */
  const held = (test: string) => numbers.all(test).map((r) => Number(r.number))
  function add(t: Test, summary: string) {
    const n = (latest(t.id) ?? 0) + 1
    const v: Version = {
      ...parseDefinition(t),
      test: t.id,
      number: n,
      summary,
      created: Date.now(),
      revision: t.version,
      ...(t.base ? { base: t.base } : {}),
    }
    // A plain INSERT: the primary key refuses to replace an existing version.
    insert.run(t.id, n, JSON.stringify(v))
    return v
  }
  const info = ({ steps, ...v }: Version): VersionInfo => ({ ...v, steps: steps.length })

  // Published definitions never change, so their comparison keys are cached.
  const heads = new Map<string, string>()
  /** The test plus whether its draft differs from its latest published version. */
  function describe(t: Test): Listed {
    if (!t.published) return { ...t, changed: true }
    try {
      const key = t.id + ':' + t.published
      if (!heads.has(key)) heads.set(key, definitionKey(version(t.id, t.published)))
      return { ...t, changed: definitionKey(t) !== heads.get(key) }
    } catch {
      return { ...t, changed: true }
    }
  }

  /**
   * What a run executes: the latest published version by default, or the draft when asked or when
   * the test has never been published. The snapshot's `version` is the draft revision it came from.
   */
  function target(t: Test, draft = false): { test: Test; published?: number; draft?: boolean } {
    const n = latest(t.id)
    if (draft || !n) return { test: loadTest(t), draft: true }
    const v = version(t.id, n)
    return {
      test: loadTest({
        ...t,
        cases: undefined,
        ...parseDefinition(v),
        version: v.revision,
        published: n,
        base: n,
      }),
      published: n,
    }
  }

  /**
   * Once per workspace: every existing valid test's current definition becomes published v1, and
   * earlier runs of that exact revision are recorded as runs of v1. Invalid tests stay drafts.
   */
  function migrate() {
    db.exec(`DELETE FROM versions WHERE test NOT IN (SELECT id FROM items WHERE kind='test')`)
    if (store.all<{ id: string }>('meta').some((m) => m.id === 'publishing')) return
    const runs = db.prepare(`UPDATE items SET data=json_set(data,'$.published',1) WHERE kind='run'
 AND json_extract(data,'$.test.id')=? AND json_extract(data,'$.test.version')=?
 AND json_extract(data,'$.published') IS NULL AND json_extract(data,'$.draft') IS NULL`)
    // In place, so library order is kept.
    const test = db.prepare("UPDATE items SET data=? WHERE kind='test' AND id=?")
    transaction(() => {
      for (const t of store.all<Test>('test')) {
        if (t.published || latest(t.id)) continue
        try {
          validateCases(parseDefinition(t))
        } catch {
          continue
        }
        add(t, 'Initial version')
        test.run(JSON.stringify({ ...t, published: 1, base: 1 }), t.id)
        runs.run(t.id, t.version)
      }
      put('meta', { id: 'publishing' })
    })
  }

  type P = { Params: { id: string } }
  app.get<P>('/api/tests/:id/versions', async (req) =>
    rows.all(stored(req.params.id).id).map((r) => info(JSON.parse(String(r.data)))),
  )
  app.get<{ Params: { id: string; n: string } }>('/api/tests/:id/versions/:n', async (req) =>
    version(stored(req.params.id).id, z.coerce.number().int().min(1).parse(req.params.n)),
  )
  /**
   * Publish the stored draft as the next version. The editor sends the draft revision it saved and
   * the version its draft is based on, so a draft changed elsewhere or a newer published version
   * is refused rather than overwritten. Resending with `base` set to the latest version publishes
   * on top of it after the tester has reviewed the differences.
   */
  app.post<P>('/api/tests/:id/publish', async (req) => {
    const body = z
      .object({
        summary: changeSummary,
        version: z.number().int(),
        base: z.number().int().nullish(),
      })
      .parse(req.body)
    const t = stored(req.params.id)
    const head = latest(t.id)
    const base = body.base ?? undefined
    if (body.version !== t.version)
      throw new ConflictError(
        'This test changed in another window. Save your draft as a copy or load the latest draft.',
        { kind: 'draft', latest: head, base },
      )
    if (head !== base)
      throw new ConflictError(
        'Version ' +
          head +
          ' was published after your draft ' +
          (base ? 'started from v' + base : 'was created') +
          '. Review the differences, save a copy, or publish on top of v' +
          head +
          '.',
        { kind: 'stale', latest: head, base },
      )
    if (head && sameDefinition(t, version(t.id, head)))
      throw Error('Nothing to publish. The draft matches v' + head + '.')
    validateCases(loadTest(t))
    const { v, next } = transaction(() => {
      const v = add(t, body.summary)
      const next = put<Test>('test', {
        ...t,
        published: v.number,
        base: v.number,
        updated: Date.now(),
      })
      return { v, next }
    })
    // Publishing succeeds locally whatever happens to the upload; `cloud` reports its outcome.
    const cloud = await onPublish?.(v)
    return { test: describe(next), version: info(v), ...(cloud ? { cloud } : {}) }
  })
  /** Save an editor draft as a separate, unpublished test, leaving the original untouched. */
  app.post<P>('/api/tests/:id/copy', async (req) => {
    const draft = parseDefinition(req.body)
    let original: Test | undefined
    try {
      original = stored(req.params.id)
    } catch {}
    return describe(
      put<Test>('test', {
        ...copyDefinition(draft),
        name: (draft.name + ' copy').slice(0, 150),
        ...organise(original ?? {}),
        id: id(),
        version: 1,
        updated: Date.now(),
      }),
    )
  })
  /** Discard the draft: reset it to the latest published version as a new revision. */
  app.post<P>('/api/tests/:id/revert', async (req) => {
    const { version: revision } = z.object({ version: z.number().int() }).parse(req.body)
    const t = stored(req.params.id)
    if (revision !== t.version)
      throw new ConflictError('This test changed in another window. Reopen it first.', {
        kind: 'draft',
        latest: latest(t.id),
      })
    const head = latest(t.id)
    if (!head) throw Error('This test has no published version')
    return describe(
      put<Test>('test', {
        ...t,
        cases: undefined,
        ...parseDefinition(version(t.id, head)),
        published: head,
        base: head,
        version: t.version + 1,
        updated: Date.now(),
      }),
    )
  })

  /**
   * Add a published version from the cloud. A version the workspace already holds must match it
   * exactly. A pulled newest version becomes the draft when the draft had no unpublished changes;
   * otherwise the draft is kept and publishing it later reports that it is based on an older
   * version. A missing test is created from the version.
   */
  function pull(v: Version) {
    const def = parseDefinition(v)
    validateCases(def)
    const pulled: Version = {
      ...def,
      test: v.test,
      number: v.number,
      summary: v.summary,
      created: v.created,
      revision: v.revision,
      ...(v.base ? { base: v.base } : {}),
    }
    return transaction(() => {
      let t: Test | undefined
      try {
        t = stored(v.test)
      } catch {}
      if (!t && db.prepare("SELECT 1 FROM items WHERE kind='test' AND id=?").get(v.test))
        throw Error('This test is in another project. Switch to that project to pull it.')
      let added = false
      if (row.get(v.test, v.number)) {
        const mine = version(v.test, v.number)
        if (mine.summary !== v.summary || !sameDefinition(mine, def))
          throw Error(
            'This workspace has a different v' + v.number + ' of this test. Keep one of them.',
          )
      } else {
        const clean = t && !describe(t).changed
        insert.run(v.test, v.number, JSON.stringify(pulled))
        added = true
        if (t && latest(t.id) === v.number)
          t = put<Test>(
            'test',
            clean
              ? {
                  ...t,
                  cases: undefined,
                  ...def,
                  published: v.number,
                  base: v.number,
                  version: t.version + 1,
                  updated: Date.now(),
                }
              : { ...t, published: v.number },
          )
      }
      if (!t) {
        const head = latest(v.test)!
        const top = head === v.number ? def : parseDefinition(version(v.test, head))
        t = put<Test>('test', {
          ...top,
          id: v.test,
          version: 1,
          updated: Date.now(),
          published: head,
          base: head,
        })
      }
      return { test: describe(t), added }
    })
  }

  return { describe, target, migrate, latest, version, all, held, pull }
}
