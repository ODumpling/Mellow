import { Fragment, useEffect, useState, type DragEvent } from 'react'
import {
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  Eye,
  FileCode2,
  FlaskConical,
  Folder,
  FolderOpen,
  FolderPlus,
  GripVertical,
  Pencil,
  Play,
  Plus,
  Search,
  Trash2,
  Unlink,
  X,
} from 'lucide-react'
import {
  atLeast,
  type CloudEnvironment,
  type CloudRun,
  type CloudTest,
  type Role,
  type Suite,
} from '../cloud.ts'
import type { Version } from '../publishing.ts'
import { describeStep } from '../editor.ts'
import { date } from '../ui.tsx'
import type { CloudApiFn } from './api.ts'

type Member = Suite['tests'][number]
/** What is being dragged: a test, and the suite it was dragged out of. */
type Dragged = { test: string; from?: string }
const pad = (n: number) => String(n).padStart(2, '0')
const plural = (n: number, word: string) => n + ' ' + word + (n === 1 ? '' : 's')

/** Move the member for `test` to where `target` is (or the end), or add it there if absent. */
function placeAt(list: Member[], test: string, target?: string): Member[] {
  const member = list.find((m) => m.test === test) ?? { test }
  const rest = list.filter((m) => m.test !== test)
  const from = list.findIndex((m) => m.test === test)
  const to = target === undefined ? -1 : list.findIndex((m) => m.test === target)
  const at = target === undefined ? -1 : rest.findIndex((m) => m.test === target)
  const index = at < 0 ? rest.length : from >= 0 && from < to ? at + 1 : at
  return [...rest.slice(0, index), member, ...rest.slice(index)]
}

/**
 * Published tests and suites as one Finder-style tree: suites are folders of references to
 * published tests (each pinned to a version or following the latest), tests are files. A test may
 * be in several suites; tests in no suite list at the root.
 */
export function TestsSuitesPage({
  api,
  role,
  onNavigateRuns,
  onOpenRun,
}: {
  api: CloudApiFn
  role: Role
  onNavigateRuns: () => void
  /** Open a run that was just started. */
  onOpenRun?: (id: string) => void
}) {
  const canEdit = atLeast(role, 'tester')
  const [tests, setTests] = useState<CloudTest[]>([])
  const [suites, setSuites] = useState<Suite[]>([])
  const [envs, setEnvs] = useState<CloudEnvironment[]>([])
  const [env, setEnv] = useState('')
  const [query, setQuery] = useState('')
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set())
  const [history, setHistory] = useState<string | null>(null)
  const [focusId, setFocus] = useState<string>()
  const [adding, setAdding] = useState<{ suite: string; query: string }>()
  const [dragged, setDragged] = useState<Dragged>()
  const [over, setOver] = useState<string>()
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set())
  const [inspected, setInspected] = useState<Version | null>(null)
  const [suiteModal, setSuiteModal] = useState<{ id?: string; name: string } | null>(null)
  const [error, setError] = useState('')
  const [note, setNote] = useState('')

  async function load() {
    const [t, s] = await Promise.all([api<CloudTest[]>('tests'), api<Suite[]>('suites')])
    setTests(t)
    setSuites(s)
  }

  useEffect(() => {
    load().catch((e) => setError((e as Error).message))
    if (canEdit)
      api<CloudEnvironment[]>('environments').then(
        (e) => {
          setEnvs(e)
          setEnv((now) => now || (e[0]?.id ?? ''))
        },
        () => setEnvs([]),
      )
  }, [api])

  /** Run `fn`, showing its error, and say `done` when it succeeds. */
  async function attempt(fn: () => Promise<void>, done?: string) {
    setError('')
    try {
      await fn()
      if (done) setNote(done)
    } catch (e) {
      setError((e as Error).message)
    }
  }

  const inspectVersion = (testId: string, num: number) =>
    attempt(async () => {
      setInspected(await api<Version>(`tests/${encodeURIComponent(testId)}/versions/${num}`))
    })

  async function deleteTest(t: CloudTest) {
    if (!confirm(`Delete test "${t.name}" from the cloud? Existing reports are preserved.`)) return
    await attempt(async () => {
      await api(`tests/${encodeURIComponent(t.id)}`, undefined, 'DELETE')
      await load()
    }, `Deleted "${t.name}"`)
  }

  async function saveSuite(e: React.FormEvent) {
    e.preventDefault()
    if (!suiteModal) return
    const name = suiteModal.name.trim()
    await attempt(async () => {
      if (suiteModal.id) {
        const s = suites.find((x) => x.id === suiteModal.id)!
        await api(`suites/${s.id}`, { name, tests: s.tests }, 'PUT')
      } else await api('suites', { name, tests: [] }, 'POST')
      setSuiteModal(null)
      await load()
    }, suiteModal.id ? `Renamed suite "${name}"` : `Created suite "${name}"`)
  }

  async function deleteSuite(s: Suite) {
    if (!confirm(`Delete suite "${s.name}"? Its tests stay published.`)) return
    await attempt(async () => {
      await api(`suites/${s.id}`, undefined, 'DELETE')
      if (focusId === s.id) setFocus(undefined)
      await load()
    }, `Deleted suite "${s.name}"`)
  }

  /** Replace a suite's members, one change per suite at a time. */
  async function members(s: Suite, next: Member[], done?: string) {
    if (busy.has(s.id)) return
    setBusy((now) => new Set(now).add(s.id))
    // Show the change at once; the reload confirms it.
    setSuites((now) => now.map((x) => (x.id === s.id ? { ...x, tests: next } : x)))
    await attempt(async () => {
      try {
        await api(`suites/${s.id}`, { name: s.name, tests: next }, 'PUT')
      } finally {
        await load().catch(() => {})
        setBusy((now) => {
          const left = new Set(now)
          left.delete(s.id)
          return left
        })
      }
    }, done)
  }

  /** Start a run on the chosen environment and open it, or go to Runs to choose one. */
  async function start(body: Record<string, unknown>, label: string) {
    if (!env) return onNavigateRuns()
    await attempt(async () => {
      const r = await api<CloudRun>('runs', { ...body, environment: { id: env } })
      if (onOpenRun && r?.id) onOpenRun(r.id)
      else onNavigateRuns()
    }, `Started ${label}`)
  }

  function toggle(id: string, open?: boolean) {
    setCollapsed((now) => {
      const next = new Set(now)
      if (open ?? next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const byId = new Map(tests.map((t) => [t.id, t]))
  const inSuites = new Map<string, Suite[]>()
  for (const s of suites)
    for (const m of s.tests) inSuites.set(m.test, [...(inSuites.get(m.test) ?? []), s])
  const q = query.trim().toLowerCase()
  const matches = (t?: CloudTest, id = '') =>
    !q || (t?.name ?? id).toLowerCase().includes(q) || id.toLowerCase().includes(q)
  /** Members a suite shows: all, or those matching the search unless the suite's name matches. */
  const visible = (s: Suite) =>
    !q || s.name.toLowerCase().includes(q)
      ? s.tests
      : s.tests.filter((m) => matches(byId.get(m.test), m.test))
  const listed = suites.filter(
    (s) => !q || s.name.toLowerCase().includes(q) || visible(s).length > 0,
  )
  const standalone = tests.filter((t) => !inSuites.has(t.id) && matches(t, t.id))
  const isOpen = (s: Suite) => (!!q && visible(s).length > 0) || !collapsed.has(s.id)
  const focus = suites.find((s) => s.id === focusId)

  // Drag a test onto a suite to add it, or onto a member to place it there.
  const droppable = (s: Suite) =>
    canEdit &&
    !!dragged &&
    !busy.has(s.id) &&
    (dragged.from === s.id || !s.tests.some((m) => m.test === dragged.test))
  function dragStart(e: DragEvent, test: string, from?: string) {
    e.dataTransfer.setData('application/x-mellow-test', test)
    e.dataTransfer.setData('text/plain', byId.get(test)?.name ?? test)
    e.dataTransfer.effectAllowed = from ? 'copyMove' : 'copy'
    setDragged({ test, from })
  }
  function dragEnd() {
    setDragged(undefined)
    setOver(undefined)
  }
  function dragOver(e: DragEvent, s: Suite, key: string) {
    if (!droppable(s)) return
    e.preventDefault()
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
    const next = placeAt(s.tests, d.test, target)
    if (next.map((m) => m.test).join() === s.tests.map((m) => m.test).join()) return
    const name = byId.get(d.test)?.name ?? d.test
    members(s, next, d.from === s.id ? `Moved "${name}" in ${s.name}` : `Added "${name}" to ${s.name}`)
  }
  function move(s: Suite, test: string, by: -1 | 1) {
    const i = s.tests.findIndex((m) => m.test === test)
    const j = i + by
    if (i < 0 || j < 0 || j >= s.tests.length) return
    const next = [...s.tests]
    ;[next[i], next[j]] = [next[j], next[i]]
    members(s, next, `Moved "${byId.get(test)?.name ?? test}" to position ${j + 1} in ${s.name}`)
  }

  function suiteActions(s: Suite) {
    return (
      <div className="cw-actions cw-tree-actions">
        {canEdit && (
          <>
            <button
              type="button"
              className="cw-icon"
              title="Add test to suite"
              aria-label={'Add test to ' + s.name}
              onClick={() => {
                toggle(s.id, true)
                setAdding({ suite: s.id, query: '' })
              }}
            >
              <Plus size={14} />
            </button>
            <button
              type="button"
              className="cw-icon"
              title="Rename suite"
              onClick={() => setSuiteModal({ id: s.id, name: s.name })}
            >
              <Pencil size={14} />
            </button>
            <button
              type="button"
              className="cw-icon"
              title="Delete suite"
              onClick={() => deleteSuite(s)}
            >
              <Trash2 size={14} />
            </button>
            <button
              type="button"
              disabled={!s.tests.length}
              title={env ? 'Run this suite' : 'Choose an environment on Runs'}
              aria-label={'Run suite ' + s.name}
              onClick={() => start({ suiteId: s.id }, 'suite ' + s.name)}
            >
              <Play size={13} /> Run
            </button>
          </>
        )}
      </div>
    )
  }

  function folderRow(s: Suite, focused = false) {
    const opened = focused || isOpen(s)
    const Icon = opened ? FolderOpen : Folder
    return (
      <tr
        key={'suite-' + s.id}
        className={'cw-folder' + (focused ? ' focused' : '') + (over === s.id ? ' cw-drop' : '')}
        onDragOver={(e) => dragOver(e, s, s.id)}
        onDragLeave={(e) => dragLeave(e, s.id)}
        onDrop={(e) => drop(e, s)}
      >
        <td>
          <div className="cw-tree-name">
            {!focused && (
              <button
                type="button"
                className="cw-disclosure"
                aria-expanded={opened}
                aria-label={(opened ? 'Collapse ' : 'Expand ') + s.name}
                onClick={() => toggle(s.id)}
              >
                {opened ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              </button>
            )}
            <span className="cw-tree-icon folder">
              <Icon size={16} />
            </span>
            <div>
              {focused ? (
                <strong>{s.name}</strong>
              ) : (
                <button type="button" className="cw-suite-name" onClick={() => setFocus(s.id)}>
                  {s.name}
                </button>
              )}
              <small>
                {s.tests.length
                  ? [
                      s.tests.filter((m) => m.version).length,
                      s.tests.filter((m) => !m.version).length,
                    ]
                      .flatMap((n, i) => (n ? [n + (i ? ' on latest' : ' pinned')] : []))
                      .join(' · ')
                  : 'Empty'}
              </small>
            </div>
          </div>
        </td>
        <td>
          <span className="cw-badge">{plural(s.tests.length, 'test')}</span>
        </td>
        <td className="cw-muted">{date(s.updated)}</td>
        <td>{suiteActions(s)}</td>
      </tr>
    )
  }

  function memberRow(s: Suite, m: Member, nested: boolean) {
    const t = byId.get(m.test)
    const index = s.tests.findIndex((x) => x.test === m.test)
    const shared = inSuites.get(m.test) ?? []
    const others = shared.filter((x) => x.id !== s.id)
    const key = s.id + ':' + m.test
    const name = t?.name ?? m.test
    const pinned = m.version ?? t?.latest
    return (
      <tr
        key={key}
        className={
          'cw-file' +
          (nested ? ' nested' : '') +
          (over === key ? ' cw-drop' : '') +
          (dragged?.test === m.test && dragged.from === s.id ? ' cw-dragging' : '')
        }
        draggable={canEdit}
        onDragStart={(e) => dragStart(e, m.test, s.id)}
        onDragEnd={dragEnd}
        onDragOver={(e) => dragOver(e, s, key)}
        onDragLeave={(e) => dragLeave(e, key)}
        onDrop={(e) => drop(e, s, m.test)}
      >
        <td>
          <div className="cw-tree-name">
            {nested && <span className="cw-guide" aria-hidden="true" />}
            {canEdit && (
              <button
                type="button"
                className="cw-grip"
                title="Drag or press the arrow keys to reorder"
                aria-label={'Reorder ' + name + ' in ' + s.name}
                disabled={busy.has(s.id) || !!q}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                    e.preventDefault()
                    move(s, m.test, e.key === 'ArrowUp' ? -1 : 1)
                  }
                }}
              >
                <GripVertical size={13} />
              </button>
            )}
            <span className="cw-order">{pad(index + 1)}</span>
            <span className="cw-tree-icon">
              <FileCode2 size={15} />
            </span>
            <div>
              <button
                type="button"
                className="cw-test-name"
                disabled={!t || !pinned}
                title={pinned ? 'View the steps of v' + pinned : 'This test is no longer published'}
                onClick={() => pinned && inspectVersion(m.test, pinned)}
              >
                {name}
              </button>
              <small>
                <code>{m.test}</code>
                {others.length > 0 && (
                  <span
                    className="cw-pill shared"
                    title={'Also in ' + others.map((x) => x.name).join(', ')}
                  >
                    <ArrowUpRight size={11} /> {shared.length} suites
                  </span>
                )}
              </small>
            </div>
          </div>
        </td>
        <td>
          {canEdit && t ? (
            <select
              className="cw-version"
              aria-label={'Version of ' + name + ' in ' + s.name}
              value={m.version ?? ''}
              disabled={busy.has(s.id)}
              onChange={(e) =>
                members(
                  s,
                  s.tests.map((x) =>
                    x.test === m.test
                      ? { test: x.test, ...(e.target.value ? { version: Number(e.target.value) } : {}) }
                      : x,
                  ),
                  `"${name}" in ${s.name} now runs ${e.target.value ? 'v' + e.target.value : 'the latest version'}`,
                )
              }
            >
              <option value="">Latest (v{t.latest})</option>
              {t.versions.map((v) => (
                <option key={v.number} value={v.number}>
                  v{v.number}
                </option>
              ))}
            </select>
          ) : (
            <span className="cw-pill version">{m.version ? 'v' + m.version : 'latest'}</span>
          )}
        </td>
        <td className="cw-muted">{t ? date(t.versions[0]?.created ?? 0) : '—'}</td>
        <td>
          <div className="cw-actions cw-tree-actions">
            <button
              type="button"
              className="cw-icon"
              title="View steps"
              aria-label={'View steps of ' + name}
              disabled={!pinned}
              onClick={() => pinned && inspectVersion(m.test, pinned)}
            >
              <Eye size={14} />
            </button>
            {canEdit && (
              <>
                <button
                  type="button"
                  className="cw-icon"
                  title="Remove from suite"
                  aria-label={'Remove ' + name + ' from ' + s.name}
                  disabled={busy.has(s.id)}
                  onClick={() =>
                    members(
                      s,
                      s.tests.filter((x) => x.test !== m.test),
                      `Removed "${name}" from ${s.name}`,
                    )
                  }
                >
                  <Unlink size={14} />
                </button>
                <button
                  type="button"
                  disabled={!t}
                  title={env ? 'Run this test' : 'Choose an environment on Runs'}
                  aria-label={'Run ' + name}
                  onClick={() =>
                    start({ testId: m.test, ...(m.version ? { version: m.version } : {}) }, name)
                  }
                >
                  <Play size={13} /> Run
                </button>
              </>
            )}
          </div>
        </td>
      </tr>
    )
  }

  function addRow(s: Suite, nested: boolean) {
    if (!canEdit) return null
    const open = adding?.suite === s.id
    const text = adding?.query.trim().toLowerCase() ?? ''
    const candidates = tests
      .filter((t) => !s.tests.some((m) => m.test === t.id))
      .filter(
        (t) => !text || t.name.toLowerCase().includes(text) || t.id.toLowerCase().includes(text),
      )
    return (
      <tr key={'add-' + s.id} className={'cw-add' + (nested ? ' nested' : '')}>
        <td colSpan={4}>
          <div className="cw-tree-name">
            {nested && <span className="cw-guide" aria-hidden="true" />}
            {!open ? (
              <button
                type="button"
                className="cw-add-link"
                disabled={busy.has(s.id)}
                onClick={() => setAdding({ suite: s.id, query: '' })}
              >
                <Plus size={13} /> Add test to {s.name}…
              </button>
            ) : (
              <div className="cw-add-panel">
                <div className="cw-tree-search">
                  <Search size={14} />
                  <input
                    autoFocus
                    aria-label={'Find a published test for ' + s.name}
                    placeholder="Find a published test…"
                    value={adding.query}
                    onChange={(e) => setAdding({ suite: s.id, query: e.target.value })}
                    onKeyDown={(e) => e.key === 'Escape' && setAdding(undefined)}
                  />
                  <button
                    type="button"
                    className="cw-icon"
                    aria-label="Close"
                    onClick={() => setAdding(undefined)}
                  >
                    <X size={14} />
                  </button>
                </div>
                <ul aria-label={'Tests to add to ' + s.name}>
                  {candidates.slice(0, 8).map((t) => (
                    <li key={t.id}>
                      <button
                        type="button"
                        disabled={busy.has(s.id)}
                        onClick={() =>
                          members(s, [...s.tests, { test: t.id }], `Added "${t.name}" to ${s.name}`)
                        }
                      >
                        <FileCode2 size={14} />
                        <span>{t.name}</span>
                        <span className="cw-pill version">v{t.latest}</span>
                      </button>
                    </li>
                  ))}
                  {!candidates.length && (
                    <li className="cw-muted">
                      {text ? 'No other published tests match' : 'Every published test is in this suite'}
                    </li>
                  )}
                </ul>
              </div>
            )}
          </div>
        </td>
      </tr>
    )
  }

  function suiteRows(s: Suite, nested: boolean) {
    return (
      <>
        {visible(s).map((m) => memberRow(s, m, nested))}
        {!s.tests.length && (
          <tr
            className={'cw-tree-empty' + (nested ? ' nested' : '') + (over === 'empty-' + s.id ? ' cw-drop' : '')}
            onDragOver={(e) => dragOver(e, s, 'empty-' + s.id)}
            onDragLeave={(e) => dragLeave(e, 'empty-' + s.id)}
            onDrop={(e) => drop(e, s)}
          >
            <td colSpan={4}>
              <div className="cw-tree-name">
                {nested && <span className="cw-guide" aria-hidden="true" />}
                Empty suite.{canEdit ? ' Drag published tests here or add one below.' : ''}
              </div>
            </td>
          </tr>
        )}
        {addRow(s, nested)}
      </>
    )
  }

  function testRow(t: CloudTest) {
    const open = history === t.id
    return (
      <Fragment key={t.id}>
        <tr
          className="cw-file"
          draggable={canEdit}
          onDragStart={(e) => dragStart(e, t.id)}
          onDragEnd={dragEnd}
        >
          <td>
            <div className="cw-tree-name">
              <button
                type="button"
                className="cw-disclosure"
                aria-expanded={open}
                aria-label={(open ? 'Hide versions of ' : 'Show versions of ') + t.name}
                onClick={() => setHistory(open ? null : t.id)}
              >
                {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              </button>
              <span className="cw-tree-icon">
                <FileCode2 size={15} />
              </span>
              <div>
                <button
                  type="button"
                  className="cw-test-name"
                  title={'View the steps of v' + t.latest}
                  onClick={() => inspectVersion(t.id, t.latest)}
                >
                  {t.name}
                </button>
                <small>
                  <code>{t.id}</code> · {plural(t.versions.length, 'version')}
                </small>
              </div>
            </div>
          </td>
          <td>
            <span className="cw-pill version">v{t.latest}</span>
          </td>
          <td className="cw-muted">{date(t.versions[0]?.created ?? 0)}</td>
          <td>
            <div className="cw-actions cw-tree-actions">
              <button type="button" onClick={() => inspectVersion(t.id, t.latest)}>
                Inspect v{t.latest}
              </button>
              {canEdit && (
                <>
                  <button
                    type="button"
                    className="cw-icon cw-danger"
                    onClick={() => deleteTest(t)}
                    title="Delete test"
                  >
                    <Trash2 size={14} />
                  </button>
                  <button
                    type="button"
                    title={env ? 'Run the latest version' : 'Choose an environment on Runs'}
                    aria-label={'Run ' + t.name}
                    onClick={() => start({ testId: t.id }, t.name)}
                  >
                    <Play size={13} /> Run
                  </button>
                </>
              )}
            </div>
          </td>
        </tr>
        {open && (
          <tr className="cw-history">
            <td colSpan={4}>
              <div className="cw-versions">
                {t.versions.map((v) => (
                  <div key={v.number}>
                    <div>
                      <strong>v{v.number}</strong> · {plural(v.steps, 'step')} · <span>{v.summary}</span>{' '}
                      <span className="cw-muted">({date(v.created)})</span>
                    </div>
                    <button type="button" onClick={() => inspectVersion(t.id, v.number)}>
                      View steps
                    </button>
                  </div>
                ))}
              </div>
            </td>
          </tr>
        )}
      </Fragment>
    )
  }

  const empty = !tests.length && !suites.length
  return (
    <div>
      <div className="cw-page-header">
        <div>
          <h1>Tests &amp; Suites</h1>
          <p>
            Published test versions, grouped into suites like folders, ready for cloud and CI
            execution.
          </p>
        </div>
        <div className="cw-actions">
          {canEdit && (
            <button type="button" onClick={() => setSuiteModal({ name: '' })}>
              <FolderPlus size={15} /> New suite
            </button>
          )}
          <button type="button" className="primary" onClick={onNavigateRuns}>
            <Play size={15} /> Run tests
          </button>
        </div>
      </div>

      {error && <div className="cw-banner error">{error}</div>}
      {note && (
        <div className="cw-banner success" role="status">
          <span>{note}</span>
          <button type="button" aria-label="Dismiss" onClick={() => setNote('')}>
            <X size={14} />
          </button>
        </div>
      )}

      {empty ? (
        <div className="cw-empty">
          <FlaskConical size={24} />
          <h3>No published tests yet</h3>
          <p>
            Connect Vesper Desktop to this cloud server and publish a test to sync its versions
            here. Then group tests into suites to run them together.
          </p>
        </div>
      ) : (
        <>
          <div className="cw-tree-toolbar">
            <div className="cw-tree-search">
              <Search size={14} />
              <input
                aria-label="Search tests and suites"
                placeholder="Search tests and suites…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              {query && (
                <button
                  type="button"
                  className="cw-icon"
                  aria-label="Clear search"
                  onClick={() => setQuery('')}
                >
                  <X size={14} />
                </button>
              )}
            </div>
            {canEdit && envs.length > 0 && (
              <label className="cw-run-on">
                Run on
                <select
                  aria-label="Run on environment"
                  value={env}
                  onChange={(e) => setEnv(e.target.value)}
                >
                  {envs.map((e) => (
                    <option key={e.id} value={e.id}>
                      {e.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
          {focus && (
            <nav className="cw-crumbs" aria-label="Breadcrumb">
              <button type="button" onClick={() => setFocus(undefined)}>
                Tests &amp; Suites
              </button>
              <ChevronRight size={13} aria-hidden="true" />
              <span aria-current="page">
                <FolderOpen size={14} /> {focus.name}
              </span>
            </nav>
          )}
          <div className="cw-card">
            <table className="cw-table cw-tree">
              <thead>
                <tr>
                  <th>Name</th>
                  <th style={{ width: 150 }}>Version</th>
                  <th style={{ width: 140 }}>Updated</th>
                  <th style={{ width: 1, textAlign: 'right' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {focus ? (
                  <>
                    {folderRow(focus, true)}
                    {suiteRows(focus, false)}
                  </>
                ) : (
                  <>
                    {listed.map((s) => (
                      <Fragment key={s.id}>
                        {folderRow(s)}
                        {isOpen(s) && suiteRows(s, true)}
                      </Fragment>
                    ))}
                    {listed.length > 0 && standalone.length > 0 && (
                      <tr className="cw-divider">
                        <td colSpan={4}>Standalone tests</td>
                      </tr>
                    )}
                    {standalone.map(testRow)}
                    {!listed.length && !standalone.length && (
                      <tr>
                        <td colSpan={4} className="cw-muted" style={{ textAlign: 'center' }}>
                          {q ? 'No tests or suites match' : 'Nothing here yet'}
                        </td>
                      </tr>
                    )}
                  </>
                )}
              </tbody>
            </table>
          </div>
        </>
      )}

      {inspected && (
        <div className="cw-modal-backdrop" onClick={() => setInspected(null)}>
          <div className="cw-modal" onClick={(e) => e.stopPropagation()}>
            <div className="cw-modal-head">
              <h2>
                {inspected.name} · v{inspected.number}
              </h2>
              <button type="button" aria-label="Close" onClick={() => setInspected(null)}>
                <X size={15} />
              </button>
            </div>
            <p style={{ margin: '0 0 14px', fontSize: 13, color: 'var(--ink-muted)' }}>
              {inspected.summary} · Published {date(inspected.created)} · {inspected.steps.length}{' '}
              steps
            </p>
            <div className="cw-card">
              <table className="cw-table">
                <thead>
                  <tr>
                    <th>#</th>
                    <th>Step</th>
                  </tr>
                </thead>
                <tbody>
                  {inspected.steps.map((s, idx) => (
                    <tr key={s.id}>
                      <td style={{ width: 36, color: 'var(--ink-muted)' }}>{idx + 1}</td>
                      <td>
                        {describeStep(s)}
                        {s.disabled && (
                          <span className="cw-badge ignored" style={{ marginLeft: 8 }}>
                            Disabled
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {suiteModal && (
        <div className="cw-modal-backdrop" onClick={() => setSuiteModal(null)}>
          <div className="cw-modal" onClick={(e) => e.stopPropagation()}>
            <div className="cw-modal-head">
              <h2>{suiteModal.id ? 'Rename suite' : 'New suite'}</h2>
              <button type="button" aria-label="Close" onClick={() => setSuiteModal(null)}>
                <X size={15} />
              </button>
            </div>
            <form onSubmit={saveSuite}>
              <div className="cw-field">
                <label htmlFor="cw-suite-name">Suite name</label>
                <input
                  id="cw-suite-name"
                  required
                  autoFocus
                  placeholder="Smoke suite"
                  value={suiteModal.name}
                  onChange={(e) => setSuiteModal({ ...suiteModal, name: e.target.value })}
                />
                {!suiteModal.id && (
                  <small>Add tests afterwards by dragging them onto the suite or with + Add test.</small>
                )}
              </div>
              <div className="cw-actions" style={{ justifyContent: 'flex-end', marginTop: 16 }}>
                <button type="button" onClick={() => setSuiteModal(null)}>
                  Cancel
                </button>
                <button className="primary">{suiteModal.id ? 'Save' : 'Create suite'}</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  )
}
