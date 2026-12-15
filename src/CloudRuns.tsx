import { useEffect, useRef, useState } from 'react'
import {
  Ban,
  CircleCheck,
  CircleX,
  Clock,
  FileText,
  Columns2,
  LoaderCircle,
  Minus,
  Play,
  Plus,
  RotateCcw,
  ServerCrash,
  Square,
  Unplug,
} from 'lucide-react'
import {
  failedStates,
  poolLabel,
  readEvents,
  type CloudEnvironment,
  type CloudListing,
  type CloudRun,
  type CloudRunItem,
  type CloudRunSummary,
  type RunPreview,
  type RunRequest,
  type RunScope,
  type RunState,
  type StepLink,
  type Suite,
} from './cloud'
import { Destination } from './CloudEnvironments'
import { CloudReport } from './CloudReport'
import { ChangedInputs, CloudCompare, RerunPanel } from './CloudCompare'
import { MAX_CONCURRENCY } from './model'
import { date } from './ui'

type Api = <T = any>(url: string, data?: unknown, method?: string) => Promise<T>

const labels: Record<RunState, string> = {
  queued: 'Queued',
  running: 'Running',
  passed: 'Passed',
  failed: 'Failed',
  cancelled: 'Cancelled',
  infrastructure_error: 'Infrastructure error',
  interrupted: 'Interrupted',
}
const icons: Record<RunState, typeof Clock> = {
  queued: Clock,
  running: LoaderCircle,
  passed: CircleCheck,
  failed: CircleX,
  cancelled: Ban,
  infrastructure_error: ServerCrash,
  interrupted: Unplug,
}

/** A run, item or attempt state: its own icon, colour and words, so it never relies on colour. */
export function StateBadge({ state }: { state: RunState }) {
  const Icon = icons[state]
  return (
    <span className={'status state-' + state}>
      <Icon className={state === 'running' ? 'spin' : undefined} aria-hidden />
      {labels[state]}
    </span>
  )
}

const scopeLabel = (s: RunScope, tests: string[]) =>
  s.kind === 'suite'
    ? 'Suite “' + s.name + '”'
    : s.kind === 'failures'
      ? 'Failures again: ' + tests.join(', ')
      : s.kind === 'rerun'
        ? 'Rerun: ' + tests.join(', ')
        : tests.join(', ')

const countLine = (counts: Partial<Record<RunState, number>>) =>
  (Object.entries(counts) as [RunState, number][])
    .map(([s, n]) => n + ' ' + labels[s].toLowerCase())
    .join(' · ')

type Form = {
  kind: 'test' | 'suite' | 'failures'
  test: string
  version: string
  suite: string
  run: string
  items: string[]
  environment: string
  url: string
  concurrency?: number
}

function request(f: Form): RunRequest | undefined {
  const where: Pick<RunRequest, 'environment' | 'target' | 'concurrency'> = {
    ...(f.environment === 'url'
      ? { target: { baseUrl: f.url } }
      : f.environment === 'same'
        ? {}
        : { environment: { id: f.environment } }),
    ...(f.concurrency ? { concurrency: f.concurrency } : {}),
  }
  if (f.environment === 'url' && !/^https?:\/\/./.test(f.url)) return undefined
  if (f.kind === 'test')
    return f.test
      ? { testId: f.test, ...(f.version ? { version: Number(f.version) } : {}), ...where }
      : undefined
  if (f.kind === 'suite') return f.suite ? { suiteId: f.suite, ...where } : undefined
  return f.run && f.items.length
    ? { failures: { runId: f.run, itemIds: f.items }, ...where }
    : undefined
}

/** Follow a run's server-sent events through the desktop service until it ends. */
function useLiveRun(
  id: string | undefined,
  onEnd: () => void,
  eventsRequest?: (id: string) => { url: string; headers?: Record<string, string> },
) {
  const [run, setRun] = useState<CloudRun>()
  const [live, setLive] = useState(false)
  const ended = useRef(onEnd)
  ended.current = onEnd
  const reqRef = useRef(eventsRequest)
  reqRef.current = eventsRequest
  useEffect(() => {
    setRun(undefined)
    if (!id) return
    const abort = new AbortController()
    let retry: ReturnType<typeof setTimeout>
    const follow = async () => {
      let final = false
      try {
        const target = reqRef.current
          ? reqRef.current(id)
          : { url: '/api/cloud/runs/' + id + '/events', headers: { 'x-mellow': '1' } }
        const res = await fetch(target.url, {
          headers: target.headers,
          signal: abort.signal,
        })
        if (!res.ok || !res.body) throw Error('Live updates unavailable')
        setLive(true)
        await readEvents(res.body, (e) => {
          if (e.event === 'run') setRun(e.data)
          if (e.event === 'end') final = true
        })
      } catch {}
      setLive(false)
      if (final) ended.current()
      else if (!abort.signal.aborted) retry = setTimeout(follow, 2000)
    }
    follow()
    return () => {
      abort.abort()
      clearTimeout(retry)
    }
  }, [id])
  return { run, live }
}

/** Steps of one item: done, current and still to come, each with its state in words. */
function StepProgress({ item }: { item: CloudRunItem }) {
  const attempt = item.attempts.at(-1)
  const reached = attempt?.result?.steps ?? attempt?.progress?.steps ?? []
  const total = item.steps.length
  const current = reached.findIndex((s) => s.status === 'running')
  const done = reached.filter((s) => s.status !== 'running').length
  const at = current >= 0 ? current : reached.length - 1
  const step = item.steps[at]
  return (
    <div className="progress">
      <div
        className="bar"
        role="progressbar"
        aria-label={'Steps of ' + item.name}
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuenow={done}
      >
        {item.steps.map((s, i) => {
          const st = reached[i]?.status ?? 'pending'
          return <i key={s.id} className={'seg ' + st} title={s.action + ' · ' + st} />
        })}
      </div>
      <label>
        {item.status === 'queued'
          ? item.queueAhead
            ? item.queueAhead + ' ahead in the queue'
            : 'Next in the queue'
          : step
            ? (current >= 0
                ? 'Step ' + (at + 1) + ' of ' + total + ': '
                : done + ' of ' + total + ' steps · last: ') +
              step.action +
              (step.target ? ' ' + step.target : '')
            : total + ' steps'}
      </label>
    </div>
  )
}

/** Cloud runs: choose a scope and environment, preview, start, and watch runs live. */
export function CloudRuns({
  api,
  guard,
  link,
  initialRunId,
  eventsRequest,
}: {
  api: Api
  guard: (fn: () => Promise<void>) => Promise<void>
  /** A shared step link: open its run and attempt report at that step. */
  link?: StepLink
  /** Open a specific run ID on mount or change. */
  initialRunId?: string
  /** Override the SSE events endpoint (used by the standalone Cloud Web App). */
  eventsRequest?: (id: string) => { url: string; headers?: Record<string, string> }
}) {
  const [tests, setTests] = useState<CloudListing[]>([])
  const [suites, setSuites] = useState<Suite[]>([])
  const [envs, setEnvs] = useState<CloudEnvironment[]>([])
  const [runs, setRuns] = useState<CloudRunSummary[]>()
  const [source, setSource] = useState<CloudRun>()
  const [form, setForm] = useState<Form>({
    kind: 'test',
    test: '',
    version: '',
    suite: '',
    run: '',
    items: [],
    environment: '',
    url: '',
  })
  const [preview, setPreview] = useState<RunPreview>()
  const [problem, setProblem] = useState('')
  const [open, setOpen] = useState<string | undefined>(initialRunId)
  useEffect(() => {
    if (initialRunId) setOpen(initialRunId)
  }, [initialRunId])
  // The attempt whose report is shown, within the open run.
  const [report, setReport] = useState<string>()
  useEffect(() => setReport(undefined), [open])
  const cancel = (id: string, itemIds?: string[]) =>
    guard(async () => {
      await api('cloud/runs/' + id + '/cancel', itemIds ? { itemIds } : {})
    })
  const [rerun, setRerun] = useState<{ itemIds?: string[] }>()
  const [compare, setCompare] = useState<{ testId: string; a?: string; b: string }>()
  const loadRuns = () => api<CloudRunSummary[]>('cloud/runs?limit=20').then(setRuns)
  const { run, live } = useLiveRun(open, () => void loadRuns().catch(() => {}), eventsRequest)
  // Keep the recent list in step with the live run's status.
  useEffect(() => {
    if (run) loadRuns().catch(() => {})
  }, [run?.id, run?.status])
  useEffect(() => setRerun(undefined), [open])
  // A shared step link opens only if the cloud lets this member read the run (any role).
  const [shared, setShared] = useState<StepLink>()
  const [linkProblem, setLinkProblem] = useState('')
  useEffect(() => {
    if (!link) return
    api<CloudRun>('cloud/runs/' + link.runId).then(
      (r) => {
        if (!r.items.some((i) => i.attempts.some((a) => a.id === link.attemptId)))
          return setLinkProblem('The shared step’s attempt is not part of this run.')
        setShared(link)
        setOpen(r.id)
      },
      (e) => setLinkProblem('You cannot open the shared step: ' + (e as Error).message),
    )
  }, [])
  useEffect(() => {
    if (shared && run?.id === shared.runId) setReport(shared.attemptId)
  }, [run?.id])
  const finished = (s: RunState) => s !== 'queued' && s !== 'running'

  useEffect(() => {
    Promise.all([
      api<CloudListing[]>('cloud/tests').then(setTests),
      api<Suite[]>('cloud/suites').then(setSuites),
      api<CloudEnvironment[]>('cloud/environments').then((e) => {
        setEnvs(e)
        setForm((f) => ({ ...f, environment: f.environment || (e[0]?.id ?? 'url') }))
      }),
      loadRuns(),
    ]).catch((e) => setProblem((e as Error).message))
  }, [])

  // Failed items of the chosen earlier run, all selected by default.
  useEffect(() => {
    setSource(undefined)
    if (form.kind !== 'failures' || !form.run) return
    api<CloudRun>('cloud/runs/' + form.run).then((r) => {
      setSource(r)
      setForm((f) => ({
        ...f,
        items: r.items.filter((i) => failedStates.includes(i.status)).map((i) => i.id),
      }))
    })
  }, [form.kind, form.run])

  // Preview whatever is chosen; starting uses the same request.
  const body = request(form)
  const key = JSON.stringify(body)
  useEffect(() => {
    setPreview(undefined)
    setProblem('')
    if (!body) return
    let stale = false
    const t = setTimeout(() => {
      api<RunPreview>('cloud/runs/preview', body).then(
        (p) => !stale && setPreview(p),
        (e) => !stale && setProblem((e as Error).message),
      )
    }, 250)
    return () => {
      stale = true
      clearTimeout(t)
    }
  }, [key])

  const set = (patch: Partial<Form>) => setForm((f) => ({ ...f, ...patch }))
  const failedRuns = runs?.filter((r) => failedStates.some((s) => r.counts[s])) ?? []
  const test = tests.find((t) => t.id === form.test)

  return (
    <>
      {linkProblem && <p className="stop">{linkProblem}</p>}
      <div className="table cloud runs">
        <div className="tr th">
          <span>Start a cloud run</span>
        </div>
        <form
          className="env start"
          onSubmit={(e) => {
            e.preventDefault()
            if (!body) return
            guard(async () => {
              const r = await api<CloudRun>('cloud/runs', body)
              setOpen(r.id)
              await loadRuns()
            })
          }}
        >
          <fieldset className="row scope">
            <legend className="sr-only">Scope</legend>
            {(
              [
                ['test', 'One test'],
                ['suite', 'Suite'],
                ['failures', 'Failures of a run'],
              ] as const
            ).map(([kind, label]) => (
              <label key={kind} className={'choice' + (form.kind === kind ? ' selected' : '')}>
                <input
                  type="radio"
                  name="scope"
                  checked={form.kind === kind}
                  onChange={() =>
                    set({
                      kind,
                      environment:
                        kind === 'failures'
                          ? 'same'
                          : form.environment === 'same'
                            ? (envs[0]?.id ?? 'url')
                            : form.environment,
                    })
                  }
                />
                {label}
              </label>
            ))}
          </fieldset>
          <div className="row fields">
            {form.kind === 'test' && (
              <>
                <label className="grow">
                  Test
                  <select
                    value={form.test}
                    onChange={(e) => set({ test: e.target.value, version: '' })}
                  >
                    <option value="">Choose a published test…</option>
                    {tests.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Version
                  <select value={form.version} onChange={(e) => set({ version: e.target.value })}>
                    <option value="">Latest{test ? ' (v' + test.latest + ')' : ''}</option>
                    {test?.versions.map((v) => (
                      <option key={v.number} value={v.number}>
                        v{v.number}
                      </option>
                    ))}
                  </select>
                </label>
              </>
            )}
            {form.kind === 'suite' && (
              <label className="grow">
                Suite
                <select value={form.suite} onChange={(e) => set({ suite: e.target.value })}>
                  <option value="">{suites.length ? 'Choose a suite…' : 'No suites yet'}</option>
                  {suites.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name} ({s.tests.length} tests)
                    </option>
                  ))}
                </select>
              </label>
            )}
            {form.kind === 'failures' && (
              <label className="grow">
                Run
                <select value={form.run} onChange={(e) => set({ run: e.target.value, items: [] })}>
                  <option value="">
                    {failedRuns.length ? 'Choose a run with failures…' : 'No runs with failures'}
                  </option>
                  {failedRuns.map((r) => (
                    <option key={r.id} value={r.id}>
                      {date(r.created)} · {scopeLabel(r.scope, r.tests)} · {countLine(r.counts)}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label>
              Environment
              <select
                value={form.environment}
                onChange={(e) => set({ environment: e.target.value })}
              >
                {form.kind === 'failures' && <option value="same">Same as that run</option>}
                {envs.map((e) => (
                  <option key={e.id} value={e.id}>
                    {e.name} (revision {e.revision})
                  </option>
                ))}
                <option value="url">Ad-hoc URL…</option>
              </select>
            </label>
            {form.environment === 'url' && (
              <label className="grow">
                Base URL
                <input
                  type="url"
                  placeholder="https://staging.example.com"
                  value={form.url}
                  onChange={(e) => set({ url: e.target.value })}
                />
              </label>
            )}
            <div className="field">
              <span className="field-label">Parallel</span>
              <div className="stepper" role="group" aria-label="Parallel cloud tests">
                <button
                  type="button"
                  aria-label="Decrease parallel cloud tests"
                  disabled={(form.concurrency ?? preview?.queue.concurrency ?? 2) <= 1}
                  onClick={() =>
                    set({
                      concurrency: Math.max(
                        1,
                        (form.concurrency ?? preview?.queue.concurrency ?? 2) - 1,
                      ),
                    })
                  }
                >
                  <Minus />
                </button>
                <span className="stepper-value" aria-live="polite">
                  {form.concurrency ?? preview?.queue.concurrency ?? 2}
                </span>
                <button
                  type="button"
                  aria-label="Increase parallel cloud tests"
                  disabled={
                    (form.concurrency ?? preview?.queue.concurrency ?? 2) >= MAX_CONCURRENCY
                  }
                  onClick={() =>
                    set({
                      concurrency: Math.min(
                        MAX_CONCURRENCY,
                        (form.concurrency ?? preview?.queue.concurrency ?? 2) + 1,
                      ),
                    })
                  }
                >
                  <Plus />
                </button>
              </div>
            </div>
          </div>
          {source && (
            <fieldset className="failures">
              <legend>Failed tests to run again</legend>
              {source.items
                .filter((i) => failedStates.includes(i.status))
                .map((i) => (
                  <label key={i.id} className="row">
                    <input
                      type="checkbox"
                      checked={form.items.includes(i.id)}
                      onChange={(e) =>
                        set({
                          items: e.target.checked
                            ? [...form.items, i.id]
                            : form.items.filter((x) => x !== i.id),
                        })
                      }
                    />
                    {i.name} v{i.version} <StateBadge state={i.status} />
                  </label>
                ))}
            </fieldset>
          )}
          {preview && (
            <div className="preview" aria-label="Run preview">
              <div className="row facts">
                <div>
                  <small>Tests</small>
                  {preview.items.map((i) => (
                    <p key={i.testId + i.version}>
                      {i.name} <b>v{i.version}</b>
                      <label>
                        {i.pinned
                          ? i.version === i.latest
                            ? 'pinned, latest'
                            : 'pinned, latest is v' + i.latest
                          : 'latest'}
                      </label>
                    </p>
                  ))}
                </div>
                <div>
                  <small>Browser</small>
                  <p>
                    Chromium {preview.browser.version ?? '(version reported by the first run)'}
                    {preview.browser.runner && <label>{preview.browser.runner}</label>}
                  </p>
                </div>
                <div>
                  <small>Workers</small>
                  <p>
                    {poolLabel(preview.workerPool)}
                    <label>
                      {preview.workerPool
                        ? 'Your workers with a token for this pool'
                        : "Mellow's hosted workers run it"}
                    </label>
                  </p>
                </div>
                <div>
                  <small>Queue</small>
                  <p>
                    {preview.queue.ahead
                      ? 'Position ' +
                        preview.queue.position +
                        ' · ' +
                        preview.queue.ahead +
                        ' ahead'
                      : preview.queue.running < preview.queue.concurrency
                        ? 'Starts when a worker is free'
                        : 'Next, after a running test'}
                    <label>
                      {preview.queue.running} of {preview.queue.concurrency} running in this
                      environment
                    </label>
                  </p>
                </div>
              </div>
              {preview.environment ? (
                <Destination d={preview.environment} />
              ) : (
                <div className="row env">
                  <div className="grow">
                    Runs go to {preview.target.baseUrl}
                    <label>
                      Ad-hoc target · allowed hosts: {preview.target.allowedHosts.join(', ')}
                    </label>
                  </div>
                </div>
              )}
            </div>
          )}
          {problem && <p className="stop">{problem}</p>}
          <div className="row">
            <div className="grow" />
            <button className="primary" disabled={!preview}>
              <Play /> Start run
              {preview && preview.items.length > 1 ? ' (' + preview.items.length + ' tests)' : ''}
            </button>
          </div>
        </form>
      </div>

      {open && (
        <div className="table cloud runs" aria-live="polite">
          <div className="tr th">
            <span>Run {live ? '· live' : ''}</span>
          </div>
          {!run ? (
            <p className="empty">Loading run…</p>
          ) : (
            <>
              <div className="row env">
                <StateBadge state={run.status} />
                <div className="grow">
                  {scopeLabel(
                    run.scope,
                    run.items.map((i) => i.name),
                  )}
                  <label>
                    {run.environmentName
                      ? run.environmentName + ' revision ' + run.environmentRevision
                      : 'Ad-hoc target'}{' '}
                    · {run.target.baseUrl} · {poolLabel(run.workerPool)} · {date(run.created)} ·{' '}
                    {countLine(run.counts)}
                  </label>
                </div>
                {['queued', 'running'].includes(run.status) && (
                  <button className="stop" onClick={() => cancel(run.id)}>
                    <Square /> Cancel run
                  </button>
                )}
                {finished(run.status) && (
                  <button onClick={() => setRerun({})}>
                    <RotateCcw /> Rerun
                  </button>
                )}
                {!['queued', 'running'].includes(run.status) &&
                  run.items.some((i) => failedStates.includes(i.status)) && (
                    <button
                      onClick={() => set({ kind: 'failures', run: run.id, environment: 'same' })}
                    >
                      <RotateCcw /> Run failures again
                    </button>
                  )}
              </div>
              {['queued', 'running'].includes(run.status) && (
                <p className="note" role="note">
                  Cancelling stops each test before its next step and keeps the evidence collected
                  so far. Anything already sent to the application, such as a submitted form or a
                  request in flight, may still complete there.
                </p>
              )}
              {rerun && (
                <RerunPanel
                  api={api}
                  guard={guard}
                  run={run}
                  itemIds={rerun.itemIds}
                  envs={envs}
                  onClose={() => setRerun(undefined)}
                  onStarted={(r) => {
                    setOpen(r.id)
                    loadRuns().catch(() => {})
                  }}
                />
              )}
              {run.items.map((i) => {
                const last = i.attempts.at(-1)
                const active = i.status === 'queued' || i.status === 'running'
                return (
                  <div className="row env item" key={i.id}>
                    <StateBadge state={i.status} />
                    <div className="grow">
                      {i.name} <b>v{i.version}</b>
                      {i.attempts.length > 1 && (
                        <span className="chip">attempt {i.attempts.length}</span>
                      )}
                      <StepProgress item={i} />
                      {last?.state === 'running' && last.cancelRequested ? (
                        <label>Cancelling · stopping before the next step…</label>
                      ) : (
                        last?.error && <label className="stop">{last.error}</label>
                      )}
                      {i.attempts.some((a) => !['queued', 'running'].includes(a.state)) && (
                        <div className="row attempts">
                          {i.attempts
                            .filter((a) => !['queued', 'running'].includes(a.state))
                            .map((a) => (
                              <button
                                key={a.id}
                                className={'link' + (report === a.id ? ' selected' : '')}
                                aria-pressed={report === a.id}
                                onClick={() => setReport(report === a.id ? undefined : a.id)}
                              >
                                <FileText aria-hidden />
                                {i.attempts.length > 1
                                  ? 'Attempt ' + a.number + ' report'
                                  : 'Report'}
                              </button>
                            ))}
                        </div>
                      )}
                      {i.changes && <ChangedInputs changes={i.changes} />}
                    </div>
                    {active && run.items.length > 1 && !last?.cancelRequested && (
                      <button title={'Cancel ' + i.name} onClick={() => cancel(run.id, [i.id])}>
                        <Square /> Cancel
                      </button>
                    )}
                    {last && finished(i.status) && (
                      <div className="actions">
                        {i.sourceAttemptId ? (
                          <button
                            onClick={() =>
                              setCompare({ testId: i.testId, a: i.sourceAttemptId!, b: last.id })
                            }
                          >
                            <Columns2 /> Compare with original
                          </button>
                        ) : (
                          <button onClick={() => setCompare({ testId: i.testId, b: last.id })}>
                            <Columns2 /> Compare
                          </button>
                        )}
                        {run.items.length > 1 && (
                          <button onClick={() => setRerun({ itemIds: [i.id] })}>
                            <RotateCcw /> Rerun this test
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )
              })}
            </>
          )}
        </div>
      )}

      {run &&
        report &&
        run.id === open &&
        (() => {
          const item = run.items.find((i) => i.attempts.some((a) => a.id === report))
          const attempt = item?.attempts.find((a) => a.id === report)
          return (
            item &&
            attempt && (
              <CloudReport
                key={attempt.id}
                api={api}
                runId={run.id}
                attempt={attempt}
                name={item.name}
                steps={item.steps}
                step={shared?.attemptId === attempt.id ? shared.stepId : undefined}
                onClose={() => setReport(undefined)}
              />
            )
          )
        })()}
      {compare && (
        <CloudCompare
          api={api}
          testId={compare.testId}
          a={compare.a}
          b={compare.b}
          onClose={() => setCompare(undefined)}
        />
      )}

      <div className="table cloud runs">
        <div className="tr th">
          <span>Recent cloud runs</span>
        </div>
        {runs?.map((r) => (
          <button
            key={r.id}
            className={'row env flat recent' + (open === r.id ? ' selected' : '')}
            aria-current={open === r.id}
            onClick={() => setOpen(r.id)}
          >
            <StateBadge state={r.status} />
            <div className="grow">
              {scopeLabel(r.scope, r.tests)}
              <label>
                {date(r.created)} · {r.environmentName ?? r.baseUrl} · {countLine(r.counts)}
              </label>
            </div>
          </button>
        ))}
        {runs && !runs.length && <p className="empty">No cloud runs yet.</p>}
      </div>
    </>
  )
}
