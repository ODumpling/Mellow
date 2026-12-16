import { useEffect, useState } from 'react'
import {
  Check,
  Copy,
  KeyRound,
  Lock,
  Plus,
  Server,
  Trash2,
  Unlock,
  UserPlus,
  Users,
  X,
} from 'lucide-react'
import {
  atLeast,
  roles,
  type CloudMember,
  type Role,
  type WorkerToken,
} from '../cloud.ts'
import type { ApiTokenInfo, AuthConfig } from '../integrations.ts'
import { date } from '../ui.tsx'
import type { CloudApiFn } from './api.ts'

export function TeamAccessPage({
  api,
  role,
  currentUserId,
}: {
  api: CloudApiFn
  role: Role
  currentUserId: string
}) {
  const isAdmin = atLeast(role, 'admin')
  const [tab, setTab] = useState<'members' | 'tokens' | 'workers'>(
    isAdmin ? 'members' : 'tokens',
  )
  const [members, setMembers] = useState<CloudMember[]>([])
  const [tokens, setTokens] = useState<ApiTokenInfo[]>([])
  const [workerTokens, setWorkerTokens] = useState<WorkerToken[]>([])
  const [authConfig, setAuthConfig] = useState<AuthConfig | null>(null)
  const [invite, setInvite] = useState({
    email: '',
    name: '',
    role: 'tester' as Role,
    password: '',
  })
  const [tokenName, setTokenName] = useState('')
  const [workerForm, setWorkerForm] = useState({ pool: 'onprem', name: 'Office runner' })
  const [oneTime, setOneTime] = useState<{ title: string; value: string; hint?: string } | null>(
    null,
  )
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState('')
  const [note, setNote] = useState('')

  async function load() {
    const t = await api<ApiTokenInfo[]>('tokens')
    setTokens(t)
    if (isAdmin) {
      const [m, w, cfg] = await Promise.all([
        api<CloudMember[]>('members'),
        api<WorkerToken[]>('worker-tokens'),
        api<AuthConfig>('admin/settings'),
      ])
      setMembers(m)
      setWorkerTokens(w)
      setAuthConfig(cfg)
    }
  }

  useEffect(() => {
    load().catch((e) => setError((e as Error).message))
  }, [api, isAdmin])

  function copy(val: string) {
    navigator.clipboard?.writeText(val).catch(() => {})
    setCopied(true)
    setTimeout(() => setCopied(false), 1800)
  }

  async function toggleRegistration() {
    if (!authConfig || authConfig.lockedByEnv) return
    setError('')
    setNote('')
    try {
      const next = await api<AuthConfig>(
        'admin/settings',
        { allowRegistration: !authConfig.allowRegistration },
        'PUT',
      )
      setAuthConfig(next)
      setNote(
        next.allowRegistration
          ? 'Public self-registration is now enabled.'
          : 'Public self-registration is now disabled. Only admins can create new accounts.',
      )
    } catch (err) {
      setError((err as Error).message)
    }
  }

  async function addMember(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    setNote('')
    try {
      const res = await api<{ member: CloudMember; password?: string; created?: boolean }>(
        'members',
        {
          email: invite.email,
          role: invite.role,
          ...(invite.name.trim() ? { name: invite.name.trim() } : {}),
          ...(invite.password ? { password: invite.password } : {}),
        },
      )
      const usedCustomPassword = Boolean(invite.password)
      setInvite({ email: '', name: '', role: 'tester', password: '' })
      if (res.password) {
        setOneTime({
          title: `Generated sign-in password for ${res.member.email} (shown once)`,
          value: res.password,
          hint: 'Share this password securely. The user can change it in Settings after signing in.',
        })
      } else if (res.created && usedCustomPassword) {
        setNote(`Created account for ${res.member.email} as ${res.member.role}.`)
      } else {
        setNote(`Updated ${res.member.email} to ${res.member.role}`)
      }
      await load()
    } catch (err) {
      setError((err as Error).message)
    }
  }

  async function updateRole(userId: string, nextRole: Role) {
    setError('')
    try {
      await api(`members/${userId}`, { role: nextRole }, 'PUT')
      setNote('Updated member role')
      await load()
    } catch (err) {
      setError((err as Error).message)
    }
  }

  async function removeMember(m: CloudMember) {
    if (!confirm(`Remove ${m.email ?? m.name} from this project?`)) return
    setError('')
    try {
      await api(`members/${m.userId}`, undefined, 'DELETE')
      setNote(`Removed ${m.email ?? m.name}`)
      await load()
    } catch (err) {
      setError((err as Error).message)
    }
  }

  async function createToken(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    try {
      const created = await api<ApiTokenInfo & { token: string }>('tokens', {
        name: tokenName.trim(),
      })
      setTokenName('')
      setOneTime({
        title: `New API token "${created.name}" (shown once)`,
        value: created.token,
        hint: 'Use this token in GitHub Actions (MELLOW_API_TOKEN), Azure Pipelines, or Vesper Desktop.',
      })
      await load()
    } catch (err) {
      setError((err as Error).message)
    }
  }

  async function revokeToken(t: ApiTokenInfo) {
    if (!confirm(`Revoke API token "${t.name}" (${t.prefix}…)?`)) return
    setError('')
    try {
      await api(`tokens/${t.id}`, undefined, 'DELETE')
      setNote(`Revoked "${t.name}"`)
      await load()
    } catch (err) {
      setError((err as Error).message)
    }
  }

  async function createWorker(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    try {
      const created = await api<WorkerToken & { token: string }>('worker-tokens', {
        pool: workerForm.pool.trim(),
        name: workerForm.name.trim(),
      })
      setOneTime({
        title: `Worker token for pool "${created.pool}" (shown once)`,
        value: created.token,
        hint: `Start a worker with: MELLOW_API_URL=${window.location.origin} MELLOW_WORKER_TOKEN=${created.token} npm run worker:remote`,
      })
      await load()
    } catch (err) {
      setError((err as Error).message)
    }
  }

  async function revokeWorker(w: WorkerToken) {
    if (!confirm(`Revoke worker token "${w.name}" for pool "${w.pool}"?`)) return
    setError('')
    try {
      await api(`worker-tokens/${w.id}`, undefined, 'DELETE')
      setNote(`Revoked worker token "${w.name}"`)
      await load()
    } catch (err) {
      setError((err as Error).message)
    }
  }

  return (
    <div>
      <div className="cw-page-header">
        <div>
          <h1>Team &amp; Access</h1>
          <p>Manage project members, personal &amp; CI API tokens, and private worker pools.</p>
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

      {oneTime && (
        <div className="cw-secret-box">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <strong>{oneTime.title}</strong>
            <button type="button" onClick={() => setOneTime(null)}>
              <X size={14} />
            </button>
          </div>
          <div className="cw-secret-row">
            <code>{oneTime.value}</code>
            <button type="button" onClick={() => copy(oneTime.value)}>
              {copied ? <Check size={14} /> : <Copy size={14} />}
            </button>
          </div>
          {oneTime.hint && <small>{oneTime.hint}</small>}
        </div>
      )}

      <div className="cw-tabs" style={{ maxWidth: 460 }}>
        {isAdmin && (
          <button
            type="button"
            className={'cw-tab' + (tab === 'members' ? ' active' : '')}
            onClick={() => setTab('members')}
          >
            Members ({members.length})
          </button>
        )}
        <button
          type="button"
          className={'cw-tab' + (tab === 'tokens' ? ' active' : '')}
          onClick={() => setTab('tokens')}
        >
          API Tokens ({tokens.filter((t) => !t.revoked).length})
        </button>
        {isAdmin && (
          <button
            type="button"
            className={'cw-tab' + (tab === 'workers' ? ' active' : '')}
            onClick={() => setTab('workers')}
          >
            Worker Pools ({workerTokens.filter((w) => !w.revoked).length})
          </button>
        )}
      </div>

      {tab === 'members' && isAdmin && (
        <>
          {authConfig && (
            <div
              className="cw-card"
              style={{
                padding: '14px 16px',
                marginBottom: 16,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 14,
                flexWrap: 'wrap',
              }}
            >
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <strong>Public self-registration</strong>
                  <span className={'cw-badge ' + (authConfig.allowRegistration ? 'ok' : 'ignored')}>
                    {authConfig.allowRegistration ? 'Open' : 'Disabled'}
                  </span>
                </div>
                <div style={{ fontSize: 12.5, color: 'var(--ink-muted)', marginTop: 3 }}>
                  {authConfig.lockedByEnv
                    ? 'Locked off by CLOUD_ALLOW_SIGNUP=0 on the server.'
                    : authConfig.allowRegistration
                      ? 'Anyone who can reach this server can create an account from the login page.'
                      : 'Sign-up is hidden on the login page. Only admins can create new accounts below.'}
                </div>
              </div>
              {!authConfig.lockedByEnv && (
                <button
                  type="button"
                  className={authConfig.allowRegistration ? 'danger' : 'primary'}
                  onClick={toggleRegistration}
                >
                  {authConfig.allowRegistration ? <Lock size={14} /> : <Unlock size={14} />}
                  {authConfig.allowRegistration ? 'Disable registration' : 'Enable registration'}
                </button>
              )}
            </div>
          )}

          <form
            onSubmit={addMember}
            className="cw-card"
            style={{ padding: 16, marginBottom: 18 }}
          >
            <div style={{ fontWeight: 600, fontSize: 13.5, marginBottom: 10 }}>
              Create account or add existing user
            </div>
            <div
              className="cw-form-grid"
              style={{ gridTemplateColumns: '1.1fr 0.9fr 1.1fr 125px auto', alignItems: 'end' }}
            >
              <div className="cw-field" style={{ marginBottom: 0 }}>
                <label>Email</label>
                <input
                  type="email"
                  required
                  placeholder="teammate@company.com"
                  value={invite.email}
                  onChange={(e) => setInvite({ ...invite, email: e.target.value })}
                />
              </div>
              <div className="cw-field" style={{ marginBottom: 0 }}>
                <label>Name (optional)</label>
                <input
                  placeholder="Grace Hopper"
                  value={invite.name}
                  onChange={(e) => setInvite({ ...invite, name: e.target.value })}
                />
              </div>
              <div className="cw-field" style={{ marginBottom: 0 }}>
                <label>Initial password (optional)</label>
                <input
                  type="password"
                  minLength={12}
                  autoComplete="new-password"
                  placeholder="Leave blank to auto-generate"
                  value={invite.password}
                  onChange={(e) => setInvite({ ...invite, password: e.target.value })}
                />
              </div>
              <div className="cw-field" style={{ marginBottom: 0 }}>
                <label>Role</label>
                <select
                  value={invite.role}
                  onChange={(e) => setInvite({ ...invite, role: e.target.value as Role })}
                >
                  {roles.map((r) => (
                    <option key={r} value={r}>
                      {r}
                    </option>
                  ))}
                </select>
              </div>
              <button className="primary">
                <UserPlus size={14} /> Create / Add
              </button>
            </div>
          </form>

          <div className="cw-card">
            <table className="cw-table">
              <thead>
                <tr>
                  <th>Member</th>
                  <th>Role</th>
                  <th>Added</th>
                  <th style={{ textAlign: 'right' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {members.map((m) => (
                  <tr key={m.userId}>
                    <td>
                      <strong>{m.name}</strong>
                      {m.userId === currentUserId && (
                        <span className="cw-badge" style={{ marginLeft: 6 }}>
                          You
                        </span>
                      )}
                      <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
                        {m.email ?? 'Token-only owner'}
                      </div>
                    </td>
                    <td>
                      <select
                        value={m.role}
                        onChange={(e) => updateRole(m.userId, e.target.value as Role)}
                      >
                        {roles.map((r) => (
                          <option key={r} value={r}>
                            {r}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td style={{ color: 'var(--ink-muted)' }}>{date(m.added)}</td>
                    <td style={{ textAlign: 'right' }}>
                      <button
                        type="button"
                        className="danger"
                        onClick={() => removeMember(m)}
                        title="Remove member"
                      >
                        <Trash2 size={14} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {tab === 'tokens' && (
        <>
          <form
            onSubmit={createToken}
            className="cw-card"
            style={{ padding: 16, marginBottom: 18, display: 'flex', gap: 10, alignItems: 'end' }}
          >
            <div className="cw-field" style={{ flex: 1, marginBottom: 0 }}>
              <label>New API token name</label>
              <input
                required
                placeholder="GitHub Actions CI / Azure Pipelines / Mellow Desktop"
                value={tokenName}
                onChange={(e) => setTokenName(e.target.value)}
              />
            </div>
            <button className="primary">
              <Plus size={14} /> Create token
            </button>
          </form>

          {!tokens.length ? (
            <div className="cw-empty">
              <KeyRound size={24} />
              <h3>No API tokens</h3>
              <p>Create an API token for CI/CD workflows or Mellow Desktop.</p>
            </div>
          ) : (
            <div className="cw-card">
              <table className="cw-table">
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Prefix</th>
                    <th>Status</th>
                    <th>Last used</th>
                    <th style={{ textAlign: 'right' }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {tokens.map((t) => (
                    <tr key={t.id}>
                      <td>
                        <strong>{t.name}</strong>
                      </td>
                      <td>
                        <code>{t.prefix}…</code>
                      </td>
                      <td>
                        <span className={'cw-badge ' + (t.revoked ? 'failed' : 'ok')}>
                          {t.revoked ? 'Revoked' : 'Active'}
                        </span>
                      </td>
                      <td style={{ color: 'var(--ink-muted)' }}>
                        {t.lastUsed ? date(t.lastUsed) : 'Never'}
                      </td>
                      <td style={{ textAlign: 'right' }}>
                        {!t.revoked && (
                          <button type="button" className="danger" onClick={() => revokeToken(t)}>
                            Revoke
                          </button>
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

      {tab === 'workers' && isAdmin && (
        <>
          <form
            onSubmit={createWorker}
            className="cw-card"
            style={{ padding: 16, marginBottom: 18 }}
          >
            <div
              className="cw-form-grid"
              style={{ gridTemplateColumns: '1fr 1fr auto', alignItems: 'end' }}
            >
              <div className="cw-field" style={{ marginBottom: 0 }}>
                <label>Worker pool name</label>
                <input
                  required
                  placeholder="onprem"
                  value={workerForm.pool}
                  onChange={(e) => setWorkerForm({ ...workerForm, pool: e.target.value })}
                />
              </div>
              <div className="cw-field" style={{ marginBottom: 0 }}>
                <label>Token label</label>
                <input
                  required
                  placeholder="EU Office Runner"
                  value={workerForm.name}
                  onChange={(e) => setWorkerForm({ ...workerForm, name: e.target.value })}
                />
              </div>
              <button className="primary">
                <Server size={14} /> Create worker token
              </button>
            </div>
          </form>

          {!workerTokens.length ? (
            <div className="cw-empty">
              <Users size={24} />
              <h3>No customer worker tokens</h3>
              <p>
                Create a worker token to run tests on private networks with{' '}
                <code>npm run worker:remote</code>.
              </p>
            </div>
          ) : (
            <div className="cw-card">
              <table className="cw-table">
                <thead>
                  <tr>
                    <th>Label</th>
                    <th>Pool</th>
                    <th>Prefix</th>
                    <th>Status</th>
                    <th>Last used</th>
                    <th style={{ textAlign: 'right' }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {workerTokens.map((w) => (
                    <tr key={w.id}>
                      <td>
                        <strong>{w.name}</strong>
                      </td>
                      <td>
                        <code>{w.pool}</code>
                      </td>
                      <td>
                        <code>{w.prefix}…</code>
                      </td>
                      <td>
                        <span className={'cw-badge ' + (w.revoked ? 'failed' : 'ok')}>
                          {w.revoked ? 'Revoked' : 'Active'}
                        </span>
                      </td>
                      <td style={{ color: 'var(--ink-muted)' }}>
                        {w.lastUsed ? date(w.lastUsed) : 'Never'}
                      </td>
                      <td style={{ textAlign: 'right' }}>
                        {!w.revoked && (
                          <button type="button" className="danger" onClick={() => revokeWorker(w)}>
                            Revoke
                          </button>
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
    </div>
  )
}
