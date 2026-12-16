import { Fragment, useEffect, useRef, useState, type DragEvent, type FormEvent } from 'react'
import {
  Archive,
  ArchiveRestore,
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  Copy,
  FileCode2,
  Folder,
  FolderInput,
  FolderOpen,
  GripVertical,
  Pencil,
  Play,
  Plus,
  Search,
  Trash2,
  Unlink,
  X,
} from 'lucide-react'
import type { Suite, Summary } from './model'
import { Status, date } from './ui'
import { SCHEMA_VERSION, createStep, type Test } from './definition'
import type { Listed } from './publishing'
import {
  facets,
  filterTests,
  latestRun,
  narrowed,
  noFilters,
  results,
  type Filters,
} from './filters'
import { SuiteDialog, suiteCounts, type SuiteDialogState } from './Suites'
import './suites.css'

type Api = <T = any>(url: string, data?: unknown, method?: string) => Promise<T>
type Dialog =
  | { kind: 'rename'; test: Test; name: string }
  | { kind: 'organise'; test: Test; folder: string; tags: string }
  | { kind: 'delete'; test: Test; confirm: string }
/** Where a test row sits: at the root, or at `index` of an open suite. */
type Place = { suite: Suite; index: number } | undefined
/** What is being dragged: a test, and the suite it was dragged out of. */
type Dragged = { test: string; from?: string }

const DRAG_TYPE = 'application/x-mellow-test'
const COLLAPSED_KEY = 'mellow.library.collapsed'
const FOCUS_KEY = 'mellow.library.suite'
const pad = (n: number) => String(n).padStart(2, '0')
const plural = (n: number, word: string) => n + ' ' + word + (n === 1 ? '' : 's')

function storedCollapsed(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? '[]'))
  } catch {
    return new Set()
  }
}

/** Move `id` to where `target` is in `list` (or to the end), or add it there if absent. */
export function placeAt(list: string[], id: string, target?: string) {
  const rest = list.filter((x) => x !== id)
  const at = target === undefined ? -1 : rest.indexOf(target)
  // Dropping onto a later member puts the dragged test after it, like dragging a file down.
  const from = list.indexOf(id)
  const to = target === undefined ? -1 : list.indexOf(target)
  const index = at < 0 ? rest.length : from >= 0 && from < to ? at + 1 : at
  return [...rest.slice(0, index), id, ...rest.slice(index)]
}

/**
 * Test library as a Finder-style tree: suites are folders that expand inline or open on their own
 * with a breadcrumb, tests are files. A test may be in several suites. Search, folder, tag and
 * result filters are saved in the workspace.
 */
export function Library({
  api,
  tests: all,
  suites,
  runs,
  env,
  guard,
  refresh,
  open,
  run,
  report,
  runAll,
  runSuite,
  creatingSuite,
  onCreateSuite,
}: {
  api: Api
  tests: Listed[]
  suites: Suite[]
  runs: Summary[]
  env?: { id: string; name: string }
  guard: (fn: () => Promise<void>) => Promise<void>
  refresh: () => Promise<void>
  open: (t: Test) => void
  run: (id: string) => Promise<void>
  report: (id: string) => Promise<void>
  runAll: (ids: string[]) => Promise<void>
  /** Start a suite run on the selected environment. */
  runSuite: (suite: Suite) => Promise<void>
  /** The heading's New Suite menu item was pressed. */
  creatingSuite: boolean
  onCreateSuite: () => void
}) {
  const [f, setFilters] = useState<Filters>()
  const [dialog, show] = useState<Dialog>()
  const [suiteDialog, showSuite] = useState<SuiteDialogState>()
  const [problem, setProblem] = useState('')
  const [collapsed, setCollapsed] = useState(storedCollapsed)
  // The open suite survives a trip to the editor and back.
  const [focusId, focusOn] = useState<string | undefined>(() => {
    try {
      return sessionStorage.getItem(FOCUS_KEY) ?? undefined
    } catch {
      return undefined
    }
  })
  function setFocus(id?: string) {
    focusOn(id)
    setAdding(undefined)
    try {
      if (id) sessionStorage.setItem(FOCUS_KEY, id)
      else sessionStorage.removeItem(FOCUS_KEY)
    } catch {}
  }
  const [adding, setAdding] = useState<{ suite: string; query: string }>()
  const [dragged, setDragged] = useState<Dragged>()
  const [over, setOver] = useState<string>()
  const [announce, setAnnounce] = useState('')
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
  function toggle(id: string, open?: boolean) {
    setCollapsed((now) => {
      const next = new Set(now)
      if (open ?? next.has(id)) next.delete(id)
      else next.add(id)
      try {
        localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...next]))
      } catch {}
      return next
    })
  }

  // One membership change per suite at a time, so each starts from the saved members.
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set())
  const hold = (id: string, on: boolean) =>
    setBusy((now) => {
      const next = new Set(now)
      if (on) next.add(id)
      else next.delete(id)
      return next
    })
  const members = (s: Suite, tests: string[], announcement?: string) =>
    guard(async () => {
      hold(s.id, true)
      try {
        await api<Suite>('suites/' + s.id, { name: s.name, tests })
        await refresh()
        if (announcement) setAnnounce(announcement)
      } finally {
        hold(s.id, false)
      }
    })

  const { folders, tags } = facets(all)
  const shown = filterTests(all, runs, env?.id, filters)
  const byId = new Map(all.map((t) => [t.id, t]))
  const archived = all.filter((t) => t.archived).length
  const filtered = narrowed(filters)
  const search = filters.search.trim().toLowerCase()
  /** Suites each test is in. */
  const inSuites = new Map<string, Suite[]>()
  for (const s of suites)
    for (const key of s.tests) inSuites.set(key, [...(inSuites.get(key) ?? []), s])
  const focus = filters.archived ? undefined : suites.find((s) => s.id === focusId)

  /** The members a suite shows: all of them, or those matching the filters. */
  function visible(s: Suite) {
    const list = s.tests.map((key) => byId.get(key)).filter((t): t is Listed => !!t)
    if (!filtered) return list
    const named = !!search && s.name.toLowerCase().includes(search)
    // A suite found by name lists its members that pass the other filters.
    const rest = named ? filterTests(all, runs, env?.id, { ...filters, search: '' }) : shown
    const ok = new Set(rest.map((t) => t.id))
    return list.filter((t) => ok.has(t.id))
  }
  const listedSuites = filters.archived
    ? []
    : suites.filter(
        (s) =>
          !filtered ||
          visible(s).length > 0 ||
          (!!search &&
            s.name.toLowerCase().includes(search) &&
            !filters.folder &&
            !filters.tag &&
            !filters.result),
      )
  const standalone = filters.archived ? shown : shown.filter((t) => !inSuites.has(t.id))
  const isOpen = (s: Suite) => (filtered && visible(s).length > 0) || !collapsed.has(s.id)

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
  /** Save a starter draft named `name` in the suite, then open it in the editor. */
  const createIn = (s: Suite, name: string) =>
    guard(async () => {
      hold(s.id, true)
      try {
        const t = await api<Test>('tests', {
          schema: SCHEMA_VERSION,
          name,
          steps: [createStep({ action: 'Open', target: '.', value: '' })],
        })
        await api<Suite>('suites/' + s.id, { name: s.name, tests: [...s.tests, t.id] })
        setAdding(undefined)
        await refresh()
        open(t)
      } finally {
        hold(s.id, false)
      }
    })

  // Drag a test onto a suite to add it, or onto a member of a suite to place it there.
  function dragStart(e: DragEvent, t: Test, place: Place) {
    const data: Dragged = { test: t.id, from: place?.suite.id }
    e.dataTransfer.setData(DRAG_TYPE, JSON.stringify(data))
    e.dataTransfer.setData('text/plain', t.name)
    e.dataTransfer.effectAllowed = place ? 'copyMove' : 'copy'
    setDragged(data)
  }
  function dragEnd() {
    setDragged(undefined)
    setOver(undefined)
  }
  const droppable = (s: Suite) =>
    !!dragged && !busy.has(s.id) && (dragged.from === s.id || !s.tests.includes(dragged.test))
  function dragOver(e: DragEvent, s: Suite, key: string) {
    if (!droppable(s)) return
    e.preventDefault()
    e.dataTransfer.dropEffect = dragged?.from === s.id ? 'move' : 'copy'
    if (over !== key) setOver(key)
  }
  function dragLeave(e: DragEvent, key: string) {
    if (over === key && !e.currentTarget.contains(e.relatedTarget as Node | null))
      setOver(undefined)
  }
  function drop(e: DragEvent, s: Suite, target?: string) {
    e.preventDefault()
    const d = dragged
    dragEnd()
    if (!d || !droppable(s) || d.test === target) return
    const name = byId.get(d.test)?.name ?? 'Test'
    const next = placeAt(s.tests, d.test, target)
    if (next.join() === s.tests.join()) return
    members(
      s,
      next,
      d.from === s.id
        ? name + ' moved to position ' + (next.indexOf(d.test) + 1) + ' in ' + s.name
        : name + ' added to ' + s.name,
    )
  }
  function move(s: Suite, key: string, by: -1 | 1) {
    const i = s.tests.indexOf(key)
    const j = i + by
    if (i < 0 || j < 0 || j >= s.tests.length || busy.has(s.id)) return
    const next = [...s.tests]
    ;[next[i], next[j]] = [next[j], next[i]]
    members(
      s,
      next,
      (byId.get(key)?.name ?? 'Test') + ' moved to position ' + (j + 1) + ' in ' + s.name,
    )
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

  /** Pass/fail health of a suite's members on the selected environment. */
  function health(s: Suite) {
    const list = s.tests.map((key) => byId.get(key)).filter((t): t is Listed => !!t)
    let passed = 0,
      failed = 0,
      pending = 0
    for (const t of list) {
      const status = latestRun(t, runs, env?.id)?.status
      if (status === 'Passed') passed++
      else if (status === 'Failed') failed++
      else if (status && ['Queued', 'Running', 'Paused'].includes(status)) pending++
    }
    const total = list.length
    const label = !total
      ? 'Empty'
      : failed
        ? failed + ' failing'
        : passed === total
          ? 'All passing'
          : passed + '/' + total + ' passed'
    return (
      <span
        className={'health' + (failed ? ' failing' : passed === total && total ? ' passing' : '')}
        title={
          env
            ? [
                passed + ' passed',
                failed + ' failed',
                pending + ' running',
                total - passed - failed - pending + ' not run',
              ].join(' · ') +
              ' on ' +
              env.name
            : 'Select an environment'
        }
      >
        <span className="health-bar" aria-hidden="true">
          {total > 0 && (
            <>
              <i className="pass" style={{ flexGrow: passed }} />
              <i className="fail" style={{ flexGrow: failed }} />
              <i className="pending" style={{ flexGrow: pending }} />
              <i className="none" style={{ flexGrow: total - passed - failed - pending }} />
            </>
          )}
        </span>
        {label}
      </span>
    )
  }

  function suiteMeta(s: Suite) {
    const last = runs.find((r) => r.suite?.id === s.id && r.env.id === env?.id)
    const lastRuns = last ? runs.filter((r) => r.suite?.run === last.suite!.run) : []
    return (
      plural(s.tests.length, 'test') +
      (last
        ? ' · Last run on ' + env?.name + ' ' + date(last.created) + ': ' + suiteCounts(lastRuns)
        : env
          ? ' · Never run on ' + env.name
          : '')
    )
  }

  function suiteTools(s: Suite) {
    return (
      <div className="row tools">
        <button
          title="Add test to suite"
          aria-label={'Add test to ' + s.name}
          disabled={busy.has(s.id)}
          onClick={() => {
            toggle(s.id, true)
            setAdding({ suite: s.id, query: '' })
          }}
        >
          <Plus />
        </button>
        <button
          title="Rename suite"
          disabled={busy.has(s.id)}
          onClick={() => showSuite({ kind: 'rename', suite: s, name: s.name })}
        >
          <Pencil />
        </button>
        <button title="Delete suite" onClick={() => showSuite({ kind: 'delete', suite: s })}>
          <Trash2 />
        </button>
        <button
          className="run"
          disabled={!s.tests.length || !env}
          title={env ? 'Run every test in ' + s.name + ' on ' + env.name : 'Select an environment'}
          aria-label={'Run suite ' + s.name}
          onClick={() => guard(() => runSuite(s))}
        >
          <Play /> Run
        </button>
      </div>
    )
  }

  function folderRow(s: Suite) {
    const opened = isOpen(s)
    const Icon = opened ? FolderOpen : Folder
    return (
      <div
        className={'tr folder-row' + (over === s.id ? ' drop-target' : '')}
        key={'suite-' + s.id}
        aria-label={'Suite ' + s.name}
        onDragOver={(e) => dragOver(e, s, s.id)}
        onDragLeave={(e) => dragLeave(e, s.id)}
        onDrop={(e) => drop(e, s)}
      >
        <div className="tree-name">
          <button
            className="disclosure"
            aria-expanded={opened}
            aria-label={(opened ? 'Collapse ' : 'Expand ') + s.name}
            title={opened ? 'Collapse' : 'Expand'}
            onClick={() => toggle(s.id)}
          >
            {opened ? <ChevronDown /> : <ChevronRight />}
          </button>
          <span className="tile folder-tile">
            <Icon />
          </span>
          <div>
            <button className="suite-name" title={'Open ' + s.name} onClick={() => setFocus(s.id)}>
              {s.name}
            </button>
            <label>{suiteMeta(s)}</label>
          </div>
        </div>
        {health(s)}
        <span>{date(s.updated)}</span>
        {suiteTools(s)}
      </div>
    )
  }

  function testRow(t: Listed, place: Place, depth: number) {
    const last = latestRun(t, runs, env?.id)
    const shared = inSuites.get(t.id) ?? []
    const others = place ? shared.filter((s) => s.id !== place.suite.id) : []
    const key = (place ? place.suite.id + ':' : '') + t.id
    return (
      <div
        className={
          'tr test-row' +
          (depth ? ' nested' : '') +
          (over === key ? ' drop-target' : '') +
          (dragged?.test === t.id && dragged.from === place?.suite.id ? ' dragging' : '')
        }
        key={key}
        draggable={!t.archived}
        onDragStart={(e) => dragStart(e, t, place)}
        onDragEnd={dragEnd}
        onDragOver={place ? (e) => dragOver(e, place.suite, key) : undefined}
        onDragLeave={(e) => dragLeave(e, key)}
        onDrop={place ? (e) => drop(e, place.suite, t.id) : undefined}
      >
        <div className="tree-name">
          {depth > 0 && <span className="guide" aria-hidden="true" />}
          {place && (
            <button
              className="grip"
              title="Drag or press the arrow keys to reorder"
              aria-label={'Reorder ' + t.name + ' in ' + place.suite.name}
              disabled={busy.has(place.suite.id) || filtered}
              onKeyDown={(e) => {
                if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                  e.preventDefault()
                  move(place.suite, t.id, e.key === 'ArrowUp' ? -1 : 1)
                }
              }}
            >
              <GripVertical />
            </button>
          )}
          {place && <span className="order">{pad(place.index + 1)}</span>}
          <button className="name" onClick={() => open(t)}>
            <span className="tile file-tile">
              <FileCode2 />
            </span>
            <div>
              {t.name}
              <label>
                {t.published ? (
                  <span className="pill version">v{t.published}</span>
                ) : (
                  <span className="pill draft">Draft</span>
                )}
                {t.published && t.changed && <span className="pill edits">Unpublished edits</span>}
                {others.length > 0 && (
                  <span
                    className="pill shared"
                    title={'Also in ' + others.map((s) => s.name).join(', ')}
                  >
                    <ArrowUpRight /> {shared.length} suites
                  </span>
                )}
                <span className="meta">
                  {plural(t.steps.length, 'step')}
                  {t.cases &&
                    ' · ' + plural((t.cases.included ?? t.cases.dataset.rows).length, 'case')}
                </span>
                {t.folder && <span className="chip folder">{t.folder}</span>}
                {t.tags?.map((tag) => (
                  <span className="chip" key={tag}>
                    #{tag}
                  </span>
                ))}
              </label>
            </div>
          </button>
        </div>
        <button className="flat" disabled={!last} onClick={() => guard(() => report(last!.id))}>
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
          <button title="Rename" onClick={() => show({ kind: 'rename', test: t, name: t.name })}>
            <Pencil />
          </button>
          <button title="Duplicate" onClick={() => act(t.id + '/duplicate')}>
            <Copy />
          </button>
          {place && (
            <button
              title="Remove from suite"
              aria-label={'Remove ' + t.name + ' from ' + place.suite.name}
              disabled={busy.has(place.suite.id)}
              onClick={() =>
                members(
                  place.suite,
                  place.suite.tests.filter((x) => x !== t.id),
                  t.name + ' removed from ' + place.suite.name,
                )
              }
            >
              <Unlink />
            </button>
          )}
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
  }

  /** The inline row that adds an existing test to a suite, or creates a new one in it. */
  function addRow(s: Suite, depth: number) {
    const active = adding?.suite === s.id
    if (!active)
      return (
        <div className={'tree-add' + (depth ? ' nested' : '')} key={'add-' + s.id}>
          {depth > 0 && <span className="guide" aria-hidden="true" />}
          <button
            className="add-link"
            disabled={busy.has(s.id)}
            onClick={() => setAdding({ suite: s.id, query: '' })}
          >
            <Plus /> Add test to {s.name}…
          </button>
        </div>
      )
    const query = adding.query.trim()
    const q = query.toLowerCase()
    const candidates = all
      .filter((t) => !t.archived && !s.tests.includes(t.id))
      .filter((t) => !q || t.name.toLowerCase().includes(q))
    const exact = all.some((t) => !t.archived && t.name.trim().toLowerCase() === q)
    return (
      <div className={'tree-add open' + (depth ? ' nested' : '')} key={'add-' + s.id}>
        {depth > 0 && <span className="guide" aria-hidden="true" />}
        <div className="add-panel">
          <form
            className="row"
            onSubmit={(e) => {
              e.preventDefault()
              if (candidates.length === 1)
                members(s, [...s.tests, candidates[0].id], candidates[0].name + ' added to ' + s.name)
              else if (query && !exact) createIn(s, query)
            }}
          >
            <div className="search grow">
              <Search />
              <input
                autoFocus
                aria-label={'Find or name a test for ' + s.name}
                placeholder="Find a test, or name a new one…"
                value={adding.query}
                onChange={(e) => setAdding({ suite: s.id, query: e.target.value })}
                onKeyDown={(e) => e.key === 'Escape' && setAdding(undefined)}
              />
            </div>
            <button
              type="button"
              className="primary"
              disabled={!query || busy.has(s.id)}
              title={'Create a new draft test in ' + s.name}
              onClick={() => createIn(s, query)}
            >
              <Plus /> New Test{query ? ' “' + query + '”' : ''}
            </button>
            <button type="button" title="Close" aria-label="Close" onClick={() => setAdding(undefined)}>
              <X />
            </button>
          </form>
          <ul className="add-options" aria-label={'Tests to add to ' + s.name}>
            {candidates.slice(0, 8).map((t) => (
              <li key={t.id}>
                <button
                  disabled={busy.has(s.id)}
                  onClick={() => members(s, [...s.tests, t.id], t.name + ' added to ' + s.name)}
                >
                  <FileCode2 />
                  <span className="grow">{t.name}</span>
                  <span className={'pill ' + (t.published ? 'version' : 'draft')}>
                    {t.published ? 'v' + t.published : 'Draft'}
                  </span>
                </button>
              </li>
            ))}
            {!candidates.length && (
              <li className="none">
                {q ? 'No other tests match' : 'Every active test is in this suite'}
              </li>
            )}
            {candidates.length > 8 && (
              <li className="none">{candidates.length - 8} more · keep typing to narrow</li>
            )}
          </ul>
        </div>
      </div>
    )
  }

  function suiteRows(s: Suite, depth: number) {
    const list = visible(s)
    return (
      <>
        {list.map((t) => testRow(t, { suite: s, index: s.tests.indexOf(t.id) }, depth))}
        {!s.tests.length && (
          <div
            className={'tree-empty' + (depth ? ' nested' : '') + (over === 'empty-' + s.id ? ' drop-target' : '')}
            onDragOver={(e) => dragOver(e, s, 'empty-' + s.id)}
            onDragLeave={(e) => dragLeave(e, 'empty-' + s.id)}
            onDrop={(e) => drop(e, s)}
          >
            {depth > 0 && <span className="guide" aria-hidden="true" />}
            Empty suite. Drag tests here or add one below.
          </div>
        )}
        {addRow(s, depth)}
      </>
    )
  }

  const nothing = focus ? false : !listedSuites.length && !standalone.length
  return (
    <>
      <div className="row toolbar filters">
        <div className="search">
          <Search />
          <input
            aria-label="Search tests"
            placeholder="Search tests and suites…"
            value={filters.search}
            disabled={!f}
            onChange={(e) => change({ search: e.target.value })}
          />
        </div>
        {select('Filter by folder', filters.folder, folders, 'All folders', 'folder')}
        {select('Filter by tag', filters.tag, tags, 'All tags', 'tag')}
        {select('Filter by last result', filters.result, [...results], 'Any result', 'result')}
        {filtered && (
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
            <Play /> Run {filtered ? 'filtered' : 'all'} ({shown.length})
          </button>
        )}
      </div>
      {focus && (
        <nav className="row crumbs" aria-label="Breadcrumb">
          <button onClick={() => setFocus(undefined)}>Test library</button>
          <ChevronRight aria-hidden="true" />
          <span aria-current="page">
            <FolderOpen /> {focus.name}
          </span>
        </nav>
      )}
      <p className="sr-only" role="status" aria-live="polite">
        {announce}
      </p>
      <div className="table library tree" aria-label="Tests and suites">
        <div className="tr th">
          <span>Name</span>
          <span>Last result</span>
          <span>Updated</span>
          <span />
        </div>
        {focus ? (
          <>
            <div
              className={'tr folder-row focused' + (over === focus.id ? ' drop-target' : '')}
              aria-label={'Suite ' + focus.name}
              onDragOver={(e) => dragOver(e, focus, focus.id)}
              onDragLeave={(e) => dragLeave(e, focus.id)}
              onDrop={(e) => drop(e, focus)}
            >
              <div className="tree-name">
                <span className="tile folder-tile">
                  <FolderOpen />
                </span>
                <div>
                  <h2 className="suite-title">{focus.name}</h2>
                  <label>{suiteMeta(focus)}</label>
                </div>
              </div>
              {health(focus)}
              <span>{date(focus.updated)}</span>
              {suiteTools(focus)}
            </div>
            {suiteRows(focus, 0)}
            {filtered && !visible(focus).length && focus.tests.length > 0 && (
              <p className="empty">No tests in this suite match the filters</p>
            )}
          </>
        ) : (
          <>
            {listedSuites.map((s) => (
              <Fragment key={s.id}>
                {folderRow(s)}
                {isOpen(s) && suiteRows(s, 1)}
              </Fragment>
            ))}
            {listedSuites.length > 0 && standalone.length > 0 && (
              <div className="tree-divider">Standalone tests</div>
            )}
            {standalone.map((t) => testRow(t, undefined, 0))}
          </>
        )}
        {nothing && (
          <p className="empty">
            {filters.archived
              ? 'No archived tests found'
              : all.length || suites.length
                ? 'No tests found'
                : 'No tests yet'}
          </p>
        )}
      </div>
      {(suiteDialog || creatingSuite) && (
        <SuiteDialog
          api={api}
          suites={suites}
          dialog={suiteDialog ?? { kind: 'create', name: '' }}
          change={showSuite}
          busy={busy}
          hold={hold}
          refresh={refresh}
          close={(deleted) => {
            showSuite(undefined)
            if (creatingSuite) onCreateSuite()
            if (deleted && deleted === focusId) setFocus(undefined)
          }}
        />
      )}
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
                  The test leaves the library and its suites, and queued runs are cancelled.
                  Existing reports stay viewable. This cannot be undone.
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
