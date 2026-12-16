import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import {
  Camera,
  ChevronDown,
  ChevronUp,
  HelpCircle,
  History,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  SkipBack,
  SkipForward,
  Square,
} from 'lucide-react'
import type { Frame } from './model'
import { evidenceCap } from './evidence'
import { outcome } from './checks'
import { filtering, noFilter, requestMatches, stepMatches, type ReportFilter } from './lifecycle'
import { RequestPanel, type RequestPanelProps } from './RequestPanel'

// Three-pane report shared by the local report (main.tsx) and the cloud attempt report
// (CloudReport.tsx): step list, browser view with the playback timeline, and request inspector,
// under filters for request, step, error and duration. Playback only shows recorded images.

/** One defined step in the step list. Steps without a frame never ran and cannot be selected. */
export type PaneStep = {
  key: string
  /** Plain text the step filter matches, e.g. "3. Check count Basket lines". */
  name: string
  icon: ReactNode
  content: ReactNode
  end?: ReactNode
}

/** Evidence a step is missing: left out under the size cap, or a screenshot withheld because a
 * secret could not be masked safely. */
export type Missing = 'image' | 'withheld' | 'requests' | 'excerpts'
const missingLabel: Record<Missing, [string, string]> = {
  withheld: ['Screenshot withheld', 'A secret on the page could not be masked safely'],
  image: ['Screenshot left out', 'Left out to keep the attempt under its evidence size limit'],
  requests: ['Requests left out', 'Left out to keep the attempt under its evidence size limit'],
  excerpts: ['Excerpts left out', 'Left out to keep the attempt under its evidence size limit'],
}
/** Evidence counted as left out of the attempt, shown above the panes. */
export type LeftOut = {
  images?: number
  excerpts?: number
  requests?: number
  /** Something could not be captured and nothing more specific is known. */
  capture?: boolean
}
const plural = (n: number, word: string) => n + ' ' + word + (n === 1 ? '' : 's')
const mb = Math.round(evidenceCap / 1024 / 1024) + ' MB'

/** What a step's frame records as missing, plus anything the caller knows (e.g. a cloud bundle). */
function missingFor(f: Frame | undefined, extra: Missing[] = []): Missing[] {
  if (!f) return []
  const all = new Set(extra)
  if (f.imageWithheld) all.add('withheld')
  if (f.imageOmitted) all.add('image')
  if (f.requestsOmitted) all.add('requests')
  if (f.excerptsOmitted) all.add('excerpts')
  return (['withheld', 'image', 'requests', 'excerpts'] as const).filter((m) => all.has(m))
}

export const SPEEDS = [0.5, 1, 2, 4]
/** Time each recorded image is shown at 1× playback. */
const PACE = 1250
const durations = [
  [0, 'Any duration'],
  [100, '100 ms or more'],
  [500, '500 ms or more'],
  [1000, '1 s or more'],
  [3000, '3 s or more'],
] as const

/** Keyboard equivalents of the timeline buttons, listed under the player. */
const KEYS = {
  previous: 'ArrowLeft',
  next: 'ArrowRight',
  play: 'Space K',
  stop: 'S',
  slower: '-',
  faster: '+',
}

export function ReportPanes({
  steps,
  frames,
  index,
  seek,
  image,
  baselineImage,
  diffImage,
  placeholder,
  note,
  network,
  networkNote,
  live = false,
  omitted,
  missing,
}: {
  steps: PaneStep[]
  /** Executed step boundaries; frames[i] belongs to steps[i]. */
  frames: (Frame & { requests?: number })[]
  /** Selected step. */
  index: number
  seek: (n: number) => void
  /** Image URL of the selected step, if one is available. */
  image?: string
  /** Check screenshot baseline image URL, if available. */
  baselineImage?: string
  /** Check screenshot pixel-diff image URL, if available. */
  diffImage?: string
  /** Shown in the browser view when there is no image. */
  placeholder: string
  /** Extra text after the historical review label. */
  note?: ReactNode
  network: Omit<RequestPanelProps, 'step' | 'frames' | 'filter' | 'live' | 'onJump'>
  networkNote?: ReactNode
  /** Run still executing (local live runs). */
  live?: boolean
  /** Evidence left out of the attempt, counted in a note above the panes. */
  omitted?: LeftOut
  /** Evidence of step `i` the caller knows is missing, beyond what its frame records. */
  missing?: (i: number) => Missing[] | undefined
}) {
  const [playing, play] = useState(false),
    [speed, setSpeed] = useState(1),
    [filter, setFilter] = useState<ReportFilter>(noFilter),
    [diffView, setDiffView] = useState<'diff' | 'split' | 'baseline' | 'actual'>('diff'),
    [expanded, setExpanded] = useState(false),
    [showKeys, setShowKeys] = useState(false),
    [networkOpen, setNetworkOpen] = useState<boolean | null>(null)
  const panes = useRef<HTMLDivElement>(null)
  // Seeks made by playback keep it running; any other seek (step list, links, keys) pauses it.
  const auto = useRef(false)
  const last = frames.length - 1
  const frame = frames[index]
  const hasComparison = !!(image && baselineImage && diffImage)
  const go = (n: number) => {
    auto.current = false
    play(false)
    seek(Math.max(0, Math.min(last, n)))
  }
  const toggle = () => {
    if (last < 1) return
    if (!playing && index >= last) {
      auto.current = true
      seek(0)
    }
    play(!playing)
  }
  const stop = () => go(0)
  const faster = (d: number) =>
    setSpeed((s) => SPEEDS[Math.max(0, Math.min(SPEEDS.length - 1, SPEEDS.indexOf(s) + d))])
  useEffect(() => {
    if (!auto.current) play(false)
    auto.current = false
  }, [index])
  useEffect(() => {
    if (!playing) return
    if (index >= last) return play(false)
    const timer = setTimeout(() => {
      auto.current = true
      seek(index + 1)
    }, PACE / speed)
    return () => clearTimeout(timer)
  }, [playing, index, last, speed])
  // Keys work anywhere in the report, which takes focus when it opens.
  useEffect(() => panes.current?.focus({ preventScroll: true }), [])
  function keys(e: KeyboardEvent) {
    const el = e.target as HTMLElement
    if (e.altKey || e.ctrlKey || e.metaKey) return
    if (el.closest('input, select, textarea, [contenteditable]')) return
    // Space and Enter keep activating a focused button or summary.
    const native = !!el.closest('button, summary, a')
    const act: Record<string, () => void> = {
      Escape: () => {
        if (expanded) setExpanded(false)
        if (showKeys) setShowKeys(false)
      },
      ArrowLeft: () => go(index - 1),
      ArrowRight: () => go(index + 1),
      k: toggle,
      K: toggle,
      s: stop,
      S: stop,
      '-': () => faster(-1),
      _: () => faster(-1),
      '+': () => faster(1),
      '=': () => faster(1),
      ...(native ? {} : { ' ': toggle }),
    }
    const run = act[e.key]
    if (!run) return
    e.preventDefault()
    run()
  }

  const narrowed = filtering(filter)
  const set = (patch: Partial<ReportFilter>) => setFilter((f) => ({ ...f, ...patch }))
  const visible = steps.filter((s, i) => !narrowed || stepMatches(s.name, frames[i], filter))
  const failedSteps = frames.filter((f) => f.error).length
  const gaps = (i: number) => missingFor(frames[i], missing?.(i))
  const here = gaps(index)
  const withheld = frames.filter((f) => f.imageWithheld).length
  const counts = [
    omitted?.images && plural(omitted.images, 'screenshot'),
    omitted?.requests && plural(omitted.requests, 'request'),
    omitted?.excerpts && plural(omitted.excerpts, 'body excerpt'),
  ].filter(Boolean)
  const stepRequests = network.requests
  const filteredRequests = narrowed && stepRequests ? stepRequests.filter((q) => requestMatches(q, filter, live)) : undefined
  const totalReqCount = stepRequests?.length ?? frame?.requests ?? 0
  const hasNetworkActivity =
    totalReqCount > 0 ||
    (network.setup?.count ?? 0) > 0 ||
    (network.teardown?.count ?? 0) > 0 ||
    !!network.unavailable ||
    !!networkNote ||
    narrowed
  const drawerOpen = networkOpen ?? hasNetworkActivity
  return (
    <div className="panes" ref={panes} tabIndex={-1} onKeyDown={keys} aria-label="Report">
      {(counts.length > 0 || withheld > 0 || omitted?.capture) && (
        <p className="note missing-note" role="note" aria-label="Missing evidence">
          {counts.length > 0 && (
            <span>
              Left out to keep this attempt under the {mb} evidence limit: {counts.join(' · ')}. The
              failed step's evidence is always kept.{' '}
            </span>
          )}
          {withheld > 0 && (
            <span>
              {plural(withheld, 'screenshot')} withheld because a secret could not be masked
              safely.{' '}
            </span>
          )}
          {omitted?.capture && !counts.length && (
            <span>Some screenshots could not be captured. </span>
          )}
          <span>Steps with missing evidence are marked.</span>
        </p>
      )}
      <div className="report studio">
        <div className="card steps" aria-label="Steps">
          <h3>
            Steps{' '}
            <span className="count">
              {narrowed ? visible.length + ' of ' : ''}
              {steps.length}
            </span>
            {failedSteps > 0 && <span className="count bad">{failedSteps} failed</span>}
          </h3>
          <div className="steps-search">
            <input
              type="search"
              aria-label="Filter steps"
              placeholder="Filter steps…"
              value={filter.step}
              onChange={(e) => set({ step: e.target.value })}
            />
          </div>
          <div className="steps-list">
            {steps.map((s, i) =>
              narrowed && !visible.includes(s) ? null : (
                <button
                  key={s.key}
                  disabled={!frames[i]}
                  className={'line ' + (frames[i] && i === index ? 'current' : '')}
                  aria-current={frames[i] && i === index ? 'step' : undefined}
                  onClick={() => go(i)}
                >
                  {s.icon}
                  <div className="grow">
                    {s.content}
                    {gaps(i).map((m) => (
                      <em key={m} className={'Missing ' + m} title={missingLabel[m][1]}>
                        {missingLabel[m][0]}
                      </em>
                    ))}
                  </div>
                  {s.end}
                </button>
              ),
            )}
            {!visible.length && <p className="empty">No steps match the filters</p>}
          </div>
        </div>
        <div className={'stage-col' + (drawerOpen ? ' drawer-open' : '')}>
          {expanded && <div className="viewer-backdrop" onClick={() => setExpanded(false)} />}
          <div className={'card viewer' + (expanded ? ' expanded' : '')} aria-label="Browser view">
            <div className="viewer-bar">
              <p className="mode history">
                <History aria-hidden />
                <span>
                  Historical review · recorded images only, no actions are sent to the application.
                  {note}
                </span>
              </p>
              <button
                type="button"
                className="expand-btn"
                title={expanded ? 'Exit expanded view (Esc)' : 'Expand screenshot'}
                aria-label={expanded ? 'Exit expanded view' : 'Expand screenshot'}
                onClick={() => setExpanded((v) => !v)}
              >
                {expanded ? <Minimize2 /> : <Maximize2 />}
                <span>{expanded ? 'Close' : 'Expand'}</span>
              </button>
            </div>
            {frame && <Outcome frame={frame} />}
            {hasComparison && (
              <div className="diff-modes" role="tablist" aria-label="Screenshot comparison view">
                {(
                  [
                    ['diff', 'Diff'],
                    ['split', 'Side by side'],
                    ['baseline', 'Baseline'],
                    ['actual', 'Actual'],
                  ] as const
                ).map(([mode, label]) => (
                  <button
                    key={mode}
                    type="button"
                    role="tab"
                    aria-selected={diffView === mode}
                    className={diffView === mode ? 'active' : undefined}
                    onClick={() => setDiffView(mode)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}
            <div className={'screen' + (hasComparison && diffView === 'split' ? ' split' : '')}>
              {hasComparison ? (
                diffView === 'split' ? (
                  <>
                    <figure>
                      <figcaption>Baseline</figcaption>
                      <img src={baselineImage} alt={'Baseline for step ' + (index + 1)} />
                    </figure>
                    <figure>
                      <figcaption>Actual</figcaption>
                      <img src={image} alt={'Actual for step ' + (index + 1)} />
                    </figure>
                  </>
                ) : (
                  <img
                    src={
                      diffView === 'diff'
                        ? diffImage
                        : diffView === 'baseline'
                          ? baselineImage
                          : image
                    }
                    alt={
                      (diffView === 'diff'
                        ? 'Diff'
                        : diffView === 'baseline'
                          ? 'Baseline'
                          : 'Actual') +
                      ' for step ' +
                      (index + 1)
                    }
                  />
                )
              ) : image ? (
                <img src={image} alt={'After step ' + (index + 1)} />
              ) : (
                <span>
                  <Camera aria-hidden />{' '}
                  {here.includes('withheld')
                    ? 'Screenshot withheld: a secret on the page could not be masked safely'
                    : here.includes('image')
                      ? 'Screenshot left out to keep the attempt under the ' + mb + ' evidence limit'
                      : placeholder}
                </span>
              )}
            </div>
            <div className="row player" role="group" aria-label="Timeline">
              <button
                title="Previous step"
                aria-keyshortcuts={KEYS.previous}
                disabled={!index}
                onClick={() => go(index - 1)}
              >
                <SkipBack />
              </button>
              <button
                title={playing ? 'Pause playback' : 'Play recording'}
                aria-keyshortcuts={KEYS.play}
                disabled={last < 1}
                onClick={toggle}
              >
                {playing ? <Pause /> : <Play />}
              </button>
              <button
                title="Stop playback"
                aria-keyshortcuts={KEYS.stop}
                disabled={last < 0}
                onClick={stop}
              >
                <Square />
              </button>
              <button
                title="Next step"
                aria-keyshortcuts={KEYS.next}
                disabled={index >= last}
                onClick={() => go(index + 1)}
              >
                <SkipForward />
              </button>
              <input
                aria-label="Playback position"
                type="range"
                min={0}
                max={Math.max(last, 0)}
                value={index}
                onChange={(e) => go(+e.target.value)}
              />
              <select
                aria-label="Playback speed"
                aria-keyshortcuts="- +"
                value={speed}
                onChange={(e) => setSpeed(+e.target.value)}
              >
                {SPEEDS.map((s) => (
                  <option key={s} value={s}>
                    {s}×
                  </option>
                ))}
              </select>
              <span className="position">
                Step {index + 1} / {steps.length}
              </span>
              <div className="keys-wrap">
                <button
                  type="button"
                  className={'keys-btn' + (showKeys ? ' active' : '')}
                  title="Keyboard shortcuts"
                  aria-label="Keyboard shortcuts"
                  aria-expanded={showKeys}
                  onClick={() => setShowKeys((v) => !v)}
                >
                  <HelpCircle />
                </button>
                {showKeys && (
                  <p className="keys-popover" role="tooltip">
                    <kbd>←</kbd> <kbd>→</kbd> step · <kbd>Space</kbd> / <kbd>K</kbd> play ·{' '}
                    <kbd>S</kbd> stop · <kbd>−</kbd> <kbd>+</kbd> speed
                  </p>
                )}
              </div>
            </div>
          </div>
          <div
            className={'card inspector drawer' + (drawerOpen ? ' open' : ' collapsed')}
            aria-label="Request inspector"
          >
            <div className="drawer-bar">
              <button
                type="button"
                className="drawer-toggle"
                aria-expanded={drawerOpen}
                onClick={() => setNetworkOpen(!drawerOpen)}
              >
                {drawerOpen ? <ChevronDown /> : <ChevronUp />}
                <span className="drawer-title">Network</span>
                <span className="count">
                  {filteredRequests ? filteredRequests.length + ' of ' : ''}
                  {stepRequests?.length ?? frame?.requests ?? '…'}
                </span>
                {!drawerOpen && (
                  <span className="drawer-hint">
                    {totalReqCount === 0
                      ? 'No requests during this step'
                      : 'Click to inspect requests'}
                  </span>
                )}
              </button>
              <div className="drawer-filters" role="search" aria-label="Report filters">
                <input
                  type="search"
                  aria-label="Filter requests"
                  placeholder="Filter requests: method, URL, status"
                  value={filter.request}
                  onChange={(e) => {
                    set({ request: e.target.value })
                    if (e.target.value) setNetworkOpen(true)
                  }}
                />
                <label className="choice-line">
                  <input
                    type="checkbox"
                    checked={filter.errors}
                    onChange={(e) => set({ errors: e.target.checked })}
                  />
                  Errors only
                </label>
                <select
                  aria-label="Minimum duration"
                  value={filter.duration}
                  onChange={(e) => set({ duration: +e.target.value })}
                >
                  {durations.map(([n, label]) => (
                    <option key={n} value={n}>
                      {label}
                    </option>
                  ))}
                </select>
                {narrowed && (
                  <button className="link" onClick={() => setFilter(noFilter)}>
                    Clear filters
                  </button>
                )}
              </div>
            </div>
            {drawerOpen && (
              <div className="drawer-body">
                {networkNote}
                <RequestPanel
                  step={index}
                  frames={frames}
                  live={live}
                  filter={narrowed ? (q) => requestMatches(q, filter, live) : undefined}
                  onJump={go}
                  hideHeader
                  {...network}
                />
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

/**
 * A step's result in the report. Checks show what they expected and what they saw, e.g.
 * Expected 1 · Saw 0, plus any further error such as a target that needs repair.
 */
export function Outcome({ frame }: { frame: Frame }) {
  const shown = frame.expected !== undefined ? outcome(frame.expected, frame.actual ?? '') : ''
  if (!shown) return frame.error ? <div className="error">{frame.error}</div> : null
  return (
    <div className={frame.error ? 'error check' : 'passed check'}>
      <span>
        Expected <b>{frame.expected}</b> · Saw <b>{frame.actual}</b>
      </span>
      {frame.error && frame.error !== shown && <span>{frame.error}</span>}
    </div>
  )
}
