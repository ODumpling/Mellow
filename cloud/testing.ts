import { randomBytes } from 'node:crypto'
import { createProject } from './auth.ts'
import { openDb } from './db.ts'
import { startCloud, type CloudOptions } from './server.ts'

/**
 * Test helper: boot the cloud API on a free port against a fresh, migrated in-memory database
 * (PGlite), with one project and its API token.
 * Call `close()` when done. Use `project()` to create further projects, e.g. for isolation tests.
 * The background reaper is off unless `options.reapMs` is given, so tests reap when they choose.
 */
export async function bootCloud(options: Omit<CloudOptions, 'db'> = {}) {
  const db = await openDb()
  // A random integration key per test cloud, unless the test passes its own (or undefined).
  const integrationKey =
    'integrationKey' in options ? options.integrationKey : randomBytes(24).toString('hex')
  const cloud = await startCloud({ reapMs: 0, ...options, integrationKey, db })
  const project = (name = 'Test project') => createProject(db, name)
  const first = await project()
  /** Call the API with the default token, or another one. */
  async function call(
    path: string,
    init: { method?: string; body?: unknown; token?: string } = {},
  ) {
    const res = await fetch(cloud.url + path, {
      method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
      headers: {
        ...(init.token !== '' ? { authorization: 'Bearer ' + (init.token ?? first.token) } : {}),
        ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    })
    return { status: res.status, body: await res.json() }
  }
  return {
    ...cloud,
    token: first.token,
    projectId: first.project.id,
    project,
    call,
    async close() {
      await cloud.close()
      await db.close()
    },
  }
}
