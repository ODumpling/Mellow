// One small query interface over real PostgreSQL (node-postgres, when DATABASE_URL is set) and
// embedded PGlite (Postgres compiled to WASM) for local development and tests. Write genuine
// Postgres SQL with $1-style parameters; both backends run it unchanged.

import type pg from 'pg'
import type { PGlite } from '@electric-sql/pglite'

export type Row = Record<string, unknown>

export interface Queryable {
  /** Run one parameterised statement and return its rows. */
  query<T = Row>(sql: string, params?: unknown[]): Promise<T[]>
  /** Run one or more statements without parameters, e.g. a migration file. */
  exec(sql: string): Promise<void>
}

export interface Db extends Queryable {
  readonly kind: 'postgres' | 'pglite'
  /** Run `fn` in a transaction: committed when it resolves, rolled back when it throws. */
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>
  close(): Promise<void>
}

/** Postgres error code of a failed query, e.g. 23505 for a unique violation. */
export const pgCode = (e: unknown) => (e as { code?: string })?.code

/**
 * Open the database: PostgreSQL at `url` when given, otherwise PGlite in `dataDir` (a directory,
 * created on first use) or in memory when neither is given.
 */
export async function openDb(options: { url?: string; dataDir?: string } = {}): Promise<Db> {
  if (options.url) {
    const { default: postgres } = await import('pg')
    const pool = new postgres.Pool({ connectionString: options.url })
    const wrap = (c: { query: pg.Pool['query'] }): Queryable => ({
      query: async <T>(sql: string, params?: unknown[]) => (await c.query(sql, params)).rows as T[],
      exec: async (sql) => void (await c.query(sql)),
    })
    return {
      kind: 'postgres',
      ...wrap(pool),
      async transaction(fn) {
        const client = await pool.connect()
        try {
          await client.query('BEGIN')
          const out = await fn(wrap(client))
          await client.query('COMMIT')
          return out
        } catch (e) {
          await client.query('ROLLBACK').catch(() => {})
          throw e
        } finally {
          client.release()
        }
      },
      close: () => pool.end(),
    }
  }
  const { PGlite: Lite } = await import('@electric-sql/pglite')
  const db = new Lite(options.dataDir)
  type Tx = Pick<PGlite, 'query' | 'exec'>
  const wrap = (c: Tx): Queryable => ({
    query: async <T>(sql: string, params?: unknown[]) => (await c.query<T>(sql, params)).rows,
    exec: async (sql) => void (await c.exec(sql)),
  })
  return {
    kind: 'pglite',
    ...wrap(db),
    transaction: (fn) => db.transaction((tx) => fn(wrap(tx))),
    close: () => db.close(),
  }
}
