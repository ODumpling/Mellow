import type { Frame, RequestInfo } from './model'

export const ms = (n: number) => (n >= 1000 ? (n / 1000).toFixed(1) + 's' : n + 'ms')

/** Network panel for one report step. `requests` is the result of stepRequests() for that step. */
export function RequestPanel({
  step,
  frames,
  requests,
}: {
  step: number
  frames: Pick<Frame, 'start' | 'end'>[]
  requests: RequestInfo[]
}) {
  const frame = frames[step]
  return (
    <>
      <h3>
        Network <span className="count">{requests.length}</span>
      </h3>
      {requests.map((q, i) => (
        <div className="network" key={i}>
          <strong className={q.status === 0 || Number(q.status) >= 400 ? 'stop' : ''}>
            {q.status ?? '…'} {q.method}
          </strong>
          <div>
            {q.url}
            <label>
              Started in step {q.origin + 1}
              {q.end && frame && q.end > frame.end ? ' · Finished after action' : ''}
            </label>
          </div>
          <span>{q.end ? ms(q.end - q.start) : 'Pending'}</span>
        </div>
      ))}
      {!requests.length && <p className="empty">No requests during this step</p>}
    </>
  )
}
