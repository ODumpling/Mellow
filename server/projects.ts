import type { FastifyInstance } from 'fastify'
import type { DatabaseSync } from 'node:sqlite'
import { randomUUID as id } from 'node:crypto'
import { z } from 'zod'
import { projectName, type Project } from '../src/model.ts'

/** The project that holds everything made before projects existed, and the demo. */
export const DEFAULT_PROJECT = 'default'
/** The default project's name in a new workspace, where it holds only the demo. */
export const DEMO_PROJECT_NAME = 'Demo project'
/** Item kinds that belong to one project. Preferences, markers and the projects are shared. */
export const scoped = (kind: string) => ['test', 'env', 'suite', 'run'].includes(kind)

type Store = {
  put: <T extends { id: string }>(kind: string, item: T) => T
  all: <T>(kind: string) => T[]
}

// Local projects keep the tests of one application apart from another's: each has its own tests,
// environments, suites, runs and datasets, and the app shows one project at a time. Switching
// changes what the workspace lists and where new items go; runs already queued finish in the
// project they started in.
export function projects(
  app: FastifyInstance,
  store: Store,
  db: DatabaseSync,
  current: () => string,
  use: (project: string) => void,
  /** Why switching is not possible now, e.g. an open recorder window. */
  busy: () => string | undefined,
  options: {
    /** A new workspace: the default project holds only the demo and is named for it. */
    fresh?: boolean
    /** Whether a run is queued or running, so its project cannot be deleted yet. */
    active?: (run: string) => boolean
    /** Clean up what a deleted project kept outside the database: secret values of its
     * environments and screenshots of its runs. */
    erased?: (envs: string[], runs: unknown[]) => Promise<void>
  } = {},
) {
  const list = () =>
    store
      .all<Project>('project')
      .sort((a, b) => a.created - b.created || a.name.localeCompare(b.name))
  function find(key: string) {
    const p = list().find((p) => p.id === key)
    if (!p) throw Error('This project no longer exists')
    return p
  }
  function unique(name: string, except?: string) {
    if (list().some((p) => p.id !== except && p.name.toLowerCase() === name.toLowerCase()))
      throw Error('A project named ' + name + ' already exists')
    return name
  }
  function choose(key: string) {
    find(key)
    if (key === current()) return
    const reason = busy()
    if (reason) throw Error(reason)
    use(key)
    store.put('pref', { id: 'project', current: key })
  }
  const state = () => ({ project: find(current()), projects: list() })

  // Only when there is no project at all: a deleted default project stays deleted.
  if (!list().length)
    store.put<Project>('project', {
      id: DEFAULT_PROJECT,
      name: options.fresh ? DEMO_PROJECT_NAME : 'Default project',
      created: 0,
    })
  const saved = store.all<{ id: string; current?: string }>('pref').find((p) => p.id === 'project')
  if (saved?.current && list().some((p) => p.id === saved.current)) use(saved.current)

  type P = { Params: { id: string } }
  app.get('/api/projects', async () => state())
  // Creates a project and switches to it.
  app.post('/api/projects', async (req) => {
    const name = unique(z.object({ name: projectName }).parse(req.body).name)
    const reason = busy()
    if (reason) throw Error(reason)
    const p = store.put<Project>('project', { id: id(), name, created: Date.now() })
    choose(p.id)
    return state()
  })
  app.post('/api/projects/current', async (req) => {
    choose(z.object({ id: z.string() }).parse(req.body).id)
    return state()
  })
  app.post<P>('/api/projects/:id/rename', async (req) => {
    const p = find(req.params.id)
    const name = unique(z.object({ name: projectName }).parse(req.body).name, p.id)
    store.put<Project>('project', { ...p, name })
    return state()
  })
  // Deletes a project with everything in it: tests and their versions, environments and their
  // secrets, suites, runs and their screenshots, data sets and saved filters. The app asks first.
  // The last project stays, so there is always one to open.
  app.post<P>('/api/projects/:id/delete', async (req) => {
    const p = find(req.params.id)
    const others = list().filter((o) => o.id !== p.id)
    if (!others.length) throw Error('Create another project before deleting this one')
    const rows = (kind: string) =>
      db
        .prepare('SELECT id,data FROM items WHERE project=? AND kind=?')
        .all(p.id, kind)
        .map((r) => ({ id: String(r.id), data: String(r.data) }))
    const runs = rows('run')
    if (runs.some((r) => options.active?.(r.id)))
      throw Error('Stop this project’s runs before deleting it')
    if (p.id === current()) choose(others[0].id)
    const envs = rows('env').map((e) => e.id)
    db.exec('BEGIN')
    try {
      db.prepare(
        "DELETE FROM versions WHERE test IN (SELECT id FROM items WHERE project=? AND kind='test')",
      ).run(p.id)
      db.prepare('DELETE FROM datasets WHERE project=?').run(p.id)
      db.prepare("DELETE FROM items WHERE project=? AND kind IN ('test','env','suite','run')").run(
        p.id,
      )
      db.prepare("DELETE FROM items WHERE kind='pref' AND id=?").run(
        p.id === DEFAULT_PROJECT ? 'library' : 'library:' + p.id,
      )
      db.prepare("DELETE FROM items WHERE kind='project' AND id=?").run(p.id)
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
    await options.erased?.(
      envs,
      runs.map((r) => JSON.parse(r.data)),
    )
    return state()
  })
  return { state, has: (key: string) => list().some((p) => p.id === key) }
}
