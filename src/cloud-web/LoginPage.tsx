import { useEffect, useState } from 'react'
import {
  GitBranch,
  KeyRound,
  Moon,
  Play,
  ShieldCheck,
  Sun,
  UserPlus,
} from 'lucide-react'
import type { CloudMe } from '../cloud.ts'
import type { AuthConfig } from '../integrations.ts'
import { CloudApiError, cloudRequest, type Session } from './api.ts'

type Mode = 'signin' | 'signup' | 'token'

export function LoginPage({
  onAuth,
  theme,
  onToggleTheme,
}: {
  onAuth: (session: Session) => void
  theme: 'light' | 'dark'
  onToggleTheme: () => void
}) {
  const [mode, setMode] = useState<Mode>('signin')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [name, setName] = useState('')
  const [projectName, setProjectName] = useState('')
  const [projectId, setProjectId] = useState('')
  const [choices, setChoices] = useState<{ id: string; name: string; role: string }[]>()
  const [apiToken, setApiToken] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [allowRegistration, setAllowRegistration] = useState(true)

  useEffect(() => {
    cloudRequest<AuthConfig>('auth-config')
      .then((cfg) => {
        setAllowRegistration(cfg.allowRegistration)
        if (!cfg.allowRegistration) setMode((m) => (m === 'signup' ? 'signin' : m))
      })
      .catch(() => {})
  }, [])

  async function submitSignIn(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    setBusy(true)
    try {
      const res = await cloudRequest<Session>('sign-in', {
        data: {
          email,
          password,
          ...(projectId ? { project: projectId } : {}),
        },
      })
      onAuth(res)
    } catch (err) {
      if (err instanceof CloudApiError && err.body?.projects?.length) {
        setChoices(err.body.projects)
      }
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  async function submitSignUp(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    setBusy(true)
    try {
      const res = await cloudRequest<Session>('sign-up', {
        data: { name, email, password, projectName },
      })
      onAuth(res)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  async function submitToken(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    setBusy(true)
    try {
      const trimmed = apiToken.trim()
      const me = await cloudRequest<CloudMe>('me', { token: trimmed })
      onAuth({ ...me, token: trimmed })
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="cw-auth-page">
      <aside className="cw-auth-hero">
        <div className="cw-brand">
          <span className="cw-brand-mark" aria-hidden="true">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none">
              <path
                d="M12 2.5C12.9 8.7 15.3 11.1 21.5 12C15.3 12.9 12.9 15.3 12 21.5C11.1 15.3 8.7 12.9 2.5 12C8.7 11.1 11.1 8.7 12 2.5Z"
                fill="currentColor"
              />
              <circle cx="12" cy="12" r="2.1" fill="var(--brand-core)" />
            </svg>
          </span>
          Vesper Cloud
        </div>

        <div className="cw-hero-body">
          <h1>Browser testing built for teams and CI/CD.</h1>
          <p>
            Run published browser tests across hosted or private worker pools, inspect every step
            and network request, and wire straight into GitHub and Azure DevOps.
          </p>
          <div className="cw-hero-features">
            <div className="cw-hero-feature">
              <GitBranch />
              <div>
                <strong>GitHub &amp; Azure DevOps native</strong>
                <span>
                  Trigger suites from pushes and pull requests, post commit statuses, PR summaries,
                  and Azure Test Plans results automatically.
                </span>
              </div>
            </div>
            <div className="cw-hero-feature">
              <Play />
              <div>
                <strong>Live streaming runs &amp; failure inspector</strong>
                <span>
                  Watch queued and running attempts in real time with step screenshots, redacted
                  network logs, and side-by-side comparisons.
                </span>
              </div>
            </div>
            <div className="cw-hero-feature">
              <ShieldCheck />
              <div>
                <strong>Role-based access &amp; private worker pools</strong>
                <span>
                  Strict project isolation, immutable environment revisions, secret references, and
                  outbound-only customer-hosted workers.
                </span>
              </div>
            </div>
          </div>
        </div>

        <div style={{ fontSize: 12, color: 'var(--ink-muted)', position: 'relative' }}>
          Vesper Cloud · Self-hosted &amp; team-ready
        </div>
      </aside>

      <main className="cw-auth-main">
        <div className="cw-auth-top">
          <button type="button" onClick={onToggleTheme} title="Toggle theme">
            {theme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}
            {theme === 'dark' ? 'Light' : 'Dark'}
          </button>
        </div>

        <div className="cw-auth-card">
          <h2>
            {mode === 'signin'
              ? 'Sign in to Vesper Cloud'
              : mode === 'signup'
                ? 'Create your workspace'
                : 'Sign in with API token'}
          </h2>
          <p className="cw-auth-sub">
            {mode === 'signin'
              ? 'Access your project runs, environments, and CI integrations.'
              : mode === 'signup'
                ? 'Start a new cloud project as its first administrator.'
                : 'Paste a project API token (mlw_…) printed by the server or CLI.'}
          </p>

          <div className="cw-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'signin'}
              className={'cw-tab' + (mode === 'signin' ? ' active' : '')}
              onClick={() => {
                setMode('signin')
                setError('')
              }}
            >
              Sign in
            </button>
            {allowRegistration && (
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'signup'}
                className={'cw-tab' + (mode === 'signup' ? ' active' : '')}
                onClick={() => {
                  setMode('signup')
                  setError('')
                }}
              >
                Create account
              </button>
            )}
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'token'}
              className={'cw-tab' + (mode === 'token' ? ' active' : '')}
              onClick={() => {
                setMode('token')
                setError('')
              }}
            >
              API token
            </button>
          </div>

          {!allowRegistration && (
            <div className="cw-banner info" style={{ marginBottom: 14 }}>
              Public registration is disabled. Ask an administrator to create an account for you.
            </div>
          )}

          {error && <div className="cw-banner error">{error}</div>}

          {mode === 'signin' && (
            <form onSubmit={submitSignIn}>
              <div className="cw-field">
                <label htmlFor="cw-email">Email</label>
                <input
                  id="cw-email"
                  type="email"
                  required
                  autoComplete="username"
                  placeholder="you@company.com"
                  value={email}
                  onChange={(e) => {
                    setEmail(e.target.value)
                    setChoices(undefined)
                    setProjectId('')
                  }}
                />
              </div>
              <div className="cw-field">
                <label htmlFor="cw-password">Password</label>
                <input
                  id="cw-password"
                  type="password"
                  required
                  autoComplete="current-password"
                  placeholder="••••••••••••"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              </div>
              {choices && (
                <div className="cw-field">
                  <label htmlFor="cw-project">Project</label>
                  <select
                    id="cw-project"
                    required
                    value={projectId}
                    onChange={(e) => setProjectId(e.target.value)}
                  >
                    <option value="">Choose a project…</option>
                    {choices.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name} ({p.role})
                      </option>
                    ))}
                  </select>
                </div>
              )}
              <button className="primary cw-btn-full" disabled={busy}>
                {busy ? 'Signing in…' : 'Sign in'}
              </button>
            </form>
          )}

          {mode === 'signup' && (
            <form onSubmit={submitSignUp}>
              <div className="cw-field">
                <label htmlFor="cw-su-name">Full name</label>
                <input
                  id="cw-su-name"
                  required
                  placeholder="Ada Lovelace"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </div>
              <div className="cw-field">
                <label htmlFor="cw-su-email">Work email</label>
                <input
                  id="cw-su-email"
                  type="email"
                  required
                  autoComplete="email"
                  placeholder="ada@company.com"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                />
              </div>
              <div className="cw-field">
                <label htmlFor="cw-su-pw">Password</label>
                <input
                  id="cw-su-pw"
                  type="password"
                  required
                  minLength={12}
                  autoComplete="new-password"
                  placeholder="At least 12 characters"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              </div>
              <div className="cw-field">
                <label htmlFor="cw-su-proj">Project name</label>
                <input
                  id="cw-su-proj"
                  required
                  placeholder="Acme Web App"
                  value={projectName}
                  onChange={(e) => setProjectName(e.target.value)}
                />
              </div>
              <button className="primary cw-btn-full" disabled={busy}>
                <UserPlus size={15} />
                {busy ? 'Creating workspace…' : 'Create account & project'}
              </button>
            </form>
          )}

          {mode === 'token' && (
            <form onSubmit={submitToken}>
              <div className="cw-field">
                <label htmlFor="cw-token">Project API token</label>
                <input
                  id="cw-token"
                  type="password"
                  required
                  autoComplete="off"
                  placeholder="mlw_…"
                  value={apiToken}
                  onChange={(e) => setApiToken(e.target.value)}
                />
                <small>
                  Tokens are stored locally in your browser session and scoped to one project.
                </small>
              </div>
              <button className="primary cw-btn-full" disabled={busy}>
                <KeyRound size={15} />
                {busy ? 'Verifying token…' : 'Continue with token'}
              </button>
            </form>
          )}
        </div>
      </main>
    </div>
  )
}
