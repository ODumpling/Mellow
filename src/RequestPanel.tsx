import type { Frame, RequestInfo } from './model'
import { failed, group, outcome, relation, slow, sort } from './lifecycle'

export type RequestPanelProps = Parameters<typeof RequestPanel>[0]

export const ms = (n: number) => (n >= 1000 ? (n / 1000).toFixed(1) + 's' : n + 'ms')
type Lazy = { count: number; list?: RequestInfo[] }
const size = (n: number) => (n >= 1024 ? (n / 1024).toFixed(1) + ' KB' : n + ' B')

/** JSON excerpts are indented when complete; a cut excerpt (ending in …) is shown as kept. */
function pretty(text: string) {
  try {
    return JSON.stringify(JSON.parse(text), null, 2)
  } catch {
    return text
  }
}

/** An approved response body excerpt under its request, or why it was not kept. */
export function Excerpt({ q }: { q: RequestInfo }) {
  if (q.excerpt !== undefined)
    return (
      <figure className="excerpt">
        <figcaption>Response excerpt · redacted</figcaption>
        <pre>{pretty(q.excerpt) || '(empty body)'}</pre>
      </figure>
    )
  if (!q.excerptWithheld) return null
  return (
    <span className="meta excerpt-withheld">
      Response excerpt withheld:{' '}
      {q.excerptWithheld === 'type'
        ? (q.contentType ?? 'this content type') + ' is not JSON or plain text'
        : q.excerptWithheld === 'size'
          ? 'left out to keep the attempt under its evidence size limit'
          : 'the response body could not be captured, for example because the page did not read it'}
    </span>
  )
}

/** Network panel for one report step. `requests` is the result of stepRequests() for that step. */
export function RequestPanel({
  step,
  frames,
  requests,
  unavailable,
  onRetry,
  live = false,
  setup,
  teardown,
  labels = [],
  onJump,
  onOpen,
  filter,
  hideHeader = false,
}: {
  step: number
  /** Step boundaries; `requests` is the report index's request count for the step. */
  frames: (Pick<Frame, 'start' | 'end'> & { requests?: number })[]
  /** Undefined while the step's evidence is loading. */
  requests?: RequestInfo[]
  /** The step's evidence failed to load. */
  unavailable?: boolean
  onRetry?: () => void
  /** Run still executing: unfinished requests are Pending rather than Interrupted. */
  live?: boolean
  /** Setup and teardown groups: counts from the report index, records once loaded. */
  setup?: Lazy
  teardown?: Lazy
  /** Step names, used for origin links. */
  labels?: string[]
  onJump?: (step: number) => void
  /** Load a lazy group's records the first time it is expanded. */
  onOpen?: (scope: 'setup' | 'teardown') => void
  /** Show only matching requests (report filters). */
  filter?: (q: RequestInfo) => boolean
  /** Omit the built-in Network heading when rendered inside a drawer with its own header. */
  hideHeader?: boolean
}) {
  const frame = frames[step]
  const shown = filter && requests?.filter(filter)
  const { main, polling, assets } = group(shown ?? requests ?? [], live)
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
          <Excerpt q={q} />
        </div>
        <span className={slow(q) || state === 'Interrupted' ? 'stop' : ''}>
          {q.end === undefined ? state : ms(q.end - q.start)}
          {slow(q) ? ' · Slow' : ''}
        </span>
      </div>
    )
  }
  const collapsed = (
    title: string,
    all?: RequestInfo[],
    where?: string,
    total = all?.length ?? 0,
    open?: () => void,
  ) => {
    const list = filter && all ? all.filter(filter) : all
    const count = list?.length ?? total
    return (
      count > 0 && (
        <details className="requests" onToggle={(e) => e.currentTarget.open && !list && open?.()}>
          <summary>
            {title} <span className="count">{count}</span>
          </summary>
          {list ? (
            sort(list, live).map((q, i) => row(q, i, where))
          ) : (
            <p className="empty">Loading…</p>
          )}
        </details>
      )
    )
  }
  return (
    <>
      {!hideHeader && (
        <h3>
          Network{' '}
          <span className="count">
            {shown ? shown.length + ' of ' : ''}
            {requests?.length ?? frame?.requests ?? '…'}
          </span>
        </h3>
      )}
      <p className="note">
        Requests are placed by timing overlap. Timing alone does not establish causation.
      </p>
      {main.map((q, i) => row(q, i))}
      {collapsed('Background polling', polling)}
      {collapsed('Static assets', assets)}
      {unavailable ? (
        <p className="empty">
          Could not load requests for this step.{' '}
          <button className="link" onClick={onRetry}>
            Retry
          </button>
        </p>
      ) : !requests ? (
        <p className="empty">Loading requests…</p>
      ) : !requests.length ? (
        <p className="empty">No requests during this step</p>
      ) : (
        shown?.length === 0 && <p className="empty">No requests in this step match the filters</p>
      )}
      {setup &&
        collapsed('Setup · before the first step', setup.list, 'Setup', setup.count, () =>
          onOpen?.('setup'),
        )}
      {teardown &&
        collapsed('Teardown · after the last step', teardown.list, 'Teardown', teardown.count, () =>
          onOpen?.('teardown'),
        )}
    </>
  )
}
