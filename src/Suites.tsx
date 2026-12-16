import { useState, type FormEvent } from 'react'
import { Plus } from 'lucide-react'
import { active, type Suite, type Summary } from './model'

type Api = <T = any>(url: string, data?: unknown, method?: string) => Promise<T>
export type SuiteDialogState =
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

/**
 * Create, rename or delete a local suite. Suites are folders of references: deleting one keeps its
 * tests and its earlier reports.
 */
export function SuiteDialog({
  api,
  suites,
  dialog,
  change,
  busy,
  hold,
  refresh,
  close,
}: {
  api: Api
  suites: Suite[]
  dialog: SuiteDialogState
  change: (next: SuiteDialogState) => void
  /** Suites with a membership change in flight. */
  busy: ReadonlySet<string>
  hold: (id: string, on: boolean) => void
  refresh: () => Promise<void>
  /** Closed, with the ID of the suite it deleted. */
  close: (deleted?: string) => void
}) {
  const [problem, setProblem] = useState('')
  async function submit(e: FormEvent) {
    e.preventDefault()
    setProblem('')
    // A rename holds the suite like a membership edit until the renamed suite is loaded.
    const held = dialog.kind === 'rename' ? dialog.suite.id : undefined
    if (held) hold(held, true)
    try {
      if (dialog.kind === 'create') await api('suites', { name: dialog.name, tests: [] })
      else if (dialog.kind === 'rename') {
        const now = suites.find((x) => x.id === dialog.suite.id) ?? dialog.suite
        await api<Suite>('suites/' + now.id, { name: dialog.name, tests: now.tests })
      } else await api('suites/' + dialog.suite.id, undefined, 'DELETE')
      close(dialog.kind === 'delete' ? dialog.suite.id : undefined)
      await refresh()
    } catch (err) {
      setProblem((err as Error).message)
    } finally {
      if (held) hold(held, false)
    }
  }
  return (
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
          { create: 'New Suite', rename: 'Rename suite', delete: 'Delete suite' }[dialog.kind]
        }
      >
        {dialog.kind === 'delete' ? (
          <>
            <h2>Delete suite “{dialog.suite.name}”?</h2>
            <p>Its tests stay in the library and its earlier runs keep their reports.</p>
          </>
        ) : (
          <>
            <h2>{dialog.kind === 'create' ? 'New Suite' : 'Rename suite'}</h2>
            <p>Name</p>
            <input
              required
              autoFocus
              aria-label="Suite name"
              value={dialog.name}
              onChange={(e) => change({ ...dialog, name: e.target.value })}
            />
          </>
        )}
        {problem && <p className="stop">{problem}</p>}
        <div className="row">
          <button type="button" onClick={() => close()}>
            Cancel
          </button>
          {dialog.kind === 'delete' ? (
            <button className="danger">Delete suite</button>
          ) : (
            <button
              className="primary"
              disabled={dialog.kind === 'rename' && busy.has(dialog.suite.id)}
            >
              {dialog.kind === 'create' ? (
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
  )
}
