import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Db } from './db.ts'

export const migrationsDir = join(import.meta.dirname, 'migrations')

/**
 * Numbered migrations: `NNNN_slug.sql`, where NNNN is the GitHub issue number times ten plus a
 * sequence digit, e.g. 0180_core.sql and 0181_… for issue #18, 0190_… for #19. Parallel branches
 * therefore never pick the same number, and files apply in issue order. Applied migrations are
 * recorded by file stem in schema_migrations and never edited afterwards: add a new file instead.
 */
export function migrationFiles(dir = migrationsDir) {
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
  const seen = new Map<string, string>()
  for (const f of files) {
    const m = /^(\d{4})_[a-z0-9_]+\.sql$/.exec(f)
    if (!m) throw Error('Migration ' + f + ' must be named NNNN_slug.sql')
    if (seen.has(m[1]))
      throw Error('Migrations ' + seen.get(m[1]) + ' and ' + f + ' share a number')
    seen.set(m[1], f)
  }
  return files.map((f) => ({ id: f.slice(0, -4), sql: readFileSync(join(dir, f), 'utf8') }))
}

/** Apply pending migrations in order, each in its own transaction. Returns the applied IDs. */
export async function migrate(db: Db, dir = migrationsDir) {
  // Under the migration lock: CREATE TABLE IF NOT EXISTS is not safe against a concurrent create
  // (an API and a standalone worker starting on a fresh database).
  await db.transaction(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(180)')
    await tx.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
  id text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
)`)
  })
  const applied: string[] = []
  for (const m of migrationFiles(dir))
    await db.transaction(async (tx) => {
      // Serialises concurrent API instances starting against the same database.
      await tx.query('SELECT pg_advisory_xact_lock(180)')
      if ((await tx.query('SELECT 1 FROM schema_migrations WHERE id = $1', [m.id])).length) return
      await tx.exec(m.sql)
      await tx.query('INSERT INTO schema_migrations (id) VALUES ($1)', [m.id])
      applied.push(m.id)
    })
  return applied
}
