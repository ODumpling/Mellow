import { useEffect, useState } from 'react'
import {
  Activity,
  ArrowRight,
  FlaskConical,
  GitBranch,
  Globe2,
  Layers,
  Play,
} from 'lucide-react'
import type { CloudEnvironment, CloudRunSummary, CloudTest, Suite } from '../cloud.ts'
import type { Integration } from '../integrations.ts'
import { RunSource, StateBadge } from '../CloudRuns.tsx'
import { date } from '../ui.tsx'
import type { CloudApiFn } from './api.ts'

export function OverviewPage({
  api,
  projectName,
  onNavigate,
  onOpenRun,
}: {
  api: CloudApiFn
  projectName: string
  onNavigate: (tab: string) => void
  onOpenRun: (runId: string) => void
}) {
  const [tests, setTests] = useState<CloudTest[]>([])
  const [suites, setSuites] = useState<Suite[]>([])
  const [envs, setEnvs] = useState<CloudEnvironment[]>([])
  const [runs, setRuns] = useState<CloudRunSummary[]>([])
  const [integrations, setIntegrations] = useState<Integration[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  useEffect(() => {
    let active = true
    Promise.all([
      api<CloudTest[]>('tests'),
      api<Suite[]>('suites'),
      api<CloudEnvironment[]>('environments'),
      api<CloudRunSummary[]>('runs?limit=15'),
      api<Integration[]>('integrations'),
    ])
      .then(([t, s, e, r, i]) => {
        if (!active) return
        setTests(t)
        setSuites(s)
        setEnvs(e)
        setRuns(r)
        setIntegrations(i)
        setLoading(false)
      })
      .catch((err) => {
        if (!active) return
        setError((err as Error).message)
        setLoading(false)
      })
    return () => {
      active = false
    }
  }, [api])

  const finished = runs.filter((r) => r.status === 'passed' || r.status === 'failed')
  const passed = finished.filter((r) => r.status === 'passed').length
  const passRate = finished.length ? Math.round((passed / finished.length) * 100) : null
  const activeRuns = runs.filter((r) => r.status === 'queued' || r.status === 'running').length

  return (
    <div>
      <div className="cw-page-header">
        <div>
          <h1>{projectName}</h1>
          <p>Project health, recent runs, and connected CI/CD repositories.</p>
        </div>
        <div className="cw-actions">
          <button type="button" onClick={() => onNavigate('integrations')}>
            <GitBranch size={15} /> Integrations
          </button>
          <button type="button" className="primary" onClick={() => onNavigate('runs')}>
            <Play size={15} /> Launch run
          </button>
        </div>
      </div>

      {error && <div className="cw-banner error">{error}</div>}

      <div className="cw-stats-grid">
        <div className="cw-stat-card">
          <div className="cw-stat-label">
            <span>Pass rate (recent)</span>
            <Activity size={14} />
          </div>
          <div className="cw-stat-value">{passRate === null ? '—' : passRate + '%'}</div>
          <div className="cw-stat-sub">
            {finished.length
              ? `${passed} of ${finished.length} completed runs`
              : 'No completed runs yet'}
          </div>
        </div>

        <div className="cw-stat-card">
          <div className="cw-stat-label">
            <span>Published tests</span>
            <FlaskConical size={14} />
          </div>
          <div className="cw-stat-value">{loading ? '—' : tests.length}</div>
          <div className="cw-stat-sub">{suites.length} suites configured</div>
        </div>

        <div className="cw-stat-card">
          <div className="cw-stat-label">
            <span>Environments</span>
            <Globe2 size={14} />
          </div>
          <div className="cw-stat-value">{loading ? '—' : envs.length}</div>
          <div className="cw-stat-sub">{activeRuns} active runs now</div>
        </div>

        <div className="cw-stat-card">
          <div className="cw-stat-label">
            <span>CI/CD integrations</span>
            <GitBranch size={14} />
          </div>
          <div className="cw-stat-value">{loading ? '—' : integrations.length}</div>
          <div className="cw-stat-sub">
            {integrations.filter((i) => i.enabled).length} enabled (GitHub / ADO)
          </div>
        </div>
      </div>

      <div className="cw-section">
        <div className="cw-section-head">
          <h2>Recent runs</h2>
          <button type="button" onClick={() => onNavigate('runs')}>
            All runs <ArrowRight size={14} />
          </button>
        </div>
        {!runs.length && !loading ? (
          <div className="cw-empty">
            <Layers size={24} />
            <h3>No runs yet</h3>
            <p>Publish a test from Vesper Desktop or launch a run against a cloud environment.</p>
            <button type="button" className="primary" onClick={() => onNavigate('runs')}>
              <Play size={14} /> Start your first run
            </button>
          </div>
        ) : (
          <div className="cw-card">
            <table className="cw-table">
              <thead>
                <tr>
                  <th>Status</th>
                  <th>Scope</th>
                  <th>Environment</th>
                  <th>Started</th>
                </tr>
              </thead>
              <tbody>
                {runs.slice(0, 8).map((r) => (
                  <tr key={r.id} className="clickable" onClick={() => onOpenRun(r.id)}>
                    <td>
                      <StateBadge state={r.status} />
                    </td>
                    <td>
                      <strong>
                        {r.scope.kind === 'suite'
                          ? 'Suite: ' + r.scope.name
                          : r.tests.join(', ') || r.id.slice(0, 8)}
                      </strong>
                      {r.source && <RunSource source={r.source} />}
                    </td>
                    <td>{r.environmentName ?? r.baseUrl ?? '—'}</td>
                    <td style={{ color: 'var(--ink-muted)' }}>{date(r.created)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="cw-section">
        <div className="cw-section-head">
          <h2>Connected repositories</h2>
          <button type="button" onClick={() => onNavigate('integrations')}>
            Manage integrations <ArrowRight size={14} />
          </button>
        </div>
        {!integrations.length && !loading ? (
          <div className="cw-empty">
            <GitBranch size={24} />
            <h3>Connect GitHub or Azure DevOps</h3>
            <p>
              Automatically trigger browser tests on pushes and pull requests, and post commit
              statuses and PR summaries back to your repository.
            </p>
            <button type="button" className="primary" onClick={() => onNavigate('integrations')}>
              Add integration
            </button>
          </div>
        ) : (
          <div className="cw-card">
            <table className="cw-table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Provider</th>
                  <th>Repository</th>
                  <th>Last event</th>
                </tr>
              </thead>
              <tbody>
                {integrations.map((item) => {
                  const repo =
                    item.provider === 'github'
                      ? `${(item.config as any).owner}/${(item.config as any).repo}`
                      : `${(item.config as any).organization}/${(item.config as any).project}/${(item.config as any).repository}`
                  return (
                    <tr
                      key={item.id}
                      className="clickable"
                      onClick={() => onNavigate('integrations')}
                    >
                      <td>
                        <strong>{item.name}</strong>
                      </td>
                      <td>
                        <span
                          className={'cw-badge ' + (item.provider === 'github' ? 'github' : 'ado')}
                        >
                          {item.provider === 'github' ? 'GitHub' : 'Azure DevOps'}
                        </span>
                      </td>
                      <td>
                        <code>{repo}</code>
                      </td>
                      <td>
                        {item.lastStatus ? (
                          <span className={'cw-badge ' + item.lastStatus}>
                            {item.lastStatus}
                            {item.lastEventAt ? ' · ' + date(item.lastEventAt) : ''}
                          </span>
                        ) : (
                          <span style={{ color: 'var(--ink-muted)' }}>Waiting for events</span>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  )
}
