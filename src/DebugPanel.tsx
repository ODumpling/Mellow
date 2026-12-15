import { Check, TriangleAlert, X } from 'lucide-react'
import { describeTarget, type Step } from './definition'
import type { Risk } from './debugger'
import type { ReportIndex } from './report'

/** A pending Run to here that needs the tester to confirm steps that may change data. */
export type Confirmation = { steps: Step[]; through: number; risks: Risk[]; run: () => void }

const describe = (s: Step) => s.action + ' ' + describeTarget(s.target)

/** Warning shown before Run to here executes steps that may change application data. */
export function RunToHereDialog({ ask, cancel }: { ask: Confirmation; cancel: () => void }) {
  return (
    <div className="overlay">
      <form
        role="dialog"
        aria-label="Run to here"
        onSubmit={(e) => {
          e.preventDefault()
          ask.run()
        }}
      >
        <h2>
          <TriangleAlert color="#dc2626" /> Run to step {ask.through + 1}?
        </h2>
        <p>
          A fresh browser session executes steps 1 to {ask.through + 1} for real, then pauses. These
          steps may change application data, for example by submitting a form again:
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
          <button className="primary">Run to here</button>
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
