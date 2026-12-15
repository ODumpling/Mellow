import { useEffect, useState } from 'react'
import { Cloud, Download, KeyRound, Unplug } from 'lucide-react'
import type { CloudListing, CloudStatus } from './cloud'
import { date } from './ui'
import { CloudEnvironments } from './CloudEnvironments'
import { CloudRuns } from './CloudRuns'

type Api = <T = any>(url: string, data?: unknown, method?: string) => Promise<T>

/** Cloud connection settings and the cloud's published versions, each of which can be pulled. */
export function CloudPage({
  api,
  guard,
  refresh,
}: {
  api: Api
  guard: (fn: () => Promise<void>) => Promise<void>
  refresh: () => Promise<void>
}) {
  const [status, setStatus] = useState<CloudStatus>()
  const [form, setForm] = useState({ url: 'http://127.0.0.1:4180', token: '' })
  const [tests, setTests] = useState<CloudListing[]>()
  const [problem, setProblem] = useState('')
  const [note, setNote] = useState('')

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
                const s = await api<CloudStatus>('cloud', form)
                setForm((f) => ({ ...f, token: '' }))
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
                value={form.url}
                onChange={(e) => setForm({ ...form, url: e.target.value })}
              />
            </div>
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
            <button className="primary">Connect</button>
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
      {status?.url && <CloudRuns key={'runs ' + status.url} api={api} guard={guard} />}
      {tests && (
        <div className="table cloud">
          <div className="tr th">
            <span>Cloud versions</span>
          </div>
          {tests.map((t) => (
            <div className="env" key={t.id}>
              <div>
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
              {t.versions.map((v) => (
                <div className="row version" key={v.number}>
                  <b>v{v.number}</b>
                  <div className="grow">
                    {v.summary}
                    <label>
                      {date(v.created)} · {v.steps} steps{v.base ? ' · based on v' + v.base : ''}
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
    </>
  )
}
