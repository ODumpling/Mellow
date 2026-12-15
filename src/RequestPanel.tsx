import type { Frame, RequestInfo } from './model'
import { failed, group, outcome, relation, slow, sort } from './lifecycle'

export const ms = (n: number) => (n >= 1000 ? (n / 1000).toFixed(1) + 's' : n + 'ms')
const size = (n: number) => (n >= 1024 ? (n / 1024).toFixed(1) + ' KB' : n + ' B')

/** Network panel for one report step. `requests` is the result of stepRequests() for that step. */
export function RequestPanel({
  step,
  frames,
  requests,
  live = false,
  setup = [],
  teardown = [],
  labels = [],
  onJump,
}: {
  step: number
  frames: Pick<Frame, 'start' | 'end'>[]
  requests: RequestInfo[]
  /** Run still executing: unfinished requests are Pending rather than Interrupted. */
  live?: boolean
  setup?: RequestInfo[]
  teardown?: RequestInfo[]
  /** Step names, used for origin links. */
  labels?: string[]
  onJump?: (step: number) => void
}) {
  const frame = frames[step]
  const { main, polling, assets } = group(requests, live)
  const origin = (n: number) =>
    n < 0 ? (
      'setup'
    ) : (
      <button className="link" title="Go to origin step" onClick={() => onJump?.(n)}>
        Step {n + 1}
        {labels[n] ? ' · ' + labels[n] : ''}
      </button>
    )
  const row = (q: RequestInfo, i: number, where?: string) => {
    const state = outcome(q, live),
      rel = where ? '' : relation(q, step, frame)
    const meta = [q.type, q.bytes !== undefined && size(q.bytes), q.failure].filter(Boolean)
    return (
      <div className="network" key={q.id ?? i}>
        <strong className={failed(q) || state === 'Interrupted' ? 'stop' : ''}>
          {q.status ?? '…'} {q.method}
        </strong>
        <div>
          {q.url}
          <span className="meta">
            {where ||
              (rel === 'Started here' ? (
                'Started in this step' +
                (q.end && frame?.end && q.end > frame.end ? ' · Finished after action' : '')
              ) : (
                <>
                  <b className="tag">{rel}</b> · Started in {origin(q.origin)}
                </>
              ))}
            {meta.length ? ' · ' + meta.join(' · ') : ''}
          </span>
        </div>
        <span className={slow(q) || state === 'Interrupted' ? 'stop' : ''}>
          {q.end === undefined ? state : ms(q.end - q.start)}
          {slow(q) ? ' · Slow' : ''}
        </span>
      </div>
    )
  }
  const collapsed = (title: string, list: RequestInfo[], where?: string) =>
    list.length > 0 && (
      <details className="requests">
        <summary>
          {title} <span className="count">{list.length}</span>
        </summary>
        {sort(list, live).map((q, i) => row(q, i, where))}
      </details>
    )
  return (
    <>
      <h3>
        Network <span className="count">{requests.length}</span>
      </h3>
      <p className="note">
        Requests are placed by timing overlap. Timing alone does not establish causation.
      </p>
      {main.map((q, i) => row(q, i))}
      {collapsed('Background polling', polling)}
      {collapsed('Static assets', assets)}
      {!requests.length && <p className="empty">No requests during this step</p>}
      {collapsed('Setup · before the first step', setup, 'Setup')}
      {collapsed('Teardown · after the last step', teardown, 'Teardown')}
    </>
  )
}
