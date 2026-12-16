import { useEffect, useRef, useState } from 'react'
import {
  Ban,
  CircleCheck,
  CircleX,
  Clock,
  FileText,
  Columns2,
  GitCommitHorizontal,
  GitPullRequest,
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
  type CloudRunSource,
  type CloudRunSummary,
  type RunPreview,
  type RunRequest,
  type RunScope,
  type RunState,
  type StepLink,
  type Suite,
} from './cloud'
import { ms } from './RequestPanel'
import { CaseDetails, itemLabel } from './CloudCases'
import { Destination, ZoneField } from './CloudEnvironments'
import { CloudReport } from './CloudReport'
import { ChangedInputs, CloudCompare, RerunPanel } from './CloudCompare'
import { MAX_CONCURRENCY, excerptLine, type BodyExcerpts } from './model'
import {
  ExcerptFields,
  excerptDraft,
  excerptProblem,
  noExcerpts,
  parseExcerpts,
  validExcerpts,
  type ExcerptDraft,
} from './ExcerptApproval'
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

/** `acme/storefront · PR #77 · main · 9f3c2a1 · “Rework basket API error handling”` */
export function sourceLine(s: CloudRunSource) {
  const message = s.commitMessage?.split('\n')[0].trim()
  return [
    s.repo,
    s.prNumber != null && 'PR #' + s.prNumber,
    s.branch,
    s.commitSha?.slice(0, 7),
    message && '“' + (message.length > 80 ? message.slice(0, 79) + '…' : message) + '”',
  ]
    .filter(Boolean)
    .join(' · ')
}

/** The push or pull request that queued a webhook-triggered run, linking to it when `link` is set
 * (not inside another interactive element such as a row button). */
export function RunSource({ source, link = true }: { source: CloudRunSource; link?: boolean }) {
  const Icon = source.prNumber != null ? GitPullRequest : GitCommitHorizontal
  const text = sourceLine(source)
  const url = source.commitUrl && /^https?:\/\//i.test(source.commitUrl) ? source.commitUrl : null
  const title =
    (source.provider === 'github' ? 'GitHub' : 'Azure DevOps') +
    (source.prNumber != null ? ' pull request' : ' push') +
    (source.actor ? ' by ' + source.actor : '')
  return (
    <span className="run-source" title={title}>
      <Icon size={14} aria-hidden />
      {link && url ? (
        <a href={url} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>
          {text}
        </a>
      ) : (
        <span>{text}</span>
      )}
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

/** A passed subset must stay distinguishable from a run of every included case. */
function PartialCoverage({ items }: Pick<CloudRun, 'items'>) {
  const groups = new Map<string, { name: string; total: number; ids: Set<string> }>()
  for (const { testId, name, version, caseInfo } of items) {
    if (!caseInfo?.total) continue
    const key = testId + '/' + version
    const group = groups.get(key) ?? { name, total: caseInfo.total, ids: new Set<string>() }
    group.ids.add(caseInfo.id)
    groups.set(key, group)
  }
  return [...groups].map(
    ([key, group]) =>
      group.ids.size < group.total && (
        <label key={key}>
          Partial coverage · {group.name} · {group.ids.size} of {group.total} included cases
        </label>
      ),
  )
}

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
  caseIds?: string[]
  timeZone: string
  environment: string
  url: string
  concurrency?: number
  excerpts: ExcerptDraft
  /** Failures of an earlier run: its approval, kept unless the tester changes it. */
  inherited?: BodyExcerpts | null
}

function request(f: Form): RunRequest | undefined {
  const approval = parseExcerpts(f.excerpts)
  if (excerptProblem(approval)) return undefined
  const changed =
    f.kind !== 'failures' || JSON.stringify(approval) !== JSON.stringify(f.inherited ?? null)
  const where: Pick<RunRequest, 'environment' | 'target' | 'concurrency' | 'bodyExcerpts'> = {
    ...(changed && (approval || f.kind === 'failures')
      ? { bodyExcerpts: validExcerpts(approval) }
      : {}),
    ...(f.environment === 'url'
      ? { target: { baseUrl: f.url, timeZone: f.timeZone.trim() } }
      : f.environment === 'same'
        ? {}
        : { environment: { id: f.environment } }),
    ...(f.concurrency ? { concurrency: f.concurrency } : {}),
  }
  if (f.environment === 'url' && !/^https?:\/\/./.test(f.url)) return undefined
  if (f.kind === 'test')
    return f.test && f.caseIds?.length !== 0
      ? {
          testId: f.test,
          caseIds: f.caseIds,
          ...(f.version ? { version: Number(f.version) } : {}),
          ...where,
        }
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
        aria-label={'Steps of ' + itemLabel(item)}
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
    timeZone: 'UTC',
    environment: '',
    url: '',
    excerpts: noExcerpts,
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
  const [compare, setCompare] = useState<{
    testId: string
    caseId?: string
    a?: string
    b: string
  }>()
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
    // An earlier run's approval applies to its failures only, never to a fresh run.
    if (form.kind !== 'failures')
      setForm((f) =>
        f.inherited === undefined ? f : { ...f, excerpts: noExcerpts, inherited: undefined },
      )
    if (form.kind !== 'failures' || !form.run) return
    let stale = false
    api<CloudRun>('cloud/runs/' + form.run).then(
      (r) => {
        if (stale) return
        setSource(r)
        setForm((f) => ({
          ...f,
          items: r.items.filter((i) => failedStates.includes(i.status)).map((i) => i.id),
          excerpts: excerptDraft(r.bodyExcerpts),
          inherited: r.bodyExcerpts,
        }))
      },
      (e) => !stale && setProblem((e as Error).message),
    )
    return () => {
      stale = true
    }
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
  const cases =
    form.kind === 'test'
      ? test?.versions.find((v) => v.number === (Number(form.version) || test.latest))?.cases
      : undefined
  const rows =
    cases?.dataset.rows.filter((r) => !cases.included || cases.included.includes(r.id)) ?? []
  const selected = form.caseIds ?? rows.map((r) => r.id)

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
            if (!body || !preview) return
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
                    onChange={(e) => set({ test: e.target.value, version: '', caseIds: undefined })}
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
                  <select
                    value={form.version}
                    onChange={(e) => set({ version: e.target.value, caseIds: undefined })}
                  >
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
                    {e.name} (revision {e.revision} · {e.timeZone ?? 'UTC'})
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
            {form.environment === 'url' && (
              <ZoneField value={form.timeZone} onChange={(timeZone) => set({ timeZone })} />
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
          {cases && (
            <fieldset className="failures">
              <legend>
                Cases for this run · {selected.length} of {rows.length} included
              </legend>
              <button type="button" onClick={() => set({ caseIds: undefined })}>
                Select all included
              </button>
              <button type="button" onClick={() => set({ caseIds: [] })}>
                Clear selection
              </button>
              {rows.map((row) => (
                <label key={row.id} className="row">
                  <input
                    type="checkbox"
                    checked={selected.includes(row.id)}
                    onChange={(e) =>
                      set({
                        caseIds: e.target.checked
                          ? [...selected, row.id]
                          : selected.filter((id) => id !== row.id),
                      })
                    }
                  />
                  {row.label}
                </label>
              ))}
            </fieldset>
          )}
          {source && (
            <fieldset className="failures">
              <legend>Failed executions to run again</legend>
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
                    {itemLabel(i)} v{i.version} <StateBadge state={i.status} />
                  </label>
                ))}
            </fieldset>
          )}
          <ExcerptFields value={form.excerpts} onChange={(excerpts) => set({ excerpts })} />
          {preview && (
            <div className="preview" aria-label="Run preview">
              <div className="row facts">
                <div>
                  <small>Executions ({preview.items.length})</small>
                  {preview.items.map((i, n) => (
                    <p key={n}>
                      {itemLabel(i)} <b>v{i.version}</b>
                      <CaseDetails info={i.caseInfo} />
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
              <div className="row env">
                <div className="grow">
                  Response excerpts:{' '}
                  {preview.bodyExcerpts ? excerptLine(preview.bodyExcerpts) : 'none'}
                  <label>Redacted JSON and plain text responses under these prefixes</label>
                </div>
              </div>
              {preview.environment ? (
                <Destination d={preview.environment} />
              ) : (
                <div className="row env">
                  <div className="grow">
                    Runs go to {preview.target.baseUrl}
                    <label>
                      Ad-hoc target · {preview.target.timeZone ?? 'UTC'} · allowed hosts:{' '}
                      {preview.target.allowedHosts.join(', ')}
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
              {preview && preview.items.length > 1
                ? ' (' + preview.items.length + ' executions)'
                : ''}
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
                  {scopeLabel(run.scope, [...new Set(run.items.map((i) => i.name))])}
                  {run.source && <RunSource source={run.source} />}
                  <PartialCoverage items={run.items} />
                  <label>
                    {run.environmentName
                      ? run.environmentName + ' revision ' + run.environmentRevision
                      : 'Ad-hoc target'}{' '}
                    · {run.target.baseUrl} · {run.target.timeZone ?? 'UTC'} ·{' '}
                    {poolLabel(run.workerPool)} · {date(run.created)} · {countLine(run.counts)}
                  </label>
                  {run.bodyExcerpts && (
                    <label>Response excerpts approved for {excerptLine(run.bodyExcerpts)}</label>
                  )}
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
                  key={JSON.stringify(rerun.itemIds)}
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
                      {itemLabel(i)} <b>v{i.version}</b>
                      <CaseDetails info={i.caseInfo} />
                      {i.attempts.length > 1 && (
                        <span className="chip">attempt {i.attempts.length}</span>
                      )}
                      {last?.result && i.caseInfo && (
                        <>
                          <label>{ms(last.result.duration)}</label>
                          {last.result.steps.map(
                            (s, n) =>
                              s.expected !== undefined && (
                                <label key={n}>
                                  Expected {s.expected} · Saw {s.actual}
                                </label>
                              ),
                          )}
                        </>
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
                      <button
                        title={'Cancel ' + itemLabel(i)}
                        onClick={() => cancel(run.id, [i.id])}
                      >
                        <Square /> Cancel
                      </button>
                    )}
                    {last && finished(i.status) && (
                      <div className="actions">
                        {i.sourceAttemptId ? (
                          <button
                            onClick={() =>
                              setCompare({
                                testId: i.testId,
                                caseId: i.caseInfo?.id,
                                a: i.sourceAttemptId!,
                                b: last.id,
                              })
                            }
                          >
                            <Columns2 /> Compare with original
                          </button>
                        ) : (
                          <button
                            onClick={() =>
                              setCompare({ testId: i.testId, caseId: i.caseInfo?.id, b: last.id })
                            }
                          >
                            <Columns2 /> Compare
                          </button>
                        )}
                        {run.items.length > 1 && (
                          <button onClick={() => setRerun({ itemIds: [i.id] })}>
                            <RotateCcw /> Rerun this {i.caseInfo ? 'case' : 'test'}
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
                caseInfo={item.caseInfo}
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
          key={compare.b}
          caseId={compare.caseId}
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
              {r.source && <RunSource source={r.source} link={false} />}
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
