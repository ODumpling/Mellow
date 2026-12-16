import type { FastifyInstance } from 'fastify'
import { randomUUID as id } from 'node:crypto'
import { z } from 'zod'
import { copyDefinition } from '../src/cases.ts'
import { definition, parseDefinition, loadTest, organise, type Test } from '../src/definition.ts'
import { filters, noFilters } from '../src/filters.ts'
import type { Run } from '../src/model.ts'
import type { Control } from './engine.ts'
import { dropFromSuites } from './suites.ts'
import { DEFAULT_PROJECT } from './projects.ts'

type Store = {
  put: <T extends { id: string }>(kind: string, item: T) => T
  get: <T>(kind: string, key: string) => T
  all: <T>(kind: string) => T[]
  remove: (kind: string, key: string) => void
  jobs: Map<string, Control>
  project: () => string
}

/** The stored test, or an error that explains why it no longer runs. */
export function runnable(store: Store, key: string) {
  let t: Test
  try {
    t = store.get<Test>('test', key)
  } catch {
    throw Error('This test was deleted. Its reports remain viewable.')
  }
  if (t.archived) throw Error('Restore this test before running it')
  return t
}

// Library organisation and lifecycle: folders, tags, saved filters, duplicate, rename, archive,
// restore and confirmed permanent deletion. Archiving and deleting take a test out of its suites. Run history keeps its own test snapshots throughout.
export function library(app: FastifyInstance, store: Store) {
  const { put, get, all, jobs } = store
  type P = { Params: { id: string } }
  const stored = (key: string) => get<Test>('test', key)
  /** Cancel queued runs of a test that left execution. A running attempt finishes normally. */
  function unqueue(key: string, reason: string) {
    for (const run of all<Run>('run'))
      if (run.test.id === key && run.status === 'Queued' && jobs.has(run.id)) {
        jobs.get(run.id)!.cancel = true
        put('run', { ...run, status: 'Cancelled', error: reason })
      }
  }
  // Saved filters per project: their folders and tags are the project's.
  const pref = () =>
    store.project() === DEFAULT_PROJECT ? 'library' : 'library:' + store.project()
  app.get('/api/library', async () => {
    const key = pref()
    const saved = all<{ id: string }>('pref').find((p) => p.id === key)
    const parsed = filters.safeParse(saved ?? {})
    return parsed.success ? parsed.data : noFilters
  })
  app.post('/api/library', async (req) => put('pref', { ...filters.parse(req.body), id: pref() }))
  app.post<P>('/api/tests/:id/organise', async (req) =>
    put<Test>('test', {
      ...stored(req.params.id),
      folder: undefined,
      tags: undefined,
      ...organise(req.body),
      updated: Date.now(),
    }),
  )
  app.post<P>('/api/tests/:id/rename', async (req) => {
    const t = stored(req.params.id)
    const { name, version } = z
      .object({ name: definition.shape.name, version: z.number().optional() })
      .parse(req.body)
    if (version !== undefined && version !== t.version)
      throw Error('This test changed. Reopen it before renaming.')
    if (name === t.name) return t
    return put<Test>('test', { ...t, name, version: t.version + 1, updated: Date.now() })
  })
  app.post<P>('/api/tests/:id/duplicate', async (req) => {
    const t = loadTest(stored(req.params.id))
    return put<Test>('test', {
      ...copyDefinition(parseDefinition(t)),
      name: (t.name + ' copy').slice(0, 150),
      ...organise(t),
      id: id(),
      version: 1,
      updated: Date.now(),
    })
  })
  app.post<P>('/api/tests/:id/archive', async (req) => {
    const t = stored(req.params.id)
    unqueue(t.id, 'Test archived')
    dropFromSuites(store, t.id)
    return put<Test>('test', { ...t, archived: t.archived ?? Date.now() })
  })
  app.post<P>('/api/tests/:id/restore', async (req) =>
    put<Test>('test', { ...stored(req.params.id), archived: undefined }),
  )
  // Permanent deletion is separate from archiving and names the test to confirm it.
  app.post<P>('/api/tests/:id/delete', async (req) => {
    const t = stored(req.params.id)
    const { confirm } = z.object({ confirm: z.string() }).parse(req.body ?? {})
    if (confirm.trim() !== t.name.trim()) throw Error('Type the test name to delete it permanently')
    unqueue(t.id, 'Test deleted')
    dropFromSuites(store, t.id)
    store.remove('test', t.id)
    return { ok: true }
  })
}
