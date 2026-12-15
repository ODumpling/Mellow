import { useEffect, useRef, useState } from 'react'
import { Ban, Camera, Check, CircleSlash, Link2, SkipForward, Unplug, X } from 'lucide-react'
import { stepLinkHash, type CloudAttempt, type RunState } from './cloud'
import { outcome } from './checks'
import { describeTarget } from './definition'
import type { Scope } from './evidence'
import type { RequestInfo } from './model'
import type { ReportIndex } from './report'
import { RequestPanel, ms } from './RequestPanel'
import { StateBadge } from './CloudRuns'
import { date } from './ui'

// Report of one cloud attempt, from its evidence manifest (cloud/evidence.ts, proxied by the
// desktop service). Opens at the focus step (the failure, or the step a cancel interrupted),
// loads that step's screenshot and requests first, its neighbours next and the rest on demand.
// Steps a cancel or failure kept from running are marked as not run. Evidence left out to stay
// under the size cap is counted. Attempts without detailed evidence (passing, or expired) show
// their per-step summary only.

type Api = <T = any>(url: string, data?: unknown, method?: string) => Promise<T>

type ScopeEvidence = {
  requests: number
  objects: { requests?: string; image?: string }
  omitted?: ('requests' | 'image')[]
}
type Omitted = { images: number; requestChunks: number; requests: number; capture?: boolean }
/** The attempt's evidence manifest as the desktop service serves it. */
export type AttemptEvidence = {
  runId: string
  attemptId: string
  state: RunState
  summary: CloudAttempt['result']
  detailed: boolean
  reason?: string
  created?: number
  expired?: number
  linksExpire?: number
  omitted?: Omitted
  index?: ReportIndex & {
    format: 1
    focus?: number
    evidence: Record<string, ScopeEvidence>
    omitted: Omitted
  }
  objects?: { name: string; kind: 'requests' | 'image'; url: string }[]
}

const scopeKey = (s: Scope) => String(s)

export function CloudReport({
  api,
  runId,
  attempt,
  name,
  steps,
  step,
  onClose,
}: {
  api: Api
  runId: string
  attempt: CloudAttempt
  /** Test name and its steps as published (for summaries without detailed evidence). */
  name: string
  steps: { id: string; action: string; target: string }[]
  /** Stable ID of the step to open at, from a shared step link. */
  step?: string
  onClose: () => void
}) {
  const [shareLink, setShareLink] = useState('')
  const [m, setM] = useState<AttemptEvidence>()
  const [problem, setProblem] = useState('')
  const [cursor, seek] = useState<number>()
  const [requests, setRequests] = useState<Record<string, RequestInfo[]>>({})
  const [failed, setFailed] = useState<Record<string, boolean>>({})
  // Screenshots as object URLs: the desktop service only serves requests that carry x-mellow.
  const [images, setImages] = useState<Record<string, string>>({})
  const loading = useRef(new Set<string>())
  const urls = useRef<string[]>([])
  useEffect(() => () => urls.current.forEach((u) => URL.revokeObjectURL(u)), [])
  const path = 'cloud/runs/' + runId + '/attempts/' + attempt.id + '/evidence'

  useEffect(() => {
    setM(undefined)
    setRequests({})
    setFailed({})
    setImages({})
    seek(undefined)
    loading.current.clear()
    api<AttemptEvidence>(path).then(setM, (e) => setProblem((e as Error).message))
  }, [path])

  /** The manifest, refetched once its links have expired. */
  async function fresh() {
    if (m && m.linksExpire && Date.now() < m.linksExpire - 5000) return m
    const next = await api<AttemptEvidence>(path)
    setM(next)
    return next
  }
  /** Fetch one evidence object by name through its (fresh) link. */
  async function object(name: string) {
    const url = (await fresh()).objects?.find((o) => o.name === name)?.url
    if (!url) throw Error('Missing evidence object')
    const res = await fetch(url, { headers: { 'x-mellow': '1' } })
    if (!res.ok) throw Error('Evidence unavailable')
    return res
  }
  /** Fetch one scope's request records and screenshot once. */
  async function load(scope: Scope) {
    const key = scopeKey(scope)
    const ev = m?.index?.evidence[key]
    if (!ev) return
    const image = ev.objects.image
    if (image && !loading.current.has(image)) {
      loading.current.add(image)
      object(image)
        .then((res) => res.blob())
        .then(
          (blob) => {
            const url = URL.createObjectURL(blob)
            urls.current.push(url)
            setImages((i) => ({ ...i, [image]: url }))
          },
          () => loading.current.delete(image),
        )
    }
    if (loading.current.has(key)) return
    const name = ev.objects.requests
    if (!name) return void setRequests((r) => ({ ...r, [key]: r[key] ?? [] }))
    loading.current.add(key)
    try {
      const body = (await (await object(name)).json()) as { requests: RequestInfo[] }
      setRequests((r) => ({ ...r, [key]: body.requests }))
      setFailed((f) => ({ ...f, [key]: false }))
    } catch {
      loading.current.delete(key)
      setFailed((f) => ({ ...f, [key]: true }))
    }
  }

  const index = m?.index
  const executed = index?.frames.length ?? 0
  const focus = index ? (index.focus ?? Math.max(0, executed - 1)) : 0
  const at = Math.min(cursor ?? focus, Math.max(0, executed - 1))
  // A shared link opens at its step when that step ran.
  useEffect(() => {
    const i = index?.test.steps.findIndex((s) => s.id === step) ?? -1
    if (i >= 0 && index?.frames[i]) seek(i)
  }, [m?.attemptId])
  const stepId = m?.detailed ? index?.test.steps[at]?.id : undefined
  useEffect(() => setShareLink(''), [stepId])
  /** Link to this step for other members of the project; the cloud checks their access. */
  function share() {
    const url =
      location.origin +
      location.pathname +
      stepLinkHash({ runId, attemptId: attempt.id, stepId: stepId! })
    setShareLink(url)
    navigator.clipboard?.writeText(url).catch(() => {})
  }
  // Focus step first, then its neighbours; other steps load when selected.
  useEffect(() => {
    if (!index?.frames[at]) return
    void load(at).then(() => {
      for (const n of [at - 1, at + 1]) if (index.frames[n]) void load(n)
    })
  }, [m?.attemptId, !!index, at])

  const close = (
    <button onClick={onClose} aria-label="Close report">
      <X /> Close
    </button>
  )
  const header = (
    <div className="row env">
      <StateBadge state={attempt.state} />
      <div className="grow">
        {name} · attempt {attempt.number}
        <label>
          {date(attempt.created)}
          {attempt.result ? ' · ' + ms(attempt.result.duration) : ''}
          {attempt.runnerVersion ? ' · ' + attempt.runnerVersion : ''}
        </label>
      </div>
      {stepId && (
        <button onClick={share}>
          <Link2 /> Share step {at + 1}
        </button>
      )}
      {close}
      {shareLink && (
        <input
          readOnly
          aria-label="Step link"
          value={shareLink}
          onFocus={(e) => e.target.select()}
        />
      )}
    </div>
  )
  if (problem)
    return (
      <div className="table cloud runs report-cloud" aria-label="Attempt report">
        {header}
        <p className="stop empty">{problem}</p>
      </div>
    )
  if (!m)
    return (
      <div className="table cloud runs report-cloud" aria-label="Attempt report">
        {header}
        <p className="empty">Loading report…</p>
      </div>
    )

  if (!index || !m.detailed) {
    const reached = m.summary?.steps ?? []
    return (
      <div className="table cloud runs report-cloud" aria-label="Attempt report">
        {header}
        <p className="note">
          {m.expired
            ? 'Detailed evidence expired on ' + date(m.expired) + '. The step summary remains.'
            : m.state === 'passed'
              ? 'Passing attempts keep a step summary only. Start a diagnostic run for screenshots and requests.'
              : 'No detailed evidence was recorded for this attempt.'}
        </p>
        {steps.map((s, i) => (
          <div className="line" key={s.id}>
            <div className="grow">
              {i + 1}. {s.action}
              <label>{s.target}</label>
              {reached[i]?.error && <label className="outcome">{reached[i].error}</label>}
            </div>
            <em className={emClass[reached[i]?.status ?? ''] ?? 'Skipped'}>
              {reached[i] ? statusWords[reached[i].status] : notRun(m.state)}
            </em>
          </div>
        ))}
      </div>
    )
  }

  const defined = index.test.steps
  const frame = index.frames[at]
  const ev = index.evidence[scopeKey(at)]
  const image = ev?.objects.image && images[ev.objects.image]
  const interrupted = index.frames.findIndex((f) => f.interrupted)
  const notRunCount = defined.length - executed
  const o = index.omitted
  const scoped = (s: 'setup' | 'teardown') => ({
    count: s === 'setup' ? index.setup : index.teardown,
    list: requests[s],
  })
  return (
    <div className="table cloud runs report-cloud" aria-label="Attempt report">
      {header}
      {m.state === 'cancelled' && (
        <div className="row env warn">
          <Ban aria-hidden />
          <div className="grow">
            Cancelled
            {interrupted >= 0
              ? ' during step ' + (interrupted + 1)
              : executed
                ? ' after step ' + executed
                : ' before the first step'}
            {notRunCount > 0 &&
              ' · ' + notRunCount + ' step' + (notRunCount > 1 ? 's' : '') + ' not run'}
            <label>
              Evidence collected until then is kept. Anything already sent to the application, such
              as a submitted form or a request in flight, may still have completed there.
            </label>
          </div>
        </div>
      )}
      {index.error && <div className="error">{index.error}</div>}
      {(o.images > 0 || o.requestChunks > 0 || o.capture) && (
        <p className="note">
          Some evidence was left out to stay under the size limit:{' '}
          {[
            o.images && o.images + ' screenshot' + (o.images > 1 ? 's' : ''),
            o.requestChunks &&
              o.requests +
                ' request' +
                (o.requests !== 1 ? 's' : '') +
                ' in ' +
                o.requestChunks +
                ' step' +
                (o.requestChunks > 1 ? 's' : ''),
            o.capture && 'screenshots the runner could not capture',
          ]
            .filter(Boolean)
            .join(' · ')}
          .
        </p>
      )}
      <div className="report">
        <div className="card">
          <h3>
            Steps <span className="count">{defined.length}</span>
          </h3>
          {defined.map((s, i) => {
            const f = index.frames[i]
            return (
              <button
                key={s.id ?? i}
                disabled={!f}
                className={'line ' + (f && i === at ? 'current' : '')}
                aria-current={f && i === at ? 'step' : undefined}
                onClick={() => seek(i)}
              >
                {!f ? (
                  <CircleSlash aria-hidden />
                ) : f.skipped ? (
                  <SkipForward aria-hidden />
                ) : f.interrupted ? (
                  <Unplug aria-hidden color="#8a3a74" />
                ) : f.error ? (
                  <X aria-hidden color="#be362d" />
                ) : (
                  <Check aria-hidden color="#008464" />
                )}
                <div className="grow">
                  {i + 1}. {s.action}
                  <label>{describeTarget(s.target)}</label>
                  {f?.error && f.expected !== undefined && (
                    <label className="outcome">{outcome(f.expected, f.actual ?? '')}</label>
                  )}
                  {!f && <em className="Skipped">{notRun(m.state)}</em>}
                  {f?.skipped && <em className="Skipped">Disabled · skipped</em>}
                  {f?.interrupted && (
                    <em className="Interrupted">
                      {m.state === 'cancelled' ? 'Interrupted by cancel' : 'Interrupted'}
                    </em>
                  )}
                  {i === index.failed && <em className="Failed">First failure</em>}
                  {index.evidence[String(i)]?.omitted?.length ? (
                    <em className="Skipped">Evidence left out</em>
                  ) : null}
                </div>
              </button>
            )
          })}
        </div>
        <div className="card viewer">
          {frame?.error && <div className="error">{frame.error}</div>}
          <div className="screen">
            {image ? (
              <img src={image} alt={'After step ' + (at + 1)} />
            ) : (
              <span>
                <Camera aria-hidden />{' '}
                {!frame
                  ? 'No step was executed'
                  : ev?.objects.image
                    ? 'Loading screenshot…'
                    : frame.skipped
                      ? 'Step ' + (at + 1) + ' is disabled and was skipped'
                      : frame.interrupted
                        ? 'No screenshot: the step was interrupted before it finished'
                        : ev?.omitted?.includes('image')
                          ? 'Screenshot left out to stay under the size limit'
                          : 'Snapshot unavailable'}
              </span>
            )}
          </div>
          <p className="mode">
            Cloud attempt · recorded evidence only, nothing is sent to the application.
            {m.created ? ' Uploaded ' + date(m.created) + '.' : ''}
          </p>
          {executed > 0 && (
            <>
              {ev?.omitted?.includes('requests') && (
                <p className="note">
                  The {ev.requests} requests of this step were left out to stay under the size
                  limit.
                </p>
              )}
              <RequestPanel
                step={at}
                frames={index.frames}
                requests={
                  requests[scopeKey(at)] ?? (ev?.omitted?.includes('requests') ? [] : undefined)
                }
                unavailable={failed[scopeKey(at)]}
                onRetry={() => void load(at)}
                setup={scoped('setup')}
                teardown={scoped('teardown')}
                onOpen={(s) => void load(s)}
                labels={defined.map((s) => s.action + ' ' + describeTarget(s.target))}
                onJump={seek}
              />
            </>
          )}
        </div>
      </div>
    </div>
  )
}

const statusWords: Record<string, string> = {
  passed: 'Passed',
  failed: 'Failed',
  skipped: 'Skipped',
  interrupted: 'Interrupted',
  running: 'Running',
}
const emClass: Record<string, string> = {
  passed: 'Passed',
  failed: 'Failed',
  interrupted: 'Interrupted',
}
const notRun = (state: RunState) => (state === 'cancelled' ? 'Not run · cancelled' : 'Not run')
