import { caseSummary } from './publishing'
import { useEffect, useState } from 'react'
import { Cloud, Download, KeyRound, Trash2, Unplug } from 'lucide-react'
import { atLeast, parseStepLink, type CloudListing, type CloudStatus, type StepLink } from './cloud'
import { date } from './ui'
import { CloudEnvironments } from './CloudEnvironments'
import { CloudRetention } from './CloudRetention'
import { CloudRuns } from './CloudRuns'

type Api = <T = any>(url: string, data?: unknown, method?: string) => Promise<T>

/** Cloud connection settings and the cloud's published versions, each of which can be pulled. */
export function CloudPage({
  api,
  guard,
  refresh,
  link,
}: {
  api: Api
  guard: (fn: () => Promise<void>) => Promise<void>
  refresh: () => Promise<void>
  /** A shared step link to open once connected. */
  link?: StepLink
}) {
  const [status, setStatus] = useState<CloudStatus>()
  const [form, setForm] = useState({
    url: 'http://127.0.0.1:4180',
    token: '',
    email: '',
    password: '',
    project: '',
  })
  // Sign in with email and password, or paste an API token.
  const [useToken, setUseToken] = useState(false)
  // Projects to choose from when the user belongs to several.
  const [choices, setChoices] = useState<{ id: string; name: string; role: string }[]>()
  const [tests, setTests] = useState<CloudListing[]>()
  const [problem, setProblem] = useState('')
  const [note, setNote] = useState('')
  const [shared, setShared] = useState('')
  // Bumped after a purge, so the runs list reloads.
  const [purged, setPurged] = useState(0)

  async function load(next?: CloudStatus) {
    const s = next ?? (await api<CloudStatus>('cloud'))
    setStatus(s)
    setTests(undefined)
    setProblem('')
    if (s.url) {
      setForm((f) => ({ ...f, url: s.url! }))
      api<CloudListing[]>('cloud/tests').then(setTests, (e) => setProblem((e as Error).message))
    }
  }
  useEffect(() => {
    load().catch((e) => setProblem((e as Error).message))
  }, [])

  const pull = (t: CloudListing, n: number) =>
    guard(async () => {
      const r = await api<{ added: boolean }>('cloud/pull', { test: t.id, number: n })
      setNote(
        r.added ? 'Pulled “' + t.name + '” v' + n : '“' + t.name + '” v' + n + ' is already here',
      )
      await refresh()
      await load(status)
    })

  return (
    <>
      <div className="table cloud">
        <div className="row env">
          <Cloud />
          <div className="grow">
            {status?.url ? 'Connected to ' + (status.project ?? status.url) : 'Not connected'}
            {status?.user && ' as ' + status.user + ' · ' + status.role}
            <label>
              {status?.url
                ? status.url + ' · Publishing uploads each new version.'
                : 'Connect to sync published versions. Drafts always stay in this workspace.'}
            </label>
          </div>
          {status?.url && (
            <button
              onClick={() =>
                guard(async () => {
                  setNote('')
                  await load(await api<CloudStatus>('cloud', undefined, 'DELETE'))
                })
              }
            >
              <Unplug /> Disconnect
            </button>
          )}
        </div>
        {status && !status.url && (
          <form
            className="row env"
            onSubmit={(e) => {
              e.preventDefault()
              guard(async () => {
                const { url, token, email, password, project } = form
                let s: CloudStatus
                try {
                  s = useToken
                    ? await api<CloudStatus>('cloud', { url, token })
                    : await api<CloudStatus>('cloud/sign-in', {
                        url,
                        email,
                        password,
                        ...(project ? { project } : {}),
                      })
                } catch (e) {
                  const projects = (e as { body?: { projects?: typeof choices } }).body?.projects
                  if (projects?.length) setChoices(projects)
                  throw e
                }
                setForm((f) => ({ ...f, token: '', password: '' }))
                setChoices(undefined)
                setNote('Connected to ' + s.project)
                await load(s)
              })
            }}
          >
            <div className="grow">
              <p>Cloud API URL</p>
              <input
                required
                type="url"
                aria-label="Cloud API URL"
                value={form.url}
                onChange={(e) => setForm({ ...form, url: e.target.value })}
              />
            </div>
            {useToken ? (
              <div className="grow">
                <p>API token</p>
                <input
                  required
                  type="password"
                  autoComplete="off"
                  placeholder="mlw_…"
                  value={form.token}
                  onChange={(e) => setForm({ ...form, token: e.target.value })}
                />
              </div>
            ) : (
              <>
                <div className="grow">
                  <p>Email</p>
                  <input
                    required
                    type="email"
                    aria-label="Email"
                    autoComplete="username"
                    value={form.email}
                    onChange={(e) => setForm({ ...form, email: e.target.value })}
                  />
                </div>
                <div className="grow">
                  <p>Password</p>
                  <input
                    required
                    type="password"
                    aria-label="Password"
                    autoComplete="current-password"
                    value={form.password}
                    onChange={(e) => setForm({ ...form, password: e.target.value })}
                  />
                </div>
                {choices && (
                  <div className="grow">
                    <p>Project</p>
                    <select
                      required
                      value={form.project}
                      onChange={(e) => setForm({ ...form, project: e.target.value })}
                    >
                      <option value="">Choose a project</option>
                      {choices.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name} · {p.role}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
              </>
            )}
            <button type="button" onClick={() => setUseToken(!useToken)}>
              {useToken ? 'Sign in with email' : 'Use an API token'}
            </button>
            <button className="primary">{useToken ? 'Connect' : 'Sign in'}</button>
          </form>
        )}
        {status && (
          <div className="row env">
            <KeyRound />
            <div className="grow">
              Token kept in {status.store}
              {!status.secure && (
                <label className="stop">
                  This is not the OS credential store. Use the desktop app to keep the token in the
                  Keychain.
                </label>
              )}
            </div>
          </div>
        )}
      </div>
      {note && <p role="status">{note}</p>}
      {problem && <p className="stop">{problem}</p>}
      {link && status && !status.url && (
        <p className="note">Sign in to open the shared report step.</p>
      )}
      {status?.url && (
        <form
          className="row env"
          onSubmit={(e) => {
            e.preventDefault()
            const hash = '#' + (shared.split('#')[1] ?? '')
            if (!parseStepLink(hash)) return setProblem('This is not a Vesper step link')
            // The app reloads at the link (main.tsx), where the cloud checks this member's access.
            location.hash = hash
          }}
        >
          <div className="grow">
            <p>Open a shared step link</p>
            <input
              aria-label="Shared step link"
              placeholder="…#cloud/runs/…/steps/…"
              value={shared}
              onChange={(e) => setShared(e.target.value)}
            />
          </div>
          <button>Open</button>
        </form>
      )}
      {status?.url && (
        <CloudRuns key={'runs ' + status.url + purged} api={api} guard={guard} link={link} />
      )}
      {tests && (
        <div className="table cloud">
          <div className="tr th">
            <span>Cloud versions</span>
          </div>
          {tests.map((t) => (
            <div className="env" key={t.id}>
              <div className="row">
                <div className="grow">
                  {t.name}
                  <label>
                    v{t.latest} in the cloud ·{' '}
                    {t.local === undefined
                      ? 'not in this workspace'
                      : t.local
                        ? 'v' + t.local + ' in this workspace'
                        : 'unpublished in this workspace'}
                  </label>
                </div>
                {status?.role && atLeast(status.role, 'tester') && (
                  <button
                    title="Delete in the cloud"
                    onClick={() =>
                      guard(async () => {
                        await api('cloud/tests/' + encodeURIComponent(t.id), undefined, 'DELETE')
                        setNote(
                          'Deleted “' +
                            t.name +
                            '” in the cloud. Its reports stay until retention removes them.',
                        )
                        await load(status)
                      })
                    }
                  >
                    <Trash2 />
                  </button>
                )}
              </div>
              {t.versions.map((v) => (
                <div className="row version" key={v.number}>
                  <b>v{v.number}</b>
                  <div className="grow">
                    {v.summary}
                    <label>
                      {date(v.created)} · {v.steps} steps{caseSummary(v)}
                      {v.base ? ' · based on v' + v.base : ''}
                    </label>
                  </div>
                  {t.pulled.includes(v.number) ? (
                    <span className="chip">In workspace</span>
                  ) : (
                    <button onClick={() => pull(t, v.number)}>
                      <Download /> Pull v{v.number}
                    </button>
                  )}
                </div>
              ))}
            </div>
          ))}
          {!tests.length && (
            <p className="empty">
              No published versions in the cloud yet. Publish a test to upload it.
            </p>
          )}
        </div>
      )}
      {status?.url && <CloudEnvironments key={status.url} api={api} guard={guard} />}
      {status?.url && (
        <CloudRetention
          key={'retention ' + status.url + status.role}
          api={api}
          role={status.role}
          onPurged={() => setPurged((n) => n + 1)}
        />
      )}
    </>
  )
}
