import { useEffect, useState } from 'react'
import {
  ChevronDown,
  ChevronRight,
  FlaskConical,
  Layers,
  Pencil,
  Play,
  Plus,
  Trash2,
  X,
} from 'lucide-react'
import { atLeast, type CloudTest, type Role, type Suite } from '../cloud.ts'
import type { Version } from '../publishing.ts'
import { describeStep } from '../editor.ts'
import { date } from '../ui.tsx'
import type { CloudApiFn } from './api.ts'

export function TestsSuitesPage({
  api,
  role,
  onNavigateRuns,
}: {
  api: CloudApiFn
  role: Role
  onNavigateRuns: () => void
}) {
  const canEdit = atLeast(role, 'tester')
  const [tab, setTab] = useState<'tests' | 'suites'>('tests')
  const [tests, setTests] = useState<CloudTest[]>([])
  const [suites, setSuites] = useState<Suite[]>([])
  const [expanded, setExpanded] = useState<string | null>(null)
  const [inspected, setInspected] = useState<Version | null>(null)
  const [suiteModal, setSuiteModal] = useState<{
    id?: string
    name: string
    members: { test: string; version?: number }[]
  } | null>(null)
  const [error, setError] = useState('')
  const [note, setNote] = useState('')

  async function load() {
    const [t, s] = await Promise.all([api<CloudTest[]>('tests'), api<Suite[]>('suites')])
    setTests(t)
    setSuites(s)
  }

  useEffect(() => {
    load().catch((e) => setError((e as Error).message))
  }, [api])

  async function inspectVersion(testId: string, num: number) {
    setError('')
    try {
      const v = await api<Version>(`tests/${encodeURIComponent(testId)}/versions/${num}`)
      setInspected(v)
    } catch (e) {
      setError((e as Error).message)
    }
  }

  async function deleteTest(t: CloudTest) {
    if (!confirm(`Delete test "${t.name}" from the cloud? Existing reports are preserved.`)) return
    setError('')
    try {
      await api(`tests/${encodeURIComponent(t.id)}`, undefined, 'DELETE')
      setNote(`Deleted "${t.name}"`)
      await load()
    } catch (e) {
      setError((e as Error).message)
    }
  }

  async function saveSuite(e: React.FormEvent) {
    e.preventDefault()
    if (!suiteModal) return
    setError('')
    try {
      const payload = { name: suiteModal.name.trim(), tests: suiteModal.members }
      if (suiteModal.id) {
        await api(`suites/${suiteModal.id}`, payload, 'PUT')
        setNote(`Updated suite "${payload.name}"`)
      } else {
        await api('suites', payload, 'POST')
        setNote(`Created suite "${payload.name}"`)
      }
      setSuiteModal(null)
      await load()
    } catch (err) {
      setError((err as Error).message)
    }
  }

  async function deleteSuite(s: Suite) {
    if (!confirm(`Delete suite "${s.name}"?`)) return
    setError('')
    try {
      await api(`suites/${s.id}`, undefined, 'DELETE')
      setNote(`Deleted suite "${s.name}"`)
      await load()
    } catch (err) {
      setError((err as Error).message)
    }
  }

  const testNames = new Map(tests.map((t) => [t.id, t.name]))

  return (
    <div>
      <div className="cw-page-header">
        <div>
          <h1>Tests &amp; Suites</h1>
          <p>Published immutable test versions and suites ready for cloud and CI execution.</p>
        </div>
        <div className="cw-actions">
          {canEdit && (
            <button
              type="button"
              className="primary"
              onClick={() => {
                setTab('suites')
                setSuiteModal({ name: '', members: tests[0] ? [{ test: tests[0].id }] : [] })
              }}
            >
              <Plus size={15} /> New suite
            </button>
          )}
          <button type="button" onClick={onNavigateRuns}>
            <Play size={15} /> Run tests
          </button>
        </div>
      </div>

      {error && <div className="cw-banner error">{error}</div>}
      {note && (
        <div className="cw-banner success">
          <span>{note}</span>
          <button type="button" onClick={() => setNote('')}>
            <X size={14} />
          </button>
        </div>
      )}

      <div className="cw-tabs" style={{ maxWidth: 320 }}>
        <button
          type="button"
          className={'cw-tab' + (tab === 'tests' ? ' active' : '')}
          onClick={() => setTab('tests')}
        >
          Tests ({tests.length})
        </button>
        <button
          type="button"
          className={'cw-tab' + (tab === 'suites' ? ' active' : '')}
          onClick={() => setTab('suites')}
        >
          Suites ({suites.length})
        </button>
      </div>

      {tab === 'tests' && (
        <>
          {!tests.length ? (
            <div className="cw-empty">
              <FlaskConical size={24} />
              <h3>No published tests yet</h3>
              <p>
                Connect Vesper Desktop to this cloud server and publish a test to sync its versions
                here.
              </p>
            </div>
          ) : (
            <div className="cw-card">
              <table className="cw-table">
                <thead>
                  <tr>
                    <th>Test</th>
                    <th>Latest</th>
                    <th>Versions</th>
                    <th style={{ textAlign: 'right' }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {tests.map((t) => {
                    const isOpen = expanded === t.id
                    return (
                      <>
                        <tr
                          key={t.id}
                          className="clickable"
                          onClick={() => setExpanded(isOpen ? null : t.id)}
                        >
                          <td>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                              {isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                              <strong>{t.name}</strong>
                              <code style={{ fontSize: 11, color: 'var(--ink-muted)' }}>{t.id}</code>
                            </div>
                          </td>
                          <td>
                            <span className="cw-badge">v{t.latest}</span>
                          </td>
                          <td>{t.versions.length} published</td>
                          <td style={{ textAlign: 'right' }} onClick={(e) => e.stopPropagation()}>
                            <div className="cw-actions" style={{ justifyContent: 'flex-end' }}>
                              <button
                                type="button"
                                onClick={() => inspectVersion(t.id, t.latest)}
                              >
                                Inspect v{t.latest}
                              </button>
                              {canEdit && (
                                <button
                                  type="button"
                                  className="danger"
                                  onClick={() => deleteTest(t)}
                                  title="Delete test"
                                >
                                  <Trash2 size={14} />
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                        {isOpen && (
                          <tr key={t.id + '-versions'}>
                            <td colSpan={4} style={{ background: 'var(--surface-subtle)' }}>
                              <div style={{ display: 'grid', gap: 6, padding: '4px 12px' }}>
                                {t.versions.map((v) => (
                                  <div
                                    key={v.number}
                                    style={{
                                      display: 'flex',
                                      alignItems: 'center',
                                      justifyContent: 'space-between',
                                      gap: 12,
                                      fontSize: 12.5,
                                    }}
                                  >
                                    <div>
                                      <strong>v{v.number}</strong> · {v.steps} steps ·{' '}
                                      <span>{v.summary}</span>{' '}
                                      <span style={{ color: 'var(--ink-muted)' }}>
                                        ({date(v.created)})
                                      </span>
                                    </div>
                                    <button
                                      type="button"
                                      onClick={() => inspectVersion(t.id, v.number)}
                                    >
                                      View steps
                                    </button>
                                  </div>
                                ))}
                              </div>
                            </td>
                          </tr>
                        )}
                      </>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}

      {tab === 'suites' && (
        <>
          {!suites.length ? (
            <div className="cw-empty">
              <Layers size={24} />
              <h3>No suites yet</h3>
              <p>
                Group published tests into a suite to run them together from the dashboard or via
                GitHub / Azure DevOps webhooks.
              </p>
              {canEdit && (
                <button
                  type="button"
                  className="primary"
                  onClick={() =>
                    setSuiteModal({ name: '', members: tests[0] ? [{ test: tests[0].id }] : [] })
                  }
                >
                  <Plus size={14} /> Create suite
                </button>
              )}
            </div>
          ) : (
            <div className="cw-card">
              <table className="cw-table">
                <thead>
                  <tr>
                    <th>Suite</th>
                    <th>Tests</th>
                    <th>Updated</th>
                    <th style={{ textAlign: 'right' }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {suites.map((s) => (
                    <tr key={s.id}>
                      <td>
                        <strong>{s.name}</strong>
                      </td>
                      <td>
                        {s.tests.length
                          ? s.tests
                              .map(
                                (m) =>
                                  (testNames.get(m.test) ?? m.test) +
                                  (m.version ? ` (v${m.version})` : ' (latest)'),
                              )
                              .join(', ')
                          : 'No tests'}
                      </td>
                      <td style={{ color: 'var(--ink-muted)' }}>{date(s.updated)}</td>
                      <td style={{ textAlign: 'right' }}>
                        {canEdit && (
                          <div className="cw-actions" style={{ justifyContent: 'flex-end' }}>
                            <button
                              type="button"
                              onClick={() =>
                                setSuiteModal({
                                  id: s.id,
                                  name: s.name,
                                  members: s.tests.map((m) => ({ ...m })),
                                })
                              }
                            >
                              <Pencil size={14} /> Edit
                            </button>
                            <button
                              type="button"
                              className="danger"
                              onClick={() => deleteSuite(s)}
                            >
                              <Trash2 size={14} />
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}

      {inspected && (
        <div className="cw-modal-backdrop" onClick={() => setInspected(null)}>
          <div className="cw-modal" onClick={(e) => e.stopPropagation()}>
            <div className="cw-modal-head">
              <h2>
                {inspected.name} · v{inspected.number}
              </h2>
              <button type="button" onClick={() => setInspected(null)}>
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
              <h2>{suiteModal.id ? 'Edit suite' : 'New suite'}</h2>
              <button type="button" onClick={() => setSuiteModal(null)}>
                <X size={15} />
              </button>
            </div>
            <form onSubmit={saveSuite}>
              <div className="cw-field">
                <label>Suite name</label>
                <input
                  required
                  placeholder="Smoke suite"
                  value={suiteModal.name}
                  onChange={(e) => setSuiteModal({ ...suiteModal, name: e.target.value })}
                />
              </div>

              <div className="cw-field">
                <label>Tests in suite</label>
                {!tests.length ? (
                  <small>Publish at least one test first.</small>
                ) : (
                  <div style={{ display: 'grid', gap: 8 }}>
                    {suiteModal.members.map((m, idx) => {
                      const testObj = tests.find((t) => t.id === m.test)
                      return (
                        <div key={idx} style={{ display: 'flex', gap: 8 }}>
                          <select
                            value={m.test}
                            onChange={(e) => {
                              const next = [...suiteModal.members]
                              next[idx] = { test: e.target.value }
                              setSuiteModal({ ...suiteModal, members: next })
                            }}
                          >
                            {tests.map((t) => (
                              <option key={t.id} value={t.id}>
                                {t.name}
                              </option>
                            ))}
                          </select>
                          <select
                            style={{ width: 140 }}
                            value={m.version ?? ''}
                            onChange={(e) => {
                              const next = [...suiteModal.members]
                              next[idx] = {
                                test: m.test,
                                ...(e.target.value ? { version: Number(e.target.value) } : {}),
                              }
                              setSuiteModal({ ...suiteModal, members: next })
                            }}
                          >
                            <option value="">Latest</option>
                            {testObj?.versions.map((v) => (
                              <option key={v.number} value={v.number}>
                                v{v.number}
                              </option>
                            ))}
                          </select>
                          <button
                            type="button"
                            onClick={() =>
                              setSuiteModal({
                                ...suiteModal,
                                members: suiteModal.members.filter((_, i) => i !== idx),
                              })
                            }
                          >
                            <Trash2 size={14} />
                          </button>
                        </div>
                      )
                    })}
                    <div>
                      <button
                        type="button"
                        onClick={() =>
                          setSuiteModal({
                            ...suiteModal,
                            members: [...suiteModal.members, { test: tests[0].id }],
                          })
                        }
                      >
                        <Plus size={14} /> Add test
                      </button>
                    </div>
                  </div>
                )}
              </div>

              <div className="cw-actions" style={{ justifyContent: 'flex-end', marginTop: 16 }}>
                <button type="button" onClick={() => setSuiteModal(null)}>
                  Cancel
                </button>
                <button className="primary">Save suite</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  )
}
