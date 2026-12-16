import type { FastifyInstance } from 'fastify'
import type { DatabaseSync } from 'node:sqlite'
import { randomUUID as id } from 'node:crypto'
import { z } from 'zod'
import { projectName, type Project } from '../src/model.ts'

/** The project that holds everything made before projects existed, and the demo. */
export const DEFAULT_PROJECT = 'default'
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

  if (!list().some((p) => p.id === DEFAULT_PROJECT))
    store.put<Project>('project', { id: DEFAULT_PROJECT, name: 'Default project', created: 0 })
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
  // Only a project without tests, environments, suites or runs can be deleted, so deleting never
  // loses tests or reports. Its data sets, which the app cannot delete one by one, go with it.
  app.post<P>('/api/projects/:id/delete', async (req) => {
    const p = find(req.params.id)
    if (p.id === DEFAULT_PROJECT) throw Error('The default project cannot be deleted')
    const held = db
      .prepare(
        "SELECT 1 FROM items WHERE project=? AND kind IN ('test','env','suite','run') LIMIT 1",
      )
      .get(p.id)
    if (held)
      throw Error(
        'Only an empty project can be deleted. Delete its tests, environments, suites and runs first.',
      )
    if (p.id === current()) choose(DEFAULT_PROJECT)
    db.exec('BEGIN')
    try {
      db.prepare('DELETE FROM datasets WHERE project=?').run(p.id)
      db.prepare("DELETE FROM items WHERE kind='project' AND id=?").run(p.id)
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
    return state()
  })
  return { state }
}
