import { useEffect, useState } from 'react'
import {
  Check,
  Code2,
  Copy,
  GitBranch,
  History,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Trash2,
  Wifi,
  X,
} from 'lucide-react'
import {
  atLeast,
  type CloudEnvironment,
  type CloudTest,
  type Role,
  type Suite,
} from '../cloud.ts'
import {
  azureDevOpsTriggerEvents,
  githubTriggerEvents,
  type AzureDevOpsConfig,
  type ConnectionTestResult,
  type GitHubConfig,
  type Integration,
  type IntegrationCreated,
  type IntegrationDelivery,
  type IntegrationProvider,
  type PipelineSnippet,
} from '../integrations.ts'
import { date } from '../ui.tsx'
import type { CloudApiFn } from './api.ts'

type FormState = {
  id?: string
  provider: IntegrationProvider
  name: string
  enabled: boolean
  token: string
  // GitHub
  owner: string
  repo: string
  ghApiBaseUrl: string
  ghTriggers: string[]
  createIssueOnFailure: boolean
  // Azure DevOps
  organization: string
  adoProject: string
  repository: string
  adoApiBaseUrl: string
  adoTriggers: string[]
  publishTestResults: boolean
  createWorkItemOnFailure: boolean
  // Shared
  defaultBranch: string
  targetKind: 'suite' | 'test'
  suiteId: string
  testId: string
  environmentId: string
  branchesText: string
  postCommitStatus: boolean
  commentOnPr: boolean
}

function emptyForm(provider: IntegrationProvider): FormState {
  return {
    provider,
    name: provider === 'github' ? 'GitHub CI' : 'Azure DevOps CI',
    enabled: true,
    token: '',
    owner: '',
    repo: '',
    ghApiBaseUrl: 'https://api.github.com',
    ghTriggers: ['push', 'pull_request'],
    createIssueOnFailure: false,
    organization: '',
    adoProject: '',
    repository: '',
    adoApiBaseUrl: 'https://dev.azure.com',
    adoTriggers: ['git.push', 'git.pullrequest.created', 'git.pullrequest.updated'],
    publishTestResults: true,
    createWorkItemOnFailure: false,
    defaultBranch: 'main',
    targetKind: 'suite',
    suiteId: '',
    testId: '',
    environmentId: '',
    branchesText: 'main',
    postCommitStatus: true,
    commentOnPr: true,
  }
}

function integrationToForm(item: Integration): FormState {
  const base = emptyForm(item.provider)
  const cfg = item.config
  base.id = item.id
  base.name = item.name
  base.enabled = item.enabled
  base.defaultBranch = cfg.defaultBranch || 'main'
  base.targetKind = cfg.suiteId ? 'suite' : 'test'
  base.suiteId = cfg.suiteId ?? ''
  base.testId = cfg.testId ?? ''
  base.environmentId = cfg.environmentId ?? ''
  base.branchesText = (cfg.branches || []).join(', ')
  base.postCommitStatus = cfg.postCommitStatus
  base.commentOnPr = cfg.commentOnPr
  if (item.provider === 'github') {
    const g = cfg as GitHubConfig
    base.owner = g.owner
    base.repo = g.repo
    base.ghApiBaseUrl = g.apiBaseUrl
    base.ghTriggers = [...g.triggerOn]
    base.createIssueOnFailure = g.createIssueOnFailure
  } else {
    const a = cfg as AzureDevOpsConfig
    base.organization = a.organization
    base.adoProject = a.project
    base.repository = a.repository
    base.adoApiBaseUrl = a.apiBaseUrl
    base.adoTriggers = [...a.triggerOn]
    base.publishTestResults = a.publishTestResults
    base.createWorkItemOnFailure = a.createWorkItemOnFailure
  }
  return base
}

function formToPayload(f: FormState) {
  const branches = f.branchesText
    .split(/[,\n]+/)
    .map((s) => s.trim())
    .filter(Boolean)
  const shared = {
    defaultBranch: f.defaultBranch.trim() || 'main',
    suiteId: f.targetKind === 'suite' && f.suiteId ? f.suiteId : null,
    testId: f.targetKind === 'test' && f.testId ? f.testId : null,
    environmentId: f.environmentId || null,
    branches,
    postCommitStatus: f.postCommitStatus,
    commentOnPr: f.commentOnPr,
  }
  const tokenPart = f.token.trim() ? { token: f.token.trim() } : {}
  if (f.provider === 'github') {
    return {
      provider: 'github' as const,
      name: f.name.trim(),
      enabled: f.enabled,
      ...tokenPart,
      config: {
        ...shared,
        owner: f.owner.trim(),
        repo: f.repo.trim(),
        apiBaseUrl: f.ghApiBaseUrl.trim() || 'https://api.github.com',
        triggerOn: f.ghTriggers,
        createIssueOnFailure: f.createIssueOnFailure,
      },
    }
  }
  return {
    provider: 'azure_devops' as const,
    name: f.name.trim(),
    enabled: f.enabled,
    ...tokenPart,
    config: {
      ...shared,
      organization: f.organization.trim(),
      project: f.adoProject.trim(),
      repository: f.repository.trim(),
      apiBaseUrl: f.adoApiBaseUrl.trim() || 'https://dev.azure.com',
      triggerOn: f.adoTriggers,
      publishTestResults: f.publishTestResults,
      createWorkItemOnFailure: f.createWorkItemOnFailure,
    },
  }
}

export function IntegrationsPage({
  api,
  role,
  onOpenRun,
}: {
  api: CloudApiFn
  role: Role
  onOpenRun: (runId: string) => void
}) {
  const isAdmin = atLeast(role, 'admin')
  const isTester = atLeast(role, 'tester')

  const [integrations, setIntegrations] = useState<Integration[]>([])
  const [suites, setSuites] = useState<Suite[]>([])
  const [tests, setTests] = useState<CloudTest[]>([])
  const [envs, setEnvs] = useState<CloudEnvironment[]>([])
  const [form, setForm] = useState<FormState | null>(null)
  const [secretBanner, setSecretBanner] = useState<{
    name: string
    provider: IntegrationProvider
    webhookUrl: string
    secret: string
  } | null>(null)
  const [pipeline, setPipeline] = useState<PipelineSnippet | null>(null)
  const [deliveriesModal, setDeliveriesModal] = useState<{
    integration: Integration
    items: IntegrationDelivery[]
  } | null>(null)
  const [copied, setCopied] = useState('')
  const [busyId, setBusyId] = useState('')
  const [error, setError] = useState('')
  const [note, setNote] = useState('')

  async function load() {
    const [list, s, t, e] = await Promise.all([
      api<Integration[]>('integrations'),
      api<Suite[]>('suites'),
      api<CloudTest[]>('tests'),
      api<CloudEnvironment[]>('environments'),
    ])
    setIntegrations(list)
    setSuites(s)
    setTests(t)
    setEnvs(e)
  }

  useEffect(() => {
    load().catch((e) => setError((e as Error).message))
  }, [api])

  function copyText(text: string, key: string) {
    navigator.clipboard?.writeText(text).catch(() => {})
    setCopied(key)
    setTimeout(() => setCopied((k) => (k === key ? '' : k)), 1800)
  }

  async function saveForm(e: React.FormEvent) {
    e.preventDefault()
    if (!form) return
    setError('')
    try {
      const payload = formToPayload(form)
      if (form.id) {
        await api<Integration>(`integrations/${form.id}`, payload, 'PUT')
        setNote(`Updated "${payload.name}"`)
      } else {
        const created = await api<IntegrationCreated>('integrations', payload, 'POST')
        setSecretBanner({
          name: created.name,
          provider: created.provider,
          webhookUrl: created.webhookUrl,
          secret: created.webhookSecret,
        })
        setNote(`Created "${created.name}". Copy the webhook secret below — it is shown once.`)
      }
      setForm(null)
      await load()
    } catch (err) {
      setError((err as Error).message)
    }
  }

  async function remove(item: Integration) {
    if (!confirm(`Delete integration "${item.name}"? Webhooks to it will stop working.`)) return
    setError('')
    try {
      await api(`integrations/${item.id}`, undefined, 'DELETE')
      setNote(`Deleted "${item.name}"`)
      await load()
    } catch (err) {
      setError((err as Error).message)
    }
  }

  async function rotateSecret(item: Integration) {
    if (!confirm(`Rotate webhook secret for "${item.name}"? Existing hooks must be updated.`))
      return
    setError('')
    try {
      const updated = await api<IntegrationCreated>(`integrations/${item.id}/rotate-secret`, {})
      setSecretBanner({
        name: updated.name,
        provider: updated.provider,
        webhookUrl: updated.webhookUrl,
        secret: updated.webhookSecret,
      })
      await load()
    } catch (err) {
      setError((err as Error).message)
    }
  }

  async function testConnection(item: Integration) {
    setError('')
    setNote('')
    setBusyId(item.id)
    try {
      const res = await api<ConnectionTestResult>(`integrations/${item.id}/test`, {})
      if (res.ok) setNote(res.message)
      else setError(res.message)
      await load()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusyId('')
    }
  }

  async function triggerRun(item: Integration) {
    setError('')
    setNote('')
    setBusyId(item.id)
    try {
      const run = await api<{ id: string }>(`integrations/${item.id}/trigger`, {})
      setNote(`Triggered run ${run.id.slice(0, 8)} via "${item.name}"`)
      await load()
      onOpenRun(run.id)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusyId('')
    }
  }

  async function openPipeline(item: Integration) {
    setError('')
    try {
      const snippet = await api<PipelineSnippet>(`integrations/${item.id}/pipeline`)
      setPipeline(snippet)
    } catch (err) {
      setError((err as Error).message)
    }
  }

  async function openDeliveries(item: Integration) {
    setError('')
    try {
      const items = await api<IntegrationDelivery[]>(`integrations/${item.id}/deliveries?limit=50`)
      setDeliveriesModal({ integration: item, items })
    } catch (err) {
      setError((err as Error).message)
    }
  }

  function toggleTrigger(list: string[], value: string): string[] {
    return list.includes(value) ? list.filter((x) => x !== value) : [...list, value]
  }

  return (
    <div>
      <div className="cw-page-header">
        <div>
          <h1>Integrations</h1>
          <p>
            Connect GitHub repositories and Azure DevOps projects for webhook triggers, commit
            statuses, PR comments, and CI/CD pipelines.
          </p>
        </div>
        {isAdmin && (
          <div className="cw-actions">
            <button type="button" className="primary" onClick={() => setForm(emptyForm('github'))}>
              <Plus size={15} /> Connect GitHub
            </button>
            <button
              type="button"
              className="primary"
              onClick={() => setForm(emptyForm('azure_devops'))}
            >
              <Plus size={15} /> Connect Azure DevOps
            </button>
          </div>
        )}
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

      {secretBanner && (
        <div className="cw-secret-box">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <strong>Webhook credentials for “{secretBanner.name}” (shown once)</strong>
            <button type="button" onClick={() => setSecretBanner(null)}>
              <X size={14} />
            </button>
          </div>
          <div className="cw-secret-row">
            <span style={{ fontSize: 12, minWidth: 96 }}>Webhook URL:</span>
            <code>{secretBanner.webhookUrl}</code>
            <button
              type="button"
              onClick={() => copyText(secretBanner.webhookUrl, 'banner-url')}
            >
              {copied === 'banner-url' ? <Check size={14} /> : <Copy size={14} />}
            </button>
          </div>
          <div className="cw-secret-row">
            <span style={{ fontSize: 12, minWidth: 96 }}>Webhook Secret:</span>
            <code>{secretBanner.secret}</code>
            <button type="button" onClick={() => copyText(secretBanner.secret, 'banner-sec')}>
              {copied === 'banner-sec' ? <Check size={14} /> : <Copy size={14} />}
            </button>
          </div>
          <small>
            {secretBanner.provider === 'github'
              ? 'In GitHub → Settings → Webhooks → Add webhook: set Content type to application/json, paste the Payload URL and Secret.'
              : 'In Azure DevOps → Project Settings → Service hooks → Web Hooks: paste the URL and set Basic auth password (or X-Mellow-Webhook-Secret header) to this secret.'}
          </small>
        </div>
      )}

      {!integrations.length ? (
        <div className="cw-empty">
          <GitBranch size={28} />
          <h3>No integrations connected</h3>
          <p>
            Wire Mellow Cloud to GitHub or Azure DevOps to run browser tests automatically on every
            push and pull request.
          </p>
          {isAdmin && (
            <div className="cw-actions" style={{ justifyContent: 'center' }}>
              <button
                type="button"
                className="primary"
                onClick={() => setForm(emptyForm('github'))}
              >
                <Plus size={14} /> Connect GitHub
              </button>
              <button type="button" onClick={() => setForm(emptyForm('azure_devops'))}>
                <Plus size={14} /> Connect Azure DevOps
              </button>
            </div>
          )}
        </div>
      ) : (
        <div className="cw-int-grid">
          {integrations.map((item) => {
            const isGh = item.provider === 'github'
            const repoLabel = isGh
              ? `${(item.config as GitHubConfig).owner}/${(item.config as GitHubConfig).repo}`
              : `${(item.config as AzureDevOpsConfig).organization}/${(item.config as AzureDevOpsConfig).project}/${(item.config as AzureDevOpsConfig).repository}`
            const suiteName = suites.find((s) => s.id === item.config.suiteId)?.name
            const testName = tests.find((t) => t.id === item.config.testId)?.name
            const envName = envs.find((e) => e.id === item.config.environmentId)?.name
            const busy = busyId === item.id

            return (
              <div key={item.id} className="cw-int-card">
                <div className="cw-int-top">
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span className={'cw-badge ' + (isGh ? 'github' : 'ado')}>
                        {isGh ? 'GitHub' : 'Azure DevOps'}
                      </span>
                      <span className={'cw-badge ' + (item.enabled ? 'ok' : 'ignored')}>
                        {item.enabled ? 'Active' : 'Paused'}
                      </span>
                    </div>
                    <h3 className="cw-int-title" style={{ marginTop: 8 }}>
                      {item.name}
                    </h3>
                    <div className="cw-int-repo">{repoLabel}</div>
                  </div>
                  {isAdmin && (
                    <div className="cw-actions">
                      <button
                        type="button"
                        onClick={() => setForm(integrationToForm(item))}
                        title="Edit integration"
                      >
                        <Pencil size={14} />
                      </button>
                      <button
                        type="button"
                        className="danger"
                        onClick={() => remove(item)}
                        title="Delete integration"
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  )}
                </div>

                <div className="cw-int-meta">
                  <span>
                    Target: <strong>{suiteName ?? testName ?? 'Not set'}</strong>
                  </span>
                  <span>·</span>
                  <span>
                    Env: <strong>{envName ?? 'Not set'}</strong>
                  </span>
                  <span>·</span>
                  <span>
                    Token: <code>{item.tokenHint ?? 'None'}</code>
                  </span>
                </div>

                <div className="cw-webhook-box">
                  <code title={item.webhookUrl}>{item.webhookUrl}</code>
                  <button
                    type="button"
                    onClick={() => copyText(item.webhookUrl, 'url-' + item.id)}
                    title="Copy webhook URL"
                  >
                    {copied === 'url-' + item.id ? <Check size={13} /> : <Copy size={13} />}
                  </button>
                </div>

                <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
                  {item.lastEventAt ? (
                    <>
                      Last event:{' '}
                      <span className={'cw-badge ' + (item.lastStatus ?? '')}>
                        {item.lastStatus}
                      </span>{' '}
                      {date(item.lastEventAt)}
                      {item.lastError && (
                        <div style={{ color: 'var(--badge-rose-ink)', marginTop: 4 }}>
                          {item.lastError}
                        </div>
                      )}
                    </>
                  ) : (
                    'No webhook or API deliveries yet.'
                  )}
                </div>

                <div className="cw-actions" style={{ marginTop: 'auto', paddingTop: 4 }}>
                  {isTester && (
                    <button
                      type="button"
                      className="primary"
                      disabled={busy}
                      onClick={() => triggerRun(item)}
                    >
                      <Play size={13} /> Trigger run
                    </button>
                  )}
                  {isAdmin && (
                    <button type="button" disabled={busy} onClick={() => testConnection(item)}>
                      <Wifi size={13} /> Test
                    </button>
                  )}
                  <button type="button" onClick={() => openPipeline(item)}>
                    <Code2 size={13} /> CI YAML
                  </button>
                  <button type="button" onClick={() => openDeliveries(item)}>
                    <History size={13} /> Deliveries
                  </button>
                  {isAdmin && (
                    <button
                      type="button"
                      onClick={() => rotateSecret(item)}
                      title="Rotate webhook secret"
                    >
                      <RefreshCw size={13} />
                    </button>
                  )}
                </div>
              </div>
            )
          })}
        </div>
      )}

      {/* Create / Edit Modal */}
      {form && (
        <div className="cw-modal-backdrop" onClick={() => setForm(null)}>
          <div className="cw-modal" onClick={(e) => e.stopPropagation()}>
            <div className="cw-modal-head">
              <h2>
                {form.id ? 'Edit ' : 'Connect '}
                {form.provider === 'github' ? 'GitHub' : 'Azure DevOps'}
              </h2>
              <button type="button" onClick={() => setForm(null)}>
                <X size={15} />
              </button>
            </div>
            <form onSubmit={saveForm}>
              <div className="cw-form-grid">
                <div className="cw-field">
                  <label>Integration name</label>
                  <input
                    required
                    value={form.name}
                    onChange={(e) => setForm({ ...form, name: e.target.value })}
                  />
                </div>
                <div className="cw-field">
                  <label>Default branch</label>
                  <input
                    required
                    value={form.defaultBranch}
                    onChange={(e) => setForm({ ...form, defaultBranch: e.target.value })}
                  />
                </div>
              </div>

              {form.provider === 'github' ? (
                <>
                  <div className="cw-form-grid">
                    <div className="cw-field">
                      <label>GitHub owner / organization</label>
                      <input
                        required
                        placeholder="acme-corp"
                        value={form.owner}
                        onChange={(e) => setForm({ ...form, owner: e.target.value })}
                      />
                    </div>
                    <div className="cw-field">
                      <label>Repository name</label>
                      <input
                        required
                        placeholder="web-app"
                        value={form.repo}
                        onChange={(e) => setForm({ ...form, repo: e.target.value })}
                      />
                    </div>
                  </div>
                  <div className="cw-field">
                    <label>GitHub API Base URL</label>
                    <input
                      type="url"
                      required
                      value={form.ghApiBaseUrl}
                      onChange={(e) => setForm({ ...form, ghApiBaseUrl: e.target.value })}
                    />
                    <small>
                      Default https://api.github.com (or https://github.company.com/api/v3 for
                      Enterprise Server).
                    </small>
                  </div>
                </>
              ) : (
                <>
                  <div className="cw-form-grid">
                    <div className="cw-field">
                      <label>Azure DevOps organization</label>
                      <input
                        required
                        placeholder="acme-org"
                        value={form.organization}
                        onChange={(e) => setForm({ ...form, organization: e.target.value })}
                      />
                    </div>
                    <div className="cw-field">
                      <label>Project name</label>
                      <input
                        required
                        placeholder="Storefront"
                        value={form.adoProject}
                        onChange={(e) => setForm({ ...form, adoProject: e.target.value })}
                      />
                    </div>
                  </div>
                  <div className="cw-form-grid">
                    <div className="cw-field">
                      <label>Git repository</label>
                      <input
                        required
                        placeholder="storefront-web"
                        value={form.repository}
                        onChange={(e) => setForm({ ...form, repository: e.target.value })}
                      />
                    </div>
                    <div className="cw-field">
                      <label>Azure DevOps API Base URL</label>
                      <input
                        type="url"
                        required
                        value={form.adoApiBaseUrl}
                        onChange={(e) => setForm({ ...form, adoApiBaseUrl: e.target.value })}
                      />
                    </div>
                  </div>
                </>
              )}

              <div className="cw-field">
                <label>
                  {form.provider === 'github'
                    ? 'GitHub Personal Access Token (PAT)'
                    : 'Azure DevOps Personal Access Token (PAT)'}
                </label>
                <input
                  type="password"
                  autoComplete="off"
                  placeholder={
                    form.id
                      ? 'Leave blank to keep existing token'
                      : form.provider === 'github'
                        ? 'ghp_… or github_pat_…'
                        : 'Azure DevOps PAT with Code (Status) & Test Management scopes'
                  }
                  value={form.token}
                  onChange={(e) => setForm({ ...form, token: e.target.value })}
                />
                <small>
                  Encrypted at rest with AES-256-GCM. Used for posting commit statuses, PR comments,
                  and test results.
                </small>
              </div>

              <div className="cw-form-grid">
                <div className="cw-field">
                  <label>Run target type</label>
                  <select
                    value={form.targetKind}
                    onChange={(e) =>
                      setForm({ ...form, targetKind: e.target.value as 'suite' | 'test' })
                    }
                  >
                    <option value="suite">Suite</option>
                    <option value="test">Single test</option>
                  </select>
                </div>
                <div className="cw-field">
                  <label>{form.targetKind === 'suite' ? 'Suite to run' : 'Test to run'}</label>
                  {form.targetKind === 'suite' ? (
                    <select
                      value={form.suiteId}
                      onChange={(e) => setForm({ ...form, suiteId: e.target.value })}
                    >
                      <option value="">Select a suite…</option>
                      {suites.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <select
                      value={form.testId}
                      onChange={(e) => setForm({ ...form, testId: e.target.value })}
                    >
                      <option value="">Select a test…</option>
                      {tests.map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.name}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              </div>

              <div className="cw-form-grid">
                <div className="cw-field">
                  <label>Target cloud environment</label>
                  <select
                    value={form.environmentId}
                    onChange={(e) => setForm({ ...form, environmentId: e.target.value })}
                  >
                    <option value="">Select an environment…</option>
                    {envs.map((env) => (
                      <option key={env.id} value={env.id}>
                        {env.name} ({env.baseUrl})
                      </option>
                    ))}
                  </select>
                </div>
                <div className="cw-field">
                  <label>Branch filter (comma-separated globs)</label>
                  <input
                    placeholder="main, release/* (empty = all branches)"
                    value={form.branchesText}
                    onChange={(e) => setForm({ ...form, branchesText: e.target.value })}
                  />
                </div>
              </div>

              <div className="cw-field">
                <label>Trigger events</label>
                <div className="cw-checks">
                  {(form.provider === 'github'
                    ? githubTriggerEvents
                    : azureDevOpsTriggerEvents
                  ).map((ev) => {
                    const list = form.provider === 'github' ? form.ghTriggers : form.adoTriggers
                    return (
                      <label key={ev} className="cw-check">
                        <input
                          type="checkbox"
                          checked={list.includes(ev)}
                          onChange={() =>
                            form.provider === 'github'
                              ? setForm({ ...form, ghTriggers: toggleTrigger(list, ev) })
                              : setForm({ ...form, adoTriggers: toggleTrigger(list, ev) })
                          }
                        />
                        <code>{ev}</code>
                      </label>
                    )
                  })}
                </div>
              </div>

              <div className="cw-field">
                <label>Outbound notifications</label>
                <div className="cw-checks">
                  <label className="cw-check">
                    <input
                      type="checkbox"
                      checked={form.postCommitStatus}
                      onChange={(e) => setForm({ ...form, postCommitStatus: e.target.checked })}
                    />
                    Post commit status
                  </label>
                  <label className="cw-check">
                    <input
                      type="checkbox"
                      checked={form.commentOnPr}
                      onChange={(e) => setForm({ ...form, commentOnPr: e.target.checked })}
                    />
                    Comment on pull requests
                  </label>
                  {form.provider === 'github' ? (
                    <label className="cw-check">
                      <input
                        type="checkbox"
                        checked={form.createIssueOnFailure}
                        onChange={(e) =>
                          setForm({ ...form, createIssueOnFailure: e.target.checked })
                        }
                      />
                      Open GitHub Issue on failure
                    </label>
                  ) : (
                    <>
                      <label className="cw-check">
                        <input
                          type="checkbox"
                          checked={form.publishTestResults}
                          onChange={(e) =>
                            setForm({ ...form, publishTestResults: e.target.checked })
                          }
                        />
                        Publish to Azure Test Plans
                      </label>
                      <label className="cw-check">
                        <input
                          type="checkbox"
                          checked={form.createWorkItemOnFailure}
                          onChange={(e) =>
                            setForm({ ...form, createWorkItemOnFailure: e.target.checked })
                          }
                        />
                        Create Azure Boards Bug on failure
                      </label>
                    </>
                  )}
                  <label className="cw-check">
                    <input
                      type="checkbox"
                      checked={form.enabled}
                      onChange={(e) => setForm({ ...form, enabled: e.target.checked })}
                    />
                    Enabled
                  </label>
                </div>
              </div>

              <div className="cw-actions" style={{ justifyContent: 'flex-end', marginTop: 12 }}>
                <button type="button" onClick={() => setForm(null)}>
                  Cancel
                </button>
                <button className="primary">{form.id ? 'Save changes' : 'Create integration'}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* CI/CD Pipeline YAML Modal */}
      {pipeline && (
        <div className="cw-modal-backdrop" onClick={() => setPipeline(null)}>
          <div className="cw-modal" onClick={(e) => e.stopPropagation()}>
            <div className="cw-modal-head">
              <h2>
                {pipeline.provider === 'github' ? 'GitHub Actions' : 'Azure Pipelines'} ·{' '}
                <code>{pipeline.filename}</code>
              </h2>
              <button type="button" onClick={() => setPipeline(null)}>
                <X size={15} />
              </button>
            </div>
            <div style={{ marginBottom: 12, display: 'flex', justifyContent: 'flex-end' }}>
              <button
                type="button"
                className="primary"
                onClick={() => copyText(pipeline.yaml, 'yaml')}
              >
                {copied === 'yaml' ? <Check size={14} /> : <Copy size={14} />}
                {copied === 'yaml' ? 'Copied YAML' : 'Copy YAML'}
              </button>
            </div>
            <pre className="cw-code">{pipeline.yaml}</pre>
            <ul style={{ fontSize: 12.5, color: 'var(--ink-secondary)', paddingLeft: 18 }}>
              {pipeline.notes.map((n, i) => (
                <li key={i} style={{ marginTop: 6 }}>
                  {n}
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}

      {/* Deliveries Modal */}
      {deliveriesModal && (
        <div className="cw-modal-backdrop" onClick={() => setDeliveriesModal(null)}>
          <div className="cw-modal" style={{ maxWidth: 760 }} onClick={(e) => e.stopPropagation()}>
            <div className="cw-modal-head">
              <h2>Deliveries · {deliveriesModal.integration.name}</h2>
              <button type="button" onClick={() => setDeliveriesModal(null)}>
                <X size={15} />
              </button>
            </div>
            {!deliveriesModal.items.length ? (
              <div className="cw-empty">
                <p>No deliveries logged yet.</p>
              </div>
            ) : (
              <div className="cw-card">
                <table className="cw-table">
                  <thead>
                    <tr>
                      <th>Direction</th>
                      <th>Event</th>
                      <th>Status</th>
                      <th>Summary</th>
                      <th>Time</th>
                    </tr>
                  </thead>
                  <tbody>
                    {deliveriesModal.items.map((d) => (
                      <tr key={d.id}>
                        <td>
                          <span className="cw-badge">{d.direction}</span>
                        </td>
                        <td>
                          <code>{d.eventType}</code>
                        </td>
                        <td>
                          <span className={'cw-badge ' + d.status}>{d.status}</span>
                        </td>
                        <td>
                          <div>{d.summary}</div>
                          {d.runId && (
                            <button
                              type="button"
                              style={{ marginTop: 4, fontSize: 11.5, padding: '2px 8px' }}
                              onClick={() => {
                                setDeliveriesModal(null)
                                onOpenRun(d.runId!)
                              }}
                            >
                              Open run {d.runId.slice(0, 8)}
                            </button>
                          )}
                        </td>
                        <td style={{ color: 'var(--ink-muted)', whiteSpace: 'nowrap' }}>
                          {date(d.created)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
