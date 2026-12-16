import { useState, type FormEvent } from 'react'
import { ArrowDown, ArrowUp, ListChecks, Pencil, Play, Plus, Trash2, X } from 'lucide-react'
import { active, type Suite, type Summary } from './model'
import type { Test } from './definition'
import { date } from './ui'
import './suites.css'

type Api = <T = any>(url: string, data?: unknown, method?: string) => Promise<T>
type Dialog =
  | { kind: 'create'; name: string }
  | { kind: 'rename'; suite: Suite; name: string }
  | { kind: 'delete'; suite: Suite }

/** Counts of a suite run's results, such as "1 passed · 1 failed · 2 pending". */
export function suiteCounts(runs: Summary[]) {
  const count = (pick: (r: Summary) => boolean, label: string) => {
    const n = runs.filter(pick).length
    return n ? [n + ' ' + label] : []
  }
  return [
    ...count((r) => r.status === 'Passed', 'passed'),
    ...count((r) => r.status === 'Failed', 'failed'),
    ...count(active, 'pending'),
    ...count((r) => r.status === 'Cancelled', 'cancelled'),
  ].join(' · ')
}

/** Local suites: named, ordered lists of published tests, run together on one environment. */
export function Suites({
  api,
  suites,
  tests,
  runs,
  env,
  guard,
  refresh,
  run,
  create,
  onCreate,
}: {
  api: Api
  suites: Suite[]
  tests: Test[]
  runs: Summary[]
  env?: { id: string; name: string }
  guard: (fn: () => Promise<void>) => Promise<void>
  refresh: () => Promise<void>
  /** Start a suite run on the selected environment. */
  run: (suite: Suite) => Promise<void>
  /** The heading's New suite button was pressed. */
  create: boolean
  onCreate: () => void
}) {
  const [dialog, show] = useState<Dialog>()
  const [problem, setProblem] = useState('')
  const open = dialog ?? (create ? { kind: 'create' as const, name: '' } : undefined)
  const byId = new Map(tests.map((t) => [t.id, t]))
  const save = (s: Suite, tests: string[], name = s.name) =>
    api<Suite>('suites/' + s.id, { name, tests })
  // One membership change per suite at a time, so each starts from the saved members.
  const [saving, setSaving] = useState<ReadonlySet<string>>(new Set())
  const mark = (id: string, on: boolean) =>
    setSaving((now) => {
      const next = new Set(now)
      if (on) next.add(id)
      else next.delete(id)
      return next
    })
  const change = (s: Suite, tests: string[]) =>
    guard(async () => {
      mark(s.id, true)
      try {
        await save(s, tests)
        await refresh()
      } finally {
        mark(s.id, false)
      }
    })
  function close() {
    show(undefined)
    setProblem('')
    if (create) onCreate()
  }
  async function submit(e: FormEvent) {
    e.preventDefault()
    if (!open) return
    setProblem('')
    // A rename holds the suite like a membership edit until the renamed suite is loaded.
    const held = open.kind === 'rename' ? open.suite.id : undefined
    if (held) mark(held, true)
    try {
      if (open.kind === 'create') await api('suites', { name: open.name, tests: [] })
      else if (open.kind === 'rename') {
        const now = suites.find((x) => x.id === open.suite.id) ?? open.suite
        await save(now, now.tests, open.name)
      } else await api('suites/' + open.suite.id, undefined, 'DELETE')
      close()
      await refresh()
    } catch (err) {
      setProblem((err as Error).message)
    } finally {
      if (held) mark(held, false)
    }
  }
  return (
    <>
      <div className="suites">
        {suites.map((s) => {
          // The latest run of this suite on the selected environment.
          const last = runs.find((r) => r.suite?.id === s.id && r.env.id === env?.id)
          const lastRuns = last ? runs.filter((r) => r.suite?.run === last.suite!.run) : []
          const addable = tests.filter((t) => t.published && !t.archived && !s.tests.includes(t.id))
          return (
            <section className="card suite" key={s.id} aria-label={'Suite ' + s.name}>
              <div className="row suite-head">
                <span className="tile">
                  <ListChecks />
                </span>
                <div className="grow">
                  <h2>{s.name}</h2>
                  <label>
                    {s.tests.length} test{s.tests.length === 1 ? '' : 's'}
                    {last
                      ? ' · Last run on ' +
                        env?.name +
                        ' ' +
                        date(last.created) +
                        ': ' +
                        suiteCounts(lastRuns)
                      : env
                        ? ' · Never run on ' + env.name
                        : ''}
                  </label>
                </div>
                <div className="row tools">
                  <button
                    title="Rename suite"
                    disabled={saving.has(s.id)}
                    onClick={() => show({ kind: 'rename', suite: s, name: s.name })}
                  >
                    <Pencil />
                  </button>
                  <button title="Delete suite" onClick={() => show({ kind: 'delete', suite: s })}>
                    <Trash2 />
                  </button>
                  <button
                    className="run"
                    disabled={!s.tests.length || !env}
                    title={env ? 'Run every test on ' + env.name : 'Select an environment'}
                    onClick={() => guard(() => run(s))}
                  >
                    <Play /> Run suite
                  </button>
                </div>
              </div>
              <ol className="suite-tests">
                {s.tests.map((key, i) => {
                  const t = byId.get(key)
                  return (
                    <li key={key} className="row">
                      <span className="suite-position">{i + 1}</span>
                      <div className="grow">
                        {t?.name ?? key}
                        <label>{t?.published ? 'Runs v' + t.published : ''}</label>
                      </div>
                      <div className="row tools">
                        <button
                          title="Move up"
                          aria-label={'Move ' + (t?.name ?? key) + ' up'}
                          disabled={i === 0 || saving.has(s.id)}
                          onClick={() => {
                            const next = [...s.tests]
                            ;[next[i - 1], next[i]] = [next[i], next[i - 1]]
                            change(s, next)
                          }}
                        >
                          <ArrowUp />
                        </button>
                        <button
                          title="Move down"
                          aria-label={'Move ' + (t?.name ?? key) + ' down'}
                          disabled={i === s.tests.length - 1 || saving.has(s.id)}
                          onClick={() => {
                            const next = [...s.tests]
                            ;[next[i], next[i + 1]] = [next[i + 1], next[i]]
                            change(s, next)
                          }}
                        >
                          <ArrowDown />
                        </button>
                        <button
                          title="Remove from suite"
                          aria-label={'Remove ' + (t?.name ?? key) + ' from ' + s.name}
                          disabled={saving.has(s.id)}
                          onClick={() =>
                            change(
                              s,
                              s.tests.filter((x) => x !== key),
                            )
                          }
                        >
                          <X />
                        </button>
                      </div>
                    </li>
                  )
                })}
                {!s.tests.length && (
                  <li className="empty">Add published tests to run them together.</li>
                )}
              </ol>
              <div className="row suite-add">
                <select
                  aria-label={'Add a test to ' + s.name}
                  value=""
                  disabled={!addable.length || saving.has(s.id)}
                  onChange={(e) => e.target.value && change(s, [...s.tests, e.target.value])}
                >
                  <option value="">
                    {addable.length
                      ? 'Add a published test…'
                      : 'Every published test is in this suite'}
                  </option>
                  {addable.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}
                    </option>
                  ))}
                </select>
              </div>
            </section>
          )
        })}
        {!suites.length && (
          <p className="empty">
            No suites yet. Create one to run published tests together, in order, on one environment.
          </p>
        )}
      </div>
      {open && (
        <div
          className="overlay"
          onKeyDown={(e) => {
            if (e.key === 'Escape') close()
          }}
        >
          <form
            onSubmit={submit}
            role="dialog"
            aria-modal="true"
            aria-label={
              { create: 'New suite', rename: 'Rename suite', delete: 'Delete suite' }[open.kind]
            }
          >
            {open.kind === 'delete' ? (
              <>
                <h2>Delete suite “{open.suite.name}”?</h2>
                <p>Its tests stay in the library and its earlier runs keep their reports.</p>
              </>
            ) : (
              <>
                <h2>{open.kind === 'create' ? 'New suite' : 'Rename suite'}</h2>
                <p>Name</p>
                <input
                  required
                  autoFocus
                  aria-label="Suite name"
                  value={open.name}
                  onChange={(e) => show({ ...open, name: e.target.value })}
                />
              </>
            )}
            {problem && <p className="stop">{problem}</p>}
            <div className="row">
              <button type="button" onClick={close}>
                Cancel
              </button>
              {open.kind === 'delete' ? (
                <button className="danger">Delete suite</button>
              ) : (
                <button
                  className="primary"
                  disabled={open.kind === 'rename' && saving.has(open.suite.id)}
                >
                  {open.kind === 'create' ? (
                    <>
                      <Plus /> Create suite
                    </>
                  ) : (
                    'Save'
                  )}
                </button>
              )}
            </div>
          </form>
        </div>
      )}
    </>
  )
}
