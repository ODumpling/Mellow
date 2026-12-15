import { useEffect, useState } from 'react'
import { ArrowRight, Columns2, Play, X } from 'lucide-react'
import {
  poolLabel,
  type AttemptChoice,
  type AttemptComparison,
  type AttemptInputs,
  type CloudEnvironment,
  type CloudRun,
  type InputChange,
  type RunPreview,
  type RunRequest,
  type StepOutcome,
} from './cloud'
import { Destination } from './CloudEnvironments'
import { StateBadge } from './CloudRuns'
import { BrowserMismatch } from './LocalBrowser'
import { date } from './ui'

// Reruns pinned to their original inputs, and two attempts side by side (#24).

type Api = <T = any>(url: string, data?: unknown, method?: string) => Promise<T>

const inputLabels: Record<InputChange['input'], string> = {
  version: 'Test version',
  runner: 'Runner',
  environment: 'Environment',
  revision: 'Environment revision',
  pool: 'Workers',
  baseUrl: 'Base URL',
  allowedHosts: 'Allowed hosts',
  variable: 'Variable',
  secretRef: 'Secret reference',
  secret: 'Secret',
}

/** Inputs that differ from the original. Variables and secrets are named, never shown. In a
 * rerun preview, a runner change says that workers run the current runner. */
export function ChangedInputs({
  changes,
  title,
  preview,
}: {
  changes: InputChange[]
  title?: string
  preview?: boolean
}) {
  if (!changes.length)
    return <p className="changes same">{title ?? 'Changed inputs'}: none, same as the original</p>
  return (
    <div className="changes">
      <small>{title ?? 'Changed inputs'}</small>
      <ul>
        {changes.map((c, n) => (
          <li key={n}>
            <b>{inputLabels[c.input]}</b>{' '}
            {'name' in c ? (
              <>
                <code>{c.name}</code> {c.change}
                {c.input === 'secret' ? ' (value not shown)' : ''}
              </>
            ) : (
              <>
                {c.from} <ArrowRight className="inline" aria-label="to" /> {c.to}
                {preview && c.input === 'runner' ? ' (workers run the current runner)' : ''}
              </>
            )}
          </li>
        ))}
      </ul>
    </div>
  )
}

/**
 * Rerun tests of a finished run. Defaults to the original versions, runner and environment
 * revision; the latest version and another environment are explicit choices. The preview lists
 * what would change before anything is queued.
 */
export function RerunPanel({
  api,
  guard,
  run,
  itemIds,
  envs,
  onStarted,
  onClose,
}: {
  api: Api
  guard: (fn: () => Promise<void>) => Promise<void>
  run: CloudRun
  itemIds?: string[]
  envs: CloudEnvironment[]
  onStarted: (run: CloudRun) => void
  onClose: () => void
}) {
  const [version, setVersion] = useState<'original' | 'latest'>('original')
  const [other, setOther] = useState(false)
  const [env, setEnv] = useState(run.environmentId ?? envs[0]?.id ?? '')
  const [preview, setPreview] = useState<RunPreview>()
  const [problem, setProblem] = useState('')
  const body: RunRequest = {
    rerun: { runId: run.id, ...(itemIds ? { itemIds } : {}), version },
    ...(other && env ? { environment: { id: env } } : {}),
  }
  const key = JSON.stringify(body)
  useEffect(() => {
    setPreview(undefined)
    setProblem('')
    let stale = false
    api<RunPreview>('cloud/runs/preview', body).then(
      (p) => !stale && setPreview(p),
      (e) => !stale && setProblem((e as Error).message),
    )
    return () => {
      stale = true
    }
  }, [key])
  const original = run.environmentName
    ? run.environmentName + ' revision ' + run.environmentRevision
    : run.target.baseUrl
  const names = run.items.filter((i) => !itemIds || itemIds.includes(i.id)).map((i) => i.name)

  return (
    <form
      className="env start rerun"
      aria-label="Rerun"
      onSubmit={(e) => {
        e.preventDefault()
        guard(async () => onStarted(await api<CloudRun>('cloud/runs', body)))
      }}
    >
      <div className="row">
        <div className="grow">
          <b>Rerun {names.join(', ')}</b>
          <label>
            By default a rerun uses the original test versions, runner and environment revision.
          </label>
        </div>
        <button type="button" className="flat" onClick={onClose} aria-label="Close rerun">
          <X />
        </button>
      </div>
      <div className="row fields">
        <label className="choice-line">
          <input
            type="checkbox"
            checked={version === 'latest'}
            onChange={(e) => setVersion(e.target.checked ? 'latest' : 'original')}
          />
          Use latest version
        </label>
        <label className="choice-line">
          <input type="checkbox" checked={other} onChange={(e) => setOther(e.target.checked)} />
          Use another environment
        </label>
        {other ? (
          <label>
            Environment
            <select value={env} onChange={(e) => setEnv(e.target.value)}>
              {envs.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.name} (revision {e.revision})
                </option>
              ))}
            </select>
          </label>
        ) : (
          <label>
            Environment
            <span className="fixed">{original} (original)</span>
          </label>
        )}
      </div>
      {preview && (
        <div className="preview" aria-label="Rerun preview">
          <div className="row facts">
            <div>
              <small>Tests</small>
              {preview.items.map((i) => (
                <p key={i.testId + i.version}>
                  {i.name} <b>v{i.version}</b>
                  <label>
                    {version === 'latest' ? 'latest' : 'original version'}
                    {i.version !== i.latest ? ', latest is v' + i.latest : ''}
                  </label>
                </p>
              ))}
            </div>
            <div>
              <small>Runner</small>
              <p>
                {preview.items[0]?.requestedRunner ?? 'Not recorded'}
                <label>
                  original; workers now run{' '}
                  {preview.browser.runner
                    ? preview.browser.runner + ' chromium/' + preview.browser.version
                    : 'an unknown runner'}
                </label>
              </p>
            </div>
          </div>
          {preview.items.map((i) => (
            <div className="row env" key={'c' + i.testId}>
              <div className="grow">
                <ChangedInputs
                  title={preview.items.length > 1 ? i.name + ': changed inputs' : undefined}
                  changes={i.changes ?? []}
                  preview
                />
                <label>Secret values are compared when the rerun executes.</label>
              </div>
            </div>
          ))}
          {preview.environment ? (
            <Destination d={preview.environment} />
          ) : (
            <div className="row env">
              <div className="grow">
                Runs go to {preview.target.baseUrl}
                <label>Ad-hoc target</label>
              </div>
            </div>
          )}
        </div>
      )}
      {problem && <p className="stop">{problem}</p>}
      <div className="row">
        <div className="grow" />
        <button className="primary" disabled={!preview}>
          <Play /> Start rerun
        </button>
      </div>
    </form>
  )
}

const ms = (n: number | null | undefined) =>
  n == null ? '' : n < 1000 ? n + ' ms' : (n / 1000).toFixed(1) + ' s'

function Side({ x, label, api }: { x: AttemptInputs; label: string; api: Api }) {
  return (
    <div className="side">
      <small>{label}</small>
      <p>
        <StateBadge state={x.state} /> {x.name} <b>v{x.version}</b>{' '}
        <span className="chip">attempt {x.number}</span>
      </p>
      <label>
        {date(x.created)} ·{' '}
        {x.environment
          ? (x.environment.name ?? 'Environment') + ' revision ' + x.environment.revision
          : 'Ad-hoc target'}
      </label>
      <label>
        {x.baseUrl} · {poolLabel(x.pool)}
      </label>
      <label>Runner: {x.runner ?? 'not started'}</label>
      <BrowserMismatch api={api} runner={x.runner} />
      {x.duration != null && <label>Duration: {ms(x.duration)}</label>}
      {x.error && <label className="stop">{x.error}</label>}
    </div>
  )
}

function Outcome({ o }: { o: StepOutcome | null }) {
  if (!o) return <span className="muted">Not in this version</span>
  return (
    <>
      <span className={'outcome ' + o.status}>{o.status}</span> {ms(o.duration)}
      {o.expected !== undefined && (
        <label className={o.status === 'failed' ? 'stop' : undefined}>
          Expected {o.expected} · Saw {o.actual}
        </label>
      )}
      {/* A failed check's error repeats its expected and actual values. */}
      {o.error && o.error !== `Expected ${o.expected} · Saw ${o.actual}` && (
        <label className="stop">{o.error}</label>
      )}
    </>
  )
}

const choiceLabel = (c: AttemptChoice) =>
  date(c.created) +
  ' · v' +
  c.version +
  ' · ' +
  (c.environment ?? 'ad-hoc') +
  ' · ' +
  c.state.replace('_', ' ') +
  (c.number > 1 ? ' · attempt ' + c.number : '')

/** Two attempts of a test side by side: inputs, what changed and each step's outcome. */
export function CloudCompare({
  api,
  testId,
  a: initialA,
  b: initialB,
  onClose,
}: {
  api: Api
  testId: string
  a?: string
  b: string
  onClose: () => void
}) {
  const [choices, setChoices] = useState<AttemptChoice[]>([])
  const [a, setA] = useState(initialA ?? '')
  const [b, setB] = useState(initialB)
  const [c, setC] = useState<AttemptComparison>()
  const [problem, setProblem] = useState('')
  useEffect(() => {
    api<AttemptChoice[]>('cloud/compare/attempts?testId=' + encodeURIComponent(testId)).then(
      (list) => {
        setChoices(list)
        // Without a first attempt, offer the one before the second.
        if (!initialA) setA(list.find((x) => x.attemptId !== initialB)?.attemptId ?? '')
      },
      (e) => setProblem((e as Error).message),
    )
  }, [testId])
  useEffect(() => {
    setA(initialA ?? '')
    setB(initialB)
  }, [initialA, initialB])
  useEffect(() => {
    setC(undefined)
    setProblem('')
    if (!a || !b) return
    api<AttemptComparison>('cloud/compare?a=' + a + '&b=' + b).then(setC, (e) =>
      setProblem((e as Error).message),
    )
  }, [a, b])

  const picker = (value: string, set: (v: string) => void, label: string) => (
    <label>
      {label}
      <select value={value} onChange={(e) => set(e.target.value)}>
        <option value="">Choose an attempt…</option>
        {choices.map((x) => (
          <option key={x.attemptId} value={x.attemptId}>
            {choiceLabel(x)}
          </option>
        ))}
      </select>
    </label>
  )
  const differs = (s: AttemptComparison['steps'][number]) =>
    s.a?.status !== s.b?.status || s.a?.actual !== s.b?.actual

  return (
    <div className="table cloud runs compare" aria-label="Compare attempts">
      <div className="tr th">
        <span>
          <Columns2 className="inline" aria-hidden /> Compare attempts
        </span>
        <button className="flat" onClick={onClose} aria-label="Close comparison">
          <X />
        </button>
      </div>
      <div className="row fields pickers">
        {picker(a, setA, 'A (earlier)')}
        {picker(b, setB, 'B')}
      </div>
      {problem && <p className="stop">{problem}</p>}
      {c && (
        <>
          <div className="sides">
            <Side x={c.a} label="A" api={api} />
            <Side x={c.b} label="B" api={api} />
          </div>
          <div className="row env">
            <div className="grow">
              <ChangedInputs title="Changed inputs from A to B" changes={c.changes} />
            </div>
          </div>
          <table className="steps-compare">
            <thead>
              <tr>
                <th scope="col">Step</th>
                <th scope="col">A</th>
                <th scope="col">B</th>
              </tr>
            </thead>
            <tbody>
              {c.steps.map((s, n) => (
                <tr key={s.id} className={differs(s) ? 'differs' : undefined}>
                  <th scope="row">
                    {n + 1}. {s.action}
                    {s.target && <label>{s.target}</label>}
                    {s.inB && (
                      <label className="changes">
                        Edited in B: {s.inB.action}
                        {s.inB.target && ' ' + s.inB.target}
                      </label>
                    )}
                  </th>
                  <td>
                    <Outcome o={s.a} />
                  </td>
                  <td>
                    <Outcome o={s.b} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </div>
  )
}
