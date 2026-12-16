import { Check, TriangleAlert, X } from 'lucide-react'
import { describeStepTarget, type Step } from './definition'
import type { Risk } from './debugger'
import type { ReportIndex } from './report'

/**
 * A pending Run to here, or Record from step N (`record`), that needs the tester to confirm steps
 * that may change data.
 */
export type Confirmation = {
  steps: Step[]
  through: number
  risks: Risk[]
  record?: boolean
  run: () => void
}

const describe = (s: Step) => s.action + ' ' + describeStepTarget(s)

/**
 * Warning shown before Run to here, or the replay before Record from step N, executes steps that
 * may change application data.
 */
export function RunToHereDialog({ ask, cancel }: { ask: Confirmation; cancel: () => void }) {
  const n = ask.through + 1
  return (
    <div className="overlay">
      <form
        role="dialog"
        aria-label={ask.record ? 'Record from step' : 'Run to here'}
        onSubmit={(e) => {
          e.preventDefault()
          ask.run()
        }}
      >
        <h2>
          <TriangleAlert color="#dc2626" /> {ask.record ? 'Record from step' : 'Run to step'} {n}?
        </h2>
        <p>
          {ask.record
            ? 'The recording window executes steps 1 to ' +
              n +
              ' for real, then records new steps after them.'
            : 'A fresh browser session executes steps 1 to ' + n + ' for real, then pauses.'}{' '}
          These steps may change application data, for example by submitting a form again:
        </p>
        <ul className="risks">
          {ask.risks.map((r) => (
            <li key={r.step}>
              <b>
                {r.index + 1}. {describe(ask.steps[r.index])}
              </b>
              <label>{r.reasons.join(' · ')}</label>
            </li>
          ))}
        </ul>
        <div className="row">
          <button type="button" onClick={cancel}>
            Cancel
          </button>
          <button className="primary">{ask.record ? 'Replay and record' : 'Run to here'}</button>
        </div>
      </form>
    </div>
  )
}

/** Run summary: the last successful step and the first failure, each a link to its step. */
export function Milestones({ r, jump }: { r: ReportIndex; jump: (n: number) => void }) {
  const live = ['Queued', 'Running', 'Paused'].includes(r.status)
  const link = (n: number) => (
    <button className="link" onClick={() => jump(n)}>
      Step {n + 1} · {describe(r.test.steps[n])}
    </button>
  )
  return (
    <div className="milestones row">
      <span className="milestone Passed">
        <Check />
        Last success
        {r.passed !== undefined ? link(r.passed) : <span>No step succeeded yet</span>}
      </span>
      <span className={'milestone ' + (r.failed !== undefined ? 'Failed' : '')}>
        <X />
        First failure
        {r.failed !== undefined ? (
          link(r.failed)
        ) : (
          <span>
            {r.status === 'Failed'
              ? 'Outside a step'
              : live || r.status === 'Cancelled'
                ? 'None so far'
                : 'None'}
          </span>
        )}
      </span>
    </div>
  )
}
