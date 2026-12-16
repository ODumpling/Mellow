import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  FlaskConical,
  GitBranch,
  Globe2,
  History,
  LayoutDashboard,
  LogOut,
  Moon,
  Settings,
  Sun,
  Users,
  X,
} from 'lucide-react'
import { parseStepLink, type CloudMe, type StepLink } from '../cloud.ts'
import { CloudEnvironments } from '../CloudEnvironments.tsx'
import { CloudRuns } from '../CloudRuns.tsx'
import {
  cloudRequest,
  createCloudApi,
  createEventsRequest,
  getStoredToken,
  setStoredToken,
  type Session,
} from './api.ts'
import { IntegrationsPage } from './IntegrationsPage.tsx'
import { LoginPage } from './LoginPage.tsx'
import { OverviewPage } from './OverviewPage.tsx'
import { SettingsPage } from './SettingsPage.tsx'
import { TeamAccessPage } from './TeamAccessPage.tsx'
import { TestsSuitesPage } from './TestsSuitesPage.tsx'

type Tab = 'overview' | 'runs' | 'tests' | 'environments' | 'integrations' | 'team' | 'settings'

const validTabs: Tab[] = [
  'overview',
  'runs',
  'tests',
  'environments',
  'integrations',
  'team',
  'settings',
]

function parseLocation(): { tab: Tab; runId?: string; stepLink?: StepLink } {
  const stepLink = parseStepLink(window.location.hash)
  if (stepLink) return { tab: 'runs', runId: stepLink.runId, stepLink }
  const parts = window.location.pathname.replace(/^\/+|\/+$/g, '').split('/')
  if (parts[0] === 'runs' && parts[1]) return { tab: 'runs', runId: parts[1] }
  const candidate = parts[0] as Tab
  if (validTabs.includes(candidate)) return { tab: candidate }
  return { tab: 'overview' }
}

function getInitialTheme(): 'light' | 'dark' {
  try {
    const saved = localStorage.getItem('mellow.theme')
    if (saved === 'light' || saved === 'dark') return saved
  } catch {}
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

export function CloudWebApp() {
  const [session, setSession] = useState<Session | null>(null)
  const [booting, setBooting] = useState(true)
  const [theme, setTheme] = useState<'light' | 'dark'>(getInitialTheme)
  const [route, setRoute] = useState(parseLocation)
  const [globalError, setGlobalError] = useState('')

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    try {
      localStorage.setItem('mellow.theme', theme)
    } catch {}
  }, [theme])

  useEffect(() => {
    const onPop = () => setRoute(parseLocation())
    window.addEventListener('popstate', onPop)
    window.addEventListener('hashchange', onPop)
    return () => {
      window.removeEventListener('popstate', onPop)
      window.removeEventListener('hashchange', onPop)
    }
  }, [])

  // Restore stored session on load
  useEffect(() => {
    const token = getStoredToken()
    if (!token) {
      setBooting(false)
      return
    }
    cloudRequest<CloudMe>('me', { token })
      .then((me) => setSession({ ...me, token }))
      .catch(() => setStoredToken(null))
      .finally(() => setBooting(false))
  }, [])

  const handleAuth = useCallback((next: Session) => {
    setStoredToken(next.token)
    setSession(next)
    setGlobalError('')
  }, [])

  const handleUnauthorized = useCallback(() => {
    setStoredToken(null)
    setSession(null)
  }, [])

  const api = useMemo(
    () => (session ? createCloudApi(session.token, handleUnauthorized) : null),
    [session, handleUnauthorized],
  )
  const eventsRequest = useMemo(
    () => (session ? createEventsRequest(session.token) : undefined),
    [session],
  )

  const guard = useCallback(async (fn: () => Promise<void>) => {
    setGlobalError('')
    try {
      await fn()
    } catch (err) {
      setGlobalError((err as Error).message)
    }
  }, [])

  const navigate = useCallback((tab: string, runId?: string) => {
    const nextTab = (validTabs.includes(tab as Tab) ? tab : 'overview') as Tab
    const nextPath = nextTab === 'runs' && runId ? `/runs/${runId}` : `/${nextTab}`
    if (window.location.pathname !== nextPath) window.history.pushState(null, '', nextPath)
    setRoute({ tab: nextTab, runId })
    setGlobalError('')
  }, [])

  const signOut = useCallback(async () => {
    if (session) {
      await cloudRequest('sign-out', { token: session.token, method: 'POST', data: {} }).catch(
        () => {},
      )
    }
    setStoredToken(null)
    setSession(null)
  }, [session])

  const toggleTheme = useCallback(
    () => setTheme((t) => (t === 'dark' ? 'light' : 'dark')),
    [],
  )

  if (booting) {
    return (
      <div
        style={{
          height: '100vh',
          display: 'grid',
          placeItems: 'center',
          color: 'var(--ink-muted)',
          fontSize: 14,
        }}
      >
        Loading Vesper Cloud…
      </div>
    )
  }

  if (!session || !api) {
    return <LoginPage onAuth={handleAuth} theme={theme} onToggleTheme={toggleTheme} />
  }

  const navItems: { id: Tab; label: string; icon: typeof LayoutDashboard }[] = [
    { id: 'overview', label: 'Overview', icon: LayoutDashboard },
    { id: 'runs', label: 'Runs & Reports', icon: History },
    { id: 'tests', label: 'Tests & Suites', icon: FlaskConical },
    { id: 'environments', label: 'Environments', icon: Globe2 },
    { id: 'integrations', label: 'Integrations', icon: GitBranch },
    { id: 'team', label: 'Team & Access', icon: Users },
    { id: 'settings', label: 'Settings', icon: Settings },
  ]

  const initials = (session.user.name || session.user.email || 'M')
    .split(/\s+/)
    .map((p) => p[0])
    .join('')
    .slice(0, 2)
    .toUpperCase()

  return (
    <div className="cw-shell">
      <aside className="cw-sidebar">
        <div className="cw-brand" style={{ padding: '4px 6px' }}>
          <span className="cw-brand-mark" aria-hidden="true">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
              <path
                d="M12 2.5C12.9 8.7 15.3 11.1 21.5 12C15.3 12.9 12.9 15.3 12 21.5C11.1 15.3 8.7 12.9 2.5 12C8.7 11.1 11.1 8.7 12 2.5Z"
                fill="currentColor"
              />
              <circle cx="12" cy="12" r="2.1" fill="var(--brand-core)" />
            </svg>
          </span>
          Vesper Cloud
        </div>

        <div className="cw-project-card">
          <div className="cw-project-name" title={session.project.name}>
            {session.project.name}
          </div>
          <div className="cw-project-meta">
            <span className={'cw-badge ' + session.role}>{session.role}</span>
            <span title={session.project.id}>{session.project.id.slice(0, 8)}</span>
          </div>
        </div>

        <nav className="cw-nav" aria-label="Main navigation">
          {navItems.map((item) => {
            const Icon = item.icon
            return (
              <button
                key={item.id}
                type="button"
                className={'cw-nav-item' + (route.tab === item.id ? ' active' : '')}
                onClick={() => navigate(item.id)}
              >
                <Icon />
                {item.label}
              </button>
            )
          })}
        </nav>

        <div className="cw-sidebar-footer">
          <div className="cw-user-row">
            <div className="cw-avatar">{initials}</div>
            <div className="cw-user-info">
              <div className="cw-user-name">{session.user.name}</div>
              <div className="cw-user-email">{session.user.email ?? 'API token session'}</div>
            </div>
          </div>
          <div className="cw-footer-actions">
            <button type="button" onClick={toggleTheme} title="Toggle theme">
              {theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
              {theme === 'dark' ? 'Light' : 'Dark'}
            </button>
            <button type="button" onClick={signOut} title="Sign out">
              <LogOut size={14} />
              Sign out
            </button>
          </div>
        </div>
      </aside>

      <main className="cw-main">
        <div className="cw-sheet">
          {globalError && (
            <div className="cw-banner error">
              <span>{globalError}</span>
              <button type="button" onClick={() => setGlobalError('')}>
                <X size={14} />
              </button>
            </div>
          )}

          {route.tab === 'overview' && (
            <OverviewPage
              api={api}
              projectName={session.project.name}
              onNavigate={(t) => navigate(t)}
              onOpenRun={(id) => navigate('runs', id)}
            />
          )}

          {route.tab === 'runs' && (
            <div>
              <div className="cw-page-header">
                <div>
                  <h1>Runs &amp; Reports</h1>
                  <p>
                    Launch tests or suites, watch live progress, inspect failure evidence, and
                    compare attempts.
                  </p>
                </div>
              </div>
              <CloudRuns
                api={api}
                guard={guard}
                link={route.stepLink}
                initialRunId={route.runId}
                eventsRequest={eventsRequest}
              />
            </div>
          )}

          {route.tab === 'tests' && (
            <TestsSuitesPage
              api={api}
              role={session.role}
              onNavigateRuns={() => navigate('runs')}
              onOpenRun={(id) => navigate('runs', id)}
            />
          )}

          {route.tab === 'environments' && (
            <div>
              <div className="cw-page-header">
                <div>
                  <h1>Environments</h1>
                  <p>
                    Immutable cloud environment revisions, allowed host lists, secret references,
                    and worker pool assignments.
                  </p>
                </div>
              </div>
              <CloudEnvironments api={api} guard={guard} />
            </div>
          )}

          {route.tab === 'integrations' && (
            <IntegrationsPage
              api={api}
              role={session.role}
              onOpenRun={(id) => navigate('runs', id)}
            />
          )}

          {route.tab === 'team' && (
            <TeamAccessPage
              api={api}
              role={session.role}
              currentUserId={session.user.id}
            />
          )}

          {route.tab === 'settings' && (
            <SettingsPage
              api={api}
              guard={guard}
              role={session.role}
              email={session.user.email}
            />
          )}
        </div>
      </main>
    </div>
  )
}
