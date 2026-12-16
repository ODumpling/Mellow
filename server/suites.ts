import type { FastifyInstance } from 'fastify'
import { randomUUID as id } from 'node:crypto'
import { z } from 'zod'
import type { Test } from '../src/definition.ts'
import { suiteInput, type Run, type Suite, type SuiteRun } from '../src/model.ts'

type Store = {
  put: <T extends { id: string }>(kind: string, item: T) => T
  get: <T>(kind: string, key: string) => T
  all: <T>(kind: string) => T[]
  remove: (kind: string, key: string) => void
}

/** Suites by name. */
export const suites = (store: Store) =>
  store.all<Suite>('suite').sort((a, b) => a.name.localeCompare(b.name))

/** Archiving or deleting a test takes it out of every suite, like deleting a cloud test. */
export function dropFromSuites(store: Store, test: string) {
  for (const s of store.all<Suite>('suite'))
    if (s.tests.includes(test))
      store.put<Suite>('suite', { ...s, tests: s.tests.filter((t) => t !== test) })
}

// Local suites: named, ordered lists of active tests in this workspace, like folders of references
// (a test may be in several). Running one queues every member (and each of its included cases) on
// one environment as a single grouped suite run: published members run their latest published
// version, unpublished drafts run their current draft.
// `start` queues the runs of one suite run (server/index.ts), all or none.
export function suiteRoutes(
  app: FastifyInstance,
  store: Store,
  start: (tests: string[], env: string, suite: Omit<SuiteRun, 'position'>) => Promise<Run>,
) {
  type P = { Params: { id: string } }
  /** Members must be distinct, active (not archived) tests of this workspace. Drafts may join. */
  function members(tests: string[]) {
    if (new Set(tests).size !== tests.length) throw Error('A suite lists each test once')
    for (const key of tests) {
      let t: Test
      try {
        t = store.get<Test>('test', key)
      } catch {
        throw Error('That test no longer exists')
      }
      if (t.archived) throw Error('Restore ' + t.name + ' before adding it to a suite')
    }
    return tests
  }
  const stored = (key: string) => {
    try {
      return store.get<Suite>('suite', key)
    } catch {
      throw Error('This suite was deleted')
    }
  }
  app.get('/api/suites', async () => suites(store))
  app.post('/api/suites', async (req) => {
    const body = suiteInput.parse(req.body)
    const now = Date.now()
    return store.put<Suite>('suite', {
      id: id(),
      name: body.name,
      tests: members(body.tests),
      created: now,
      updated: now,
    })
  })
  /** Rename a suite and replace its ordered members. */
  app.post<P>('/api/suites/:id', async (req) => {
    const old = stored(req.params.id)
    const body = suiteInput.parse(req.body)
    return store.put<Suite>('suite', {
      ...old,
      name: body.name,
      tests: members(body.tests),
      updated: Date.now(),
    })
  })
  /** Delete a suite. Its earlier runs keep their reports. */
  app.delete<P>('/api/suites/:id', async (req) => {
    stored(req.params.id)
    store.remove('suite', req.params.id)
    return { ok: true }
  })
  /** Run every member on the environment, in suite order, as one suite run. */
  app.post<P>('/api/suites/:id/run', async (req) => {
    const s = stored(req.params.id)
    const { env } = z.object({ env: z.string().min(1, 'Select an environment') }).parse(req.body)
    if (!s.tests.length) throw Error('The suite “' + s.name + '” has no tests')
    return start(s.tests, env, { id: s.id, name: s.name, run: id(), size: s.tests.length })
  })
}
