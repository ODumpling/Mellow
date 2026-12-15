import { useEffect, useId, useState } from 'react'
import { Globe2, History, KeyRound, Pencil, Plus, Server, Trash2 } from 'lucide-react'
import {
  poolLabel,
  type CloudEnvironment,
  type EnvironmentInput,
  type EnvironmentRevision,
  type ResolvedDestination,
} from './cloud'
import { date } from './ui'

type Api = <T = any>(url: string, data?: unknown, method?: string) => Promise<T>
type Form = {
  id?: string
  name: string
  timeZone: string
  baseUrl: string
  hosts: string
  variables: string
  secrets: string
  profile: string
  data: string
  pool: string
}

const blank: Form = {
  name: '',
  timeZone: 'UTC',
  baseUrl: '',
  hosts: '',
  variables: '',
  secrets: '',
  profile: '',
  data: '',
  pool: '',
}
const lines = (r: Record<string, string>) =>
  Object.entries(r)
    .map(([k, v]) => k + '=' + v)
    .join('\n')
function pairs(text: string, what: string) {
  const out: Record<string, string> = {}
  for (const [i, line] of text.split('\n').entries()) {
    if (!line.trim()) continue
    const at = line.indexOf('=')
    if (at < 1) throw Error(what + ' line ' + (i + 1) + ': use name=' + what.toLowerCase())
    out[line.slice(0, at).trim()] = line.slice(at + 1).trim()
  }
  return out
}
function toInput(f: Form): EnvironmentInput {
  let data: unknown
  if (f.data.trim())
    try {
      data = JSON.parse(f.data)
    } catch {
      throw Error('Test data must be JSON')
    }
  return {
    name: f.name,
    timeZone: f.timeZone.trim(),
    baseUrl: f.baseUrl,
    allowedHosts: f.hosts.split(/[\s,]+/).filter(Boolean),
    variables: pairs(f.variables, 'Value'),
    secrets: pairs(f.secrets, 'Reference'),
    testData: f.profile.trim()
      ? { name: f.profile, ...(data === undefined ? {} : { data: data as any }) }
      : null,
    workerPool: f.pool.trim() || null,
  }
}
const toForm = (e: CloudEnvironment): Form => ({
  id: e.id,
  name: e.name,
  timeZone: e.timeZone ?? 'UTC',
  baseUrl: e.baseUrl,
  hosts: e.allowedHosts.join('\n'),
  variables: lines(e.variables),
  secrets: lines(e.secrets),
  profile: e.testData?.name ?? '',
  data: e.testData?.data === undefined ? '' : JSON.stringify(e.testData.data, null, 2),
  pool: e.workerPool ?? '',
})

export function ZoneField({
  value,
  onChange,
}: {
  value: string
  onChange: (value: string) => void
}) {
  const list = useId()
  return (
    <label>
      Time zone
      <input
        required
        list={list}
        value={value}
        placeholder="Europe/London"
        onChange={(e) => onChange(e.target.value)}
      />
      <datalist id={list}>
        <option value="UTC" />
        {Intl.supportedValuesOf('timeZone').map((zone) => (
          <option key={zone} value={zone} />
        ))}
      </datalist>
    </label>
  )
}

/** The resolved destination a run will use. Secret references only; values resolve on the worker. */
export function Destination({ d }: { d: ResolvedDestination }) {
  return (
    <div className="row env">
      <Globe2 />
      <div className="grow">
        Runs go to {d.baseUrl}
        <label>
          {d.name} · revision {d.revision}
          {d.current ? ' (current)' : ''} · allowed hosts: {d.allowedHosts.join(', ')}
        </label>
        <label>
          Variables: {d.variables.join(', ') || 'none'} · Secrets:{' '}
          {d.secrets.map((s) => s.name + ' from ' + s.ref).join(', ') || 'none'}
          {d.secrets.length ? ' (resolved at execution)' : ''} · Test data: {d.testData ?? 'none'}
        </label>
        <label>
          Runs on: {poolLabel(d.workerPool)} · {d.timeZone ?? 'UTC'}
        </label>
      </div>
    </div>
  )
}

/** Cloud environments: create and edit (each save is a revision), history and destination. */
export function CloudEnvironments({
  api,
  guard,
}: {
  api: Api
  guard: (fn: () => Promise<void>) => Promise<void>
}) {
  const [envs, setEnvs] = useState<CloudEnvironment[]>()
  const [form, setForm] = useState<Form>()
  const [open, setOpen] = useState<string>()
  const [revisions, setRevisions] = useState<EnvironmentRevision[]>()
  const [destination, setDestination] = useState<ResolvedDestination>()
  const [error, setError] = useState('')

  const load = async () => setEnvs(await api<CloudEnvironment[]>('cloud/environments'))
  useEffect(() => {
    load().catch((e) => setError((e as Error).message))
  }, [])
  async function show(id: string, revision?: number) {
    setOpen(id)
    setDestination(
      await api<ResolvedDestination>(
        'cloud/environments/' + id + '/resolved' + (revision ? '?revision=' + revision : ''),
      ),
    )
    setRevisions(await api<EnvironmentRevision[]>('cloud/environments/' + id + '/revisions'))
  }
  const set = (patch: Partial<Form>) => setForm({ ...form!, ...patch })

  return (
    <>
      <div className="table cloud">
        <div className="tr th">
          <span>Cloud environments</span>
          <button onClick={() => (setError(''), setForm(blank))}>
            <Plus /> New environment
          </button>
        </div>
        {envs?.map((e) => (
          <div className="env" key={e.id}>
            <div className="row">
              <div className="grow">
                {e.name}
                <label>
                  {e.baseUrl} · {e.timeZone ?? 'UTC'} · revision {e.revision} ·{' '}
                  {Object.keys(e.secrets).length} secret references · {poolLabel(e.workerPool)}
                </label>
              </div>
              <button onClick={() => guard(() => show(e.id))}>
                <History /> Destination and history
              </button>
              <button title="Edit environment" onClick={() => (setError(''), setForm(toForm(e)))}>
                <Pencil />
              </button>
              <button
                title="Delete environment"
                onClick={() =>
                  guard(async () => {
                    await api('cloud/environments/' + e.id, undefined, 'DELETE')
                    if (open === e.id) setOpen(undefined)
                    await load()
                  })
                }
              >
                <Trash2 />
              </button>
            </div>
            {open === e.id && destination && (
              <>
                <Destination d={destination} />
                {revisions?.map((r) => (
                  <div className="row version" key={r.revision}>
                    <b>r{r.revision}</b>
                    <div className="grow">
                      {r.name} · {r.baseUrl} · {r.timeZone ?? 'UTC'} · {poolLabel(r.workerPool)}
                      <label>{date(r.created)}</label>
                    </div>
                    <button
                      disabled={destination.revision === r.revision}
                      onClick={() => guard(() => show(e.id, r.revision))}
                    >
                      Show destination
                    </button>
                  </div>
                ))}
              </>
            )}
          </div>
        ))}
        {envs && !envs.length && <p className="empty">No cloud environments yet.</p>}
      </div>
      {error && !form && <p className="stop">{error}</p>}
      {form && (
        <div className="overlay">
          <form
            onSubmit={(e) => {
              e.preventDefault()
              setError('')
              const save = async () => {
                const body = toInput(form)
                if (form.id) await api('cloud/environments/' + form.id, body, 'PUT')
                else await api('cloud/environments', body)
                setForm(undefined)
                await load()
                if (form.id && open === form.id) await show(form.id)
              }
              save().catch((err) => setError((err as Error).message))
            }}
          >
            <h2>Cloud environment</h2>
            <p>Name</p>
            <input required value={form.name} onChange={(e) => set({ name: e.target.value })} />
            <p>Base URL</p>
            <input
              type="url"
              required
              placeholder="https://staging.example.com"
              value={form.baseUrl}
              onChange={(e) => set({ baseUrl: e.target.value })}
            />
            <ZoneField value={form.timeZone} onChange={(timeZone) => set({ timeZone })} />
            <p>Allowed hosts</p>
            <textarea
              aria-label="Allowed hosts"
              rows={2}
              spellCheck={false}
              placeholder={'api.example.com\n*.cdn.example.com'}
              value={form.hosts}
              onChange={(e) => set({ hosts: e.target.value })}
            />
            <label>The base URL's host is always allowed. Runs cannot reach any other host.</label>
            <p>Variables</p>
            <textarea
              aria-label="Variables"
              rows={3}
              spellCheck={false}
              placeholder="username=ada"
              value={form.variables}
              onChange={(e) => set({ variables: e.target.value })}
            />
            <p>
              <KeyRound /> Secret references
            </p>
            <textarea
              aria-label="Secret references"
              rows={2}
              spellCheck={false}
              placeholder="password=env:STAGING_PASSWORD"
              value={form.secrets}
              onChange={(e) => set({ secrets: e.target.value })}
            />
            <label>
              One name=reference per line. Never enter the secret itself: the worker resolves the
              reference when the run executes.
            </label>
            <p>Test-data profile</p>
            <input
              placeholder="Seeded shop"
              value={form.profile}
              onChange={(e) => set({ profile: e.target.value })}
            />
            <textarea
              aria-label="Test data JSON"
              rows={2}
              spellCheck={false}
              placeholder='{"customer": "ada@example.com"}'
              value={form.data}
              onChange={(e) => set({ data: e.target.value })}
            />
            <p>
              <Server /> Worker pool
            </p>
            <input
              aria-label="Worker pool"
              spellCheck={false}
              placeholder="Hosted workers"
              value={form.pool}
              onChange={(e) => set({ pool: e.target.value })}
            />
            <label>
              Leave empty to run on hosted workers. Name a pool, such as onprem, to run on your own
              workers inside your network; they authenticate with a worker token for that pool.
            </label>
            <label>Saving creates a new revision. Earlier revisions stay available.</label>
            {error && <p className="stop">{error}</p>}
            <div className="row">
              <button type="button" onClick={() => setForm(undefined)}>
                Cancel
              </button>
              <button className="primary">Save environment</button>
            </div>
          </form>
        </div>
      )}
    </>
  )
}
