import { useEffect, useState } from 'react'
import { Archive, Trash2 } from 'lucide-react'
import type { CloudRunSummary, Purge, RetentionSettings, Role } from './cloud'
import { date } from './ui'

type Api = <T = any>(url: string, data?: unknown, method?: string) => Promise<T>

const days = (n: number) => (n ? n + (n === 1 ? ' day' : ' days') : 'indefinitely')
const plural = (n: number, one: string) => n + ' ' + one + (n === 1 ? '' : 's')

/**
 * How long the project keeps reports (cloud/retention.ts). Every member sees it; admins change it,
 * purge selected runs at once and see who purged what.
 */
export function CloudRetention({
  api,
  role,
  onPurged,
}: {
  api: Api
  role?: Role
  /** Called after runs were purged, e.g. to reload the runs list. */
  onPurged: () => void
}) {
  const admin = role === 'admin'
  const [settings, setSettings] = useState<RetentionSettings>()
  const [form, setForm] = useState({ evidence: '', summary: '' })
  const [runs, setRuns] = useState<CloudRunSummary[]>()
  const [purges, setPurges] = useState<Purge[]>()
  const [selected, setSelected] = useState<string[]>([])
  const [confirming, setConfirming] = useState(false)
  const [note, setNote] = useState('')
  const [error, setError] = useState('')

  const show = (s: RetentionSettings) => {
    setSettings(s)
    setForm({
      evidence: s.project.evidenceDays?.toString() ?? '',
      summary: s.project.summaryDays?.toString() ?? '',
    })
  }
  async function load() {
    show(await api<RetentionSettings>('cloud/retention'))
    if (!admin) return
    setRuns(await api<CloudRunSummary[]>('cloud/runs?limit=50'))
    setPurges(await api<Purge[]>('cloud/purges'))
  }
  useEffect(() => {
    load().catch((e) => setError((e as Error).message))
  }, [admin])
  const run = (fn: () => Promise<void>) => {
    setError('')
    setNote('')
    fn().catch((e) => setError((e as Error).message))
  }
  const toDays = (v: string) => (v.trim() ? Number(v) : null)

  if (!settings) return error ? <p className="stop">{error}</p> : null
  return (
    <div className="table cloud retention">
      <div className="tr th">
        <span>
          <Archive /> Retention
        </span>
      </div>
      <div className="env">
        <p>
          Detailed evidence is kept {days(settings.evidenceDays)}, run summaries{' '}
          {days(settings.summaryDays)}, also for deleted tests.
        </p>
        {admin && (
          <form
            className="row"
            onSubmit={(e) => {
              e.preventDefault()
              run(async () => {
                show(
                  await api<RetentionSettings>(
                    'cloud/retention',
                    { evidenceDays: toDays(form.evidence), summaryDays: toDays(form.summary) },
                    'PUT',
                  ),
                )
                setNote('Retention saved')
              })
            }}
          >
            <div className="grow">
              <p>Detailed evidence (days)</p>
              <input
                aria-label="Detailed evidence days"
                type="number"
                min={1}
                max={3650}
                placeholder={'Default: ' + (settings.defaults.evidenceDays || 'keep')}
                value={form.evidence}
                onChange={(e) => setForm({ ...form, evidence: e.target.value })}
              />
            </div>
            <div className="grow">
              <p>Summaries (days)</p>
              <input
                aria-label="Summary days"
                type="number"
                min={1}
                max={3650}
                placeholder={'Default: ' + (settings.defaults.summaryDays || 'keep')}
                value={form.summary}
                onChange={(e) => setForm({ ...form, summary: e.target.value })}
              />
            </div>
            <button>Save retention</button>
          </form>
        )}
        {admin && (
          <label>
            Leave a field empty to use the default. Expired screenshots and requests are deleted
            hourly; the step summary stays until the run itself expires.
          </label>
        )}
        {admin && runs && (
          <fieldset className="purge">
            <legend>Purge sensitive runs</legend>
            <label>
              Purging deletes the selected runs now, with every attempt, summary and evidence file.
              It cannot be undone. Cancel running tests first.
            </label>
            {runs.map((r) => (
              <label key={r.id} className="row">
                <input
                  type="checkbox"
                  checked={selected.includes(r.id)}
                  onChange={(e) => {
                    setConfirming(false)
                    setSelected(
                      e.target.checked ? [...selected, r.id] : selected.filter((x) => x !== r.id),
                    )
                  }}
                />
                <span className="grow">
                  {r.tests.join(', ')} · {r.environmentName ?? r.baseUrl}
                </span>
                <small>{date(r.created)}</small>
              </label>
            ))}
            {!runs.length && <p className="empty">No runs to purge.</p>}
            <div className="row">
              {confirming ? (
                <>
                  <button type="button" onClick={() => setConfirming(false)}>
                    Keep them
                  </button>
                  <button
                    type="button"
                    className="danger"
                    onClick={() =>
                      run(async () => {
                        const r = await api<{
                          purged: { runs: number; attempts: number; objects: number }
                        }>('cloud/purge', { runIds: selected })
                        setSelected([])
                        setConfirming(false)
                        setNote(
                          'Purged ' +
                            plural(r.purged.runs, 'run') +
                            ' (' +
                            plural(r.purged.attempts, 'attempt') +
                            ', ' +
                            plural(r.purged.objects, 'evidence file') +
                            ')',
                        )
                        onPurged()
                        await load()
                      })
                    }
                  >
                    <Trash2 /> Purge {plural(selected.length, 'run')} permanently
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  disabled={!selected.length}
                  onClick={() => setConfirming(true)}
                >
                  <Trash2 /> Purge selected
                </button>
              )}
            </div>
          </fieldset>
        )}
        {admin && !!purges?.length && (
          <div aria-label="Purge log">
            {purges.map((p) => (
              <div className="row version" key={p.id}>
                <div className="grow">
                  {plural(p.runIds.length, 'run')} purged by {p.user ?? 'a removed user'}
                  <label>
                    {date(p.created)} · {plural(p.attempts, 'attempt')} ·{' '}
                    {plural(p.objects, 'evidence file')}
                  </label>
                </div>
              </div>
            ))}
          </div>
        )}
        {note && <p role="status">{note}</p>}
        {error && <p className="stop">{error}</p>}
      </div>
    </div>
  )
}
