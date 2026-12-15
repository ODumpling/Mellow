import { useEffect, useRef, useState, type FormEvent } from 'react'
import {
  Archive,
  ArchiveRestore,
  Copy,
  FolderInput,
  Layers,
  Pencil,
  Play,
  Search,
  Trash2,
  X,
} from 'lucide-react'
import type { Summary } from './model'
import { Status, date } from './ui'
import type { Test } from './definition'
import { testLabel } from './publishing'
import {
  facets,
  filterTests,
  latestRun,
  narrowed,
  noFilters,
  results,
  type Filters,
} from './filters'

type Api = <T = any>(url: string, data?: unknown, method?: string) => Promise<T>
type Dialog =
  | { kind: 'rename'; test: Test; name: string }
  | { kind: 'organise'; test: Test; folder: string; tags: string }
  | { kind: 'delete'; test: Test; confirm: string }

/** Test library: search, folder/tag/result filters saved in the workspace, and test lifecycle actions. */
export function Library({
  api,
  tests: all,
  runs,
  env,
  guard,
  refresh,
  open,
  run,
  report,
  runAll,
}: {
  api: Api
  tests: Test[]
  runs: Summary[]
  env?: string
  guard: (fn: () => Promise<void>) => Promise<void>
  refresh: () => Promise<void>
  open: (t: Test) => void
  run: (id: string) => Promise<void>
  report: (id: string) => Promise<void>
  runAll: (ids: string[]) => Promise<void>
}) {
  const [f, setFilters] = useState<Filters>()
  const [dialog, show] = useState<Dialog>()
  const [problem, setProblem] = useState('')
  const saving = useRef<number>(undefined)
  useEffect(() => {
    api<Filters>('library').then(setFilters, () => setFilters(noFilters))
  }, [])
  const filters = f ?? noFilters
  /** Apply immediately and save shortly after, so typing a search sends one request. */
  function change(update: Partial<Filters>) {
    const next = { ...filters, ...update }
    setFilters(next)
    clearTimeout(saving.current)
    saving.current = window.setTimeout(() => guard(() => api('library', next)), 300)
  }
  const { folders, tags } = facets(all)
  const shown = filterTests(all, runs, env, filters)
  const archived = all.filter((t) => t.archived).length
  const act = (path: string, body: unknown = {}) =>
    guard(async () => {
      await api('tests/' + path, body)
      await refresh()
    })
  async function submit(e: FormEvent) {
    e.preventDefault()
    if (!dialog) return
    const t = dialog.test
    setProblem('')
    try {
      if (dialog.kind === 'rename')
        await api('tests/' + t.id + '/rename', { name: dialog.name, version: t.version })
      else if (dialog.kind === 'organise')
        await api('tests/' + t.id + '/organise', {
          folder: dialog.folder,
          tags: dialog.tags.split(','),
        })
      else await api('tests/' + t.id + '/delete', { confirm: dialog.confirm })
      show(undefined)
      await refresh()
    } catch (err) {
      setProblem((err as Error).message)
    }
  }
  const select = (label: string, value: string, options: string[], any: string, key: string) => (
    <select
      aria-label={label}
      value={value}
      onChange={(e) => change({ [key]: e.target.value })}
      disabled={!f}
    >
      <option value="">{any}</option>
      {options.map((o) => (
        <option key={o}>{o}</option>
      ))}
      {value && !options.includes(value) && <option>{value}</option>}
    </select>
  )
  return (
    <>
      <div className="row toolbar filters">
        <div className="search">
          <Search />
          <input
            aria-label="Search tests"
            placeholder="Search tests…"
            value={filters.search}
            disabled={!f}
            onChange={(e) => change({ search: e.target.value })}
          />
        </div>
        {select('Filter by folder', filters.folder, folders, 'All folders', 'folder')}
        {select('Filter by tag', filters.tag, tags, 'All tags', 'tag')}
        {select('Filter by last result', filters.result, [...results], 'Any result', 'result')}
        {narrowed(filters) && (
          <button
            onClick={() => change({ search: '', folder: '', tag: '', result: '' })}
            title="Clear filters"
          >
            <X /> Clear
          </button>
        )}
        <div className="grow" />
        <button
          aria-pressed={filters.archived}
          className={filters.archived ? 'selected' : ''}
          disabled={!f}
          onClick={() => change({ archived: !filters.archived })}
        >
          <Archive /> Archived ({archived})
        </button>
        {!filters.archived && (
          <button
            disabled={!shown.length}
            onClick={() => guard(() => runAll(shown.map((t) => t.id)))}
          >
            <Play /> Run {narrowed(filters) ? 'filtered' : 'all'} ({shown.length})
          </button>
        )}
      </div>
      <div className="table library">
        <div className="tr th">
          <span>Test name</span>
          <span>Last result</span>
          <span>Updated</span>
          <span />
        </div>
        {shown.map((t) => {
          const last = latestRun(t, runs, env)
          return (
            <div className="tr" key={t.id}>
              <button className="name" onClick={() => open(t)}>
                <span className="tile">
                  <Layers />
                </span>
                <div>
                  {t.name}
                  <label>
                    {t.steps.length} steps · {testLabel(t)}
                    {t.cases && ' · '+(t.cases.included??t.cases.dataset.rows).length+' cases'}
                    {t.folder && <span className="chip folder">{t.folder}</span>}
                    {t.tags?.map((tag) => (
                      <span className="chip" key={tag}>
                        #{tag}
                      </span>
                    ))}
                  </label>
                </div>
              </button>
              <button
                className="flat"
                disabled={!last}
                onClick={() => guard(() => report(last!.id))}
              >
                <Status run={last} />
              </button>
              <span>{date(t.updated)}</span>
              <div className="row tools">
                <button
                  title="Folder and tags"
                  onClick={() =>
                    show({
                      kind: 'organise',
                      test: t,
                      folder: t.folder ?? '',
                      tags: (t.tags ?? []).join(', '),
                    })
                  }
                >
                  <FolderInput />
                </button>
                <button
                  title="Rename"
                  onClick={() => show({ kind: 'rename', test: t, name: t.name })}
                >
                  <Pencil />
                </button>
                <button title="Duplicate" onClick={() => act(t.id + '/duplicate')}>
                  <Copy />
                </button>
                {t.archived ? (
                  <>
                    <button title="Restore" onClick={() => act(t.id + '/restore')}>
                      <ArchiveRestore />
                    </button>
                    <button
                      title="Delete permanently"
                      onClick={() => show({ kind: 'delete', test: t, confirm: '' })}
                    >
                      <Trash2 />
                    </button>
                  </>
                ) : (
                  <>
                    <button title="Archive" onClick={() => act(t.id + '/archive')}>
                      <Archive />
                    </button>
                    <button
                      className="run"
                      title={t.published ? 'Run v' + t.published : 'Run the unpublished draft'}
                      onClick={() => guard(() => run(t.id))}
                    >
                      <Play />
                      Run
                    </button>
                  </>
                )}
              </div>
            </div>
          )
        })}
        {!shown.length && (
          <p className="empty">
            {filters.archived
              ? 'No archived tests found'
              : all.length
                ? 'No tests found'
                : 'No tests yet'}
          </p>
        )}
      </div>
      {dialog && (
        <div
          className="overlay"
          onKeyDown={(e) => {
            if (e.key === 'Escape') show(undefined)
          }}
        >
          <form
            onSubmit={submit}
            role="dialog"
            aria-modal="true"
            aria-label={
              { rename: 'Rename test', organise: 'Folder and tags', delete: 'Delete test' }[
                dialog.kind
              ]
            }
          >
            {dialog.kind === 'rename' ? (
              <>
                <h2>Rename test</h2>
                <p>Name</p>
                <input
                  required
                  autoFocus
                  aria-label="New name"
                  value={dialog.name}
                  onChange={(e) => show({ ...dialog, name: e.target.value })}
                />
              </>
            ) : dialog.kind === 'organise' ? (
              <>
                <h2>Folder and tags</h2>
                <p>Folder</p>
                <input
                  autoFocus
                  aria-label="Folder"
                  list="mellow-folders"
                  placeholder="No folder"
                  value={dialog.folder}
                  onChange={(e) => show({ ...dialog, folder: e.target.value })}
                />
                <datalist id="mellow-folders">
                  {folders.map((name) => (
                    <option key={name} value={name} />
                  ))}
                </datalist>
                <p>Tags</p>
                <input
                  aria-label="Tags"
                  placeholder="smoke, checkout"
                  value={dialog.tags}
                  onChange={(e) => show({ ...dialog, tags: e.target.value })}
                />
                <label>Separate tags with commas.</label>
              </>
            ) : (
              <>
                <h2>Delete “{dialog.test.name}” permanently?</h2>
                <p>
                  The test leaves the library and queued runs are cancelled. Existing reports stay
                  viewable. This cannot be undone.
                </p>
                <p>Type the test name to confirm</p>
                <input
                  autoFocus
                  aria-label="Confirm test name"
                  value={dialog.confirm}
                  onChange={(e) => show({ ...dialog, confirm: e.target.value })}
                />
              </>
            )}
            {problem && <p className="stop">{problem}</p>}
            <div className="row">
              <button
                type="button"
                onClick={() => {
                  show(undefined)
                  setProblem('')
                }}
              >
                Cancel
              </button>
              {dialog.kind === 'delete' ? (
                <button
                  className="danger"
                  disabled={dialog.confirm.trim() !== dialog.test.name.trim()}
                >
                  Delete permanently
                </button>
              ) : (
                <button className="primary">Save</button>
              )}
            </div>
          </form>
        </div>
      )}
    </>
  )
}
