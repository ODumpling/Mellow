import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { CircleAlert, Copy, Play, RefreshCw, Upload } from 'lucide-react'
import { expectedRequest } from './checks'
import { describeStepTarget, parseDefinition, type Step, type Test } from './definition'
import {
  caseSummary,
  diffTests,
  type Listed,
  type StepChange,
  type TestDiff,
  type Version,
  type VersionInfo,
} from './publishing'
import { date } from './ui'
import type { Upload as UploadResult } from './cloud'

export type ApiError = Error & { status?: number; body?: { conflict?: { latest?: number } } }
type Api = <T = any>(url: string, data?: unknown, method?: string) => Promise<T>
type Edit = Dispatch<SetStateAction<Test | undefined>>

export type SaveState =
  | { kind: 'clean' | 'saving' | 'saved' }
  | { kind: 'invalid' | 'conflict' | 'error'; message: string }

/** Fields the service manages. Changing only these never needs an autosave. */
const managed = new Set([
  'id',
  'version',
  'updated',
  'published',
  'base',
  'changed',
  'folder',
  'tags',
  'archived',
])
const contentKey = (t: Test) => JSON.stringify(Object.entries(t).filter(([k]) => !managed.has(k)))

/**
 * Autosave the editor draft shortly after each change. Valid drafts are saved one at a time with
 * the revision from the previous save, so a draft changed in another window is refused (409) and
 * autosave stops until the tester resolves the conflict. Invalid drafts are reported, not saved.
 */
export function useAutosave(draft: Test | undefined, edit: Edit, api: Api, delay = 600) {
  const latest = useRef(draft)
  latest.current = draft
  const saved = useRef('')
  const chain = useRef<Promise<unknown>>(Promise.resolve())
  const blocked = useRef('')
  const [state, setState] = useState<SaveState>({ kind: 'clean' })

  /** Start tracking a freshly opened or reloaded test as saved. */
  function reset(t?: Test) {
    saved.current = t ? contentKey(t) : ''
    blocked.current = ''
    setState({ kind: 'clean' })
  }
  /** Save the latest draft now. Resolves with the stored test, or undefined for an untouched new test. */
  function flush(): Promise<Test | undefined> {
    const next = chain.current.then(async () => {
      const d = latest.current
      if (!d) return undefined
      if (blocked.current) throw Error(blocked.current)
      const key = contentKey(d)
      if (key === saved.current) return d.id ? d : undefined
      try {
        parseDefinition(d)
      } catch (e) {
        setState({ kind: 'invalid', message: (e as Error).message })
        throw e
      }
      setState({ kind: 'saving' })
      let t: Test
      try {
        t = await api<Test>('tests', d)
      } catch (e) {
        const err = e as ApiError
        if (err.status === 409) blocked.current = err.message
        setState({ kind: err.status === 409 ? 'conflict' : 'error', message: err.message })
        throw e
      }
      saved.current = key
      const merge = (p?: Test) =>
        p && p.id === d.id
          ? ({
              ...p,
              id: t.id,
              version: t.version,
              updated: t.updated,
              published: t.published,
              base: t.base,
              changed: true,
            } as Test)
          : p
      latest.current = merge(latest.current)
      edit(merge)
      setState({ kind: 'saved' })
      return t
    })
    chain.current = next.catch(() => {})
    return next
  }
  useEffect(() => {
    if (!draft || blocked.current || contentKey(draft) === saved.current) return
    const timer = setTimeout(() => flush().catch(() => {}), delay)
    return () => clearTimeout(timer)
  }, [draft])
  /** Save before leaving the editor. Asks before discarding changes that cannot be saved. */
  async function leave() {
    try {
      await flush()
      return true
    } catch (e) {
      return confirm((e as Error).message + '\n\nLeave without saving your latest changes?')
    }
  }
  return { state, reset, flush, leave }
}
export type Autosave = ReturnType<typeof useAutosave>

type Dialog = {
  summary: string
  problem?: string
  /** Latest published version, compared against the draft. */
  head?: Version
  /** Set when publishing would overwrite newer work. */
  conflict?: { kind: 'draft' | 'stale'; message: string; saved?: Test }
  /** Compare with the latest version or, for draft conflicts, the draft saved elsewhere. */
  against: 'version' | 'saved'
}

/** Editor toolbar: draft state, Run draft and Publish, with the publish and conflict dialog. */
export function DraftBar({
  api,
  draft,
  edit,
  autosave,
  lock,
  guard,
  refresh,
  runDraft,
}: {
  api: Api
  draft: Listed
  edit: Edit
  autosave: Autosave
  lock: boolean
  guard: (fn: () => Promise<void>) => Promise<void>
  refresh: () => Promise<void>
  runDraft: (id: string) => Promise<void>
}) {
  const [dialog, show] = useState<Dialog>()
  const [note, setNote] = useState('')
  /** Outcome of the last publish's cloud upload. A failure offers a retry. */
  const [upload, setUpload] = useState<{ ok: boolean; text: string }>()
  useEffect(() => setUpload(undefined), [draft.id])
  const { state } = autosave
  const latest = (id: string) =>
    api<VersionInfo[]>('tests/' + id + '/versions').then((list) =>
      list[0] ? api<Version>('tests/' + id + '/versions/' + list[0].number) : undefined,
    )
  /** The test as stored now, e.g. after another window saved it. */
  const stored = async (id: string) => {
    const s = await api<{ tests: Test[] }>('state')
    return s.tests.find((t) => t.id === id)
  }
  async function conflicted(kind: 'draft' | 'stale', message: string, summary = '') {
    const head = draft.id ? await latest(draft.id) : undefined
    const saved = kind === 'draft' && draft.id ? await stored(draft.id) : undefined
    show({ summary, head, conflict: { kind, message, saved }, against: head ? 'version' : 'saved' })
  }
  // An autosave refused because the draft changed elsewhere opens the conflict dialog.
  useEffect(() => {
    if (state.kind === 'conflict' && !dialog)
      guard(() => conflicted('draft', state.message)).catch(() => {})
  }, [state.kind])
  async function open() {
    setNote('')
    setUpload(undefined)
    if (state.kind === 'conflict') return conflicted('draft', state.message)
    const t = await autosave.flush()
    if (!t) throw Error(parseDefinitionMessage(draft) ?? 'Make a change before publishing')
    const head = await latest(t.id)
    if (head && head.number !== t.base)
      return conflicted(
        'stale',
        'Version ' +
          head.number +
          ' was published after your draft ' +
          (t.base ? 'started from v' + t.base : 'was created') +
          '.',
      )
    show({ summary: '', head, against: 'version' })
  }
  async function publish(base?: number) {
    if (!dialog) return
    try {
      const t = await autosave.flush()
      if (!t) return
      const r = await api<{ test: Listed; version: VersionInfo; cloud?: UploadResult }>(
        'tests/' + t.id + '/publish',
        {
          summary: dialog.summary,
          version: t.version,
          base: base ?? t.base,
        },
      )
      edit((p) =>
        p && p.id === t.id
          ? ({ ...p, published: r.test.published, base: r.test.base, changed: false } as Test)
          : p,
      )
      show(undefined)
      setNote('Published v' + r.version.number)
      setUpload(
        r.cloud &&
          (r.cloud.ok
            ? {
                ok: true,
                text:
                  r.cloud.status === 'uploaded' ? 'Uploaded to the cloud' : 'Already in the cloud',
              }
            : { ok: false, text: 'Cloud upload failed: ' + r.cloud.message }),
      )
      await refresh()
    } catch (e) {
      const err = e as ApiError
      if (err.status === 409)
        await conflicted(
          (err.body?.conflict as { kind?: 'draft' | 'stale' })?.kind ?? 'stale',
          err.message,
          dialog.summary,
        )
      else show({ ...dialog, problem: err.message })
    }
  }
  /** Save the in-memory draft as a new unpublished test and continue editing the copy. */
  async function saveCopy() {
    const copy = await api<Listed>('tests/' + (draft.id || 'new') + '/copy', draft)
    autosave.reset(copy)
    edit(copy)
    show(undefined)
    setNote('Saved as “' + copy.name + '”. The original is unchanged.')
    await refresh()
  }
  /** Discard in-memory edits and load the test as stored now. */
  async function reload() {
    const t = await stored(draft.id)
    if (!t) throw Error('This test no longer exists. Save your draft as a copy instead.')
    autosave.reset(t)
    edit(t)
    show(undefined)
    setNote('Loaded the latest draft')
    await refresh()
  }
  async function discard() {
    if (!confirm('Discard this draft and go back to v' + draft.published + '?')) return
    const t = await api<Listed>('tests/' + draft.id + '/revert', { version: draft.version })
    autosave.reset(t)
    edit(t)
    show(undefined)
    setNote('Draft discarded')
    await refresh()
  }
  const status =
    'message' in state
      ? 'Not saved · ' + state.message
      : state.kind === 'saving'
        ? 'Saving…'
        : state.kind === 'saved'
          ? 'Draft saved'
          : note
  const compare = dialog?.against === 'saved' ? dialog.conflict?.saved : dialog?.head
  const diff = compare && safeDiff(compare, draft)
  const stale = dialog?.conflict?.kind === 'stale'
  return (
    <>
      <span className="draftState" role="status">
        <span className={'chip' + (draft.published && !draft.changed ? '' : ' folder')}>
          {versionText(draft)}
        </span>
        {status && (
          <span className={['invalid', 'conflict', 'error'].includes(state.kind) ? 'stop' : ''}>
            {status}
          </span>
        )}
        {upload && (
          <span className={upload.ok ? '' : 'stop'} role="status">
            {upload.text}
          </span>
        )}
        {upload && !upload.ok && (
          <button
            disabled={lock}
            onClick={() =>
              guard(async () => {
                await api('cloud/push', { test: draft.id })
                setUpload({ ok: true, text: 'Uploaded to the cloud' })
              })
            }
          >
            <RefreshCw /> Retry upload
          </button>
        )}
      </span>
      <div className="grow" />
      <button
        disabled={lock}
        title="Run the current draft, not the published version"
        onClick={() =>
          guard(async () => {
            parseDefinition(draft)
            const t = await autosave.flush()
            if (t) await runDraft(t.id)
          })
        }
      >
        <Play /> Run draft
      </button>
      <button className="primary" disabled={lock} onClick={() => guard(open)}>
        <Upload /> Publish
      </button>
      {dialog && (
        <div
          className="overlay"
          onKeyDown={(e) => {
            if (e.key === 'Escape') show(undefined)
          }}
        >
          <form
            className="publish"
            role="dialog"
            aria-modal="true"
            aria-label={dialog.conflict ? 'Resolve conflict' : 'Publish test'}
            onSubmit={(e) => {
              e.preventDefault()
              if (!dialog.conflict) publish()
            }}
          >
            {dialog.conflict ? (
              <>
                <h2>
                  <CircleAlert /> {stale ? 'A newer version exists' : 'Test changed elsewhere'}
                </h2>
                <p className="stop">{dialog.conflict.message}</p>
                <label>
                  Nothing is overwritten. Save your draft as a separate copy, or review the
                  differences first.
                </label>
              </>
            ) : (
              <h2>Publish v{(dialog.head?.number ?? 0) + 1}</h2>
            )}
            {(!dialog.conflict || stale) && (
              <>
                <p>Change summary</p>
                <textarea
                  required
                  autoFocus
                  aria-label="Change summary"
                  placeholder="What changed and why"
                  value={dialog.summary}
                  onChange={(e) => show({ ...dialog, summary: e.target.value })}
                />
              </>
            )}
            {dialog.conflict?.saved && (
              <select
                aria-label="Compare with"
                value={dialog.against}
                onChange={(e) => show({ ...dialog, against: e.target.value as Dialog['against'] })}
              >
                <option value="version">
                  {dialog.head ? 'Latest version v' + dialog.head.number : 'No published version'}
                </option>
                <option value="saved">Draft saved in another window</option>
              </select>
            )}
            {diff ? (
              <DiffView
                diff={diff}
                label={
                  'Your draft compared with ' +
                  (dialog.against === 'saved' ? 'the saved draft' : 'v' + dialog.head?.number)
                }
              />
            ) : (
              !dialog.conflict && <p>First published version.</p>
            )}
            {dialog.problem && <p className="stop">{dialog.problem}</p>}
            <div className="row">
              {!dialog.conflict && draft.published && draft.changed && (
                <button type="button" onClick={() => guard(discard)}>
                  Discard draft
                </button>
              )}
              <div className="grow" />
              <button type="button" onClick={() => show(undefined)}>
                Cancel
              </button>
              {dialog.conflict ? (
                <>
                  {dialog.conflict.kind === 'draft' && (
                    <button type="button" onClick={() => guard(reload)}>
                      <RefreshCw /> Load latest
                    </button>
                  )}
                  <button type="button" onClick={() => guard(saveCopy)}>
                    <Copy /> Save as copy
                  </button>
                  {stale && dialog.head && (
                    <button
                      type="button"
                      className="primary"
                      disabled={!dialog.summary.trim()}
                      onClick={() => publish(dialog.head!.number)}
                    >
                      Publish as v{dialog.head.number + 1}
                    </button>
                  )}
                </>
              ) : (
                <button className="primary">Publish</button>
              )}
            </div>
          </form>
        </div>
      )}
    </>
  )
}

function parseDefinitionMessage(t: Test) {
  try {
    parseDefinition(t)
  } catch (e) {
    return (e as Error).message
  }
}
function safeDiff(from: unknown, to: unknown) {
  try {
    return diffTests(parseDefinition(from), parseDefinition(to))
  } catch {
    return undefined
  }
}
/** `Published v3`, `Draft based on v3`, or `Unpublished draft`. */
export function versionText(t: Listed) {
  if (!t.published) return 'Unpublished draft'
  if (!t.changed) return 'Published v' + t.published
  return (
    'Draft based on v' +
    (t.base ?? t.published) +
    (t.base && t.base !== t.published ? ' · v' + t.published + ' is newer' : '')
  )
}

const describeStep = (s?: Step) =>
  s
    ? (s.action === 'Check request'
        ? s.action + ' ' + expectedRequest(s)
        : s.action + ' ' + describeStepTarget(s) + (s.value ? ' = ' + s.value : '')) +
      (s.disabled ? ' (disabled)' : '')
    : ''

/** Step-level differences by stable step ID: added, removed, changed and moved. */
export function DiffView({ diff, label }: { diff: TestDiff; label: string }) {
  const kinds = (c: StepChange) =>
    [
      c.added && 'Added',
      c.removed && 'Removed',
      c.changed.includes('disabled') && (c.after?.disabled ? 'Disabled' : 'Enabled'),
      c.changed.some((k) => k !== 'disabled') &&
        'Changed ' + c.changed.filter((k) => k !== 'disabled').join(', '),
      c.moved && 'Moved from ' + c.was,
    ].filter(Boolean) as string[]
  const total =
    diff.cases.length + diff.added + diff.removed + diff.changed + diff.moved + (diff.name ? 1 : 0)
  return (
    <div className="diff" aria-label="Step differences">
      <p>
        {label}: {diff.added} added · {diff.removed} removed · {diff.changed} changed · {diff.moved}{' '}
        moved{diff.cases.length > 0 && ' · ' + diff.cases.length + ' case changes'}
      </p>
      {diff.name && (
        <div className="change changed">
          Name: <del>{diff.name.from}</del> → {diff.name.to}
        </div>
      )}
      {diff.cases.map(({ key, label, before, after }) => (
        <div
          className={
            'change ' +
            (before === undefined ? 'added' : after === undefined ? 'removed' : 'changed')
          }
          key={key}
        >
          <div className="grow">
            <b>{label}</b> {before !== undefined && <del>{before}</del>}
            {before !== undefined && after !== undefined && ' → '}
            {after}
          </div>
        </div>
      ))}
      {diff.steps.map((c) => {
        const k = kinds(c)
        const cls = c.added ? 'added' : c.removed ? 'removed' : k.length ? 'changed' : 'same'
        return (
          <div key={c.id + cls} className={'change ' + cls}>
            <b>{c.removed ? '–' : c.at}</b>
            <div className="grow">
              {c.changed.length ? (
                <>
                  <del>{describeStep(c.before)}</del>
                  <br />
                  {describeStep(c.after)}
                </>
              ) : (
                describeStep(c.after ?? c.before)
              )}
            </div>
            {k.map((x) => (
              <span key={x} className="chip">
                {x}
              </span>
            ))}
          </div>
        )
      })}
      {!total && <label>No differences</label>}
    </div>
  )
}

/** Published version history for the open test, newest first, with a diff against the draft. */
export function Versions({ api, draft }: { api: Api; draft: Test }) {
  const [list, setList] = useState<VersionInfo[]>()
  const [open, setOpen] = useState<Version>()
  const [error, setError] = useState('')
  useEffect(() => {
    setList(undefined)
    setOpen(undefined)
    if (draft.id)
      api<VersionInfo[]>('tests/' + draft.id + '/versions').then(setList, (e) =>
        setError((e as Error).message),
      )
  }, [draft.id, draft.published])
  if (!draft.id) return null
  const diff = open && safeDiff(open, draft)
  return (
    <details className="versions">
      <summary>
        Published versions <span className="count">{list?.length ?? '…'}</span>
      </summary>
      {error && <p className="stop">{error}</p>}
      {list?.map((v) => (
        <div className="row version" key={v.number}>
          <b>v{v.number}</b>
          <div className="grow">
            {v.summary}
            <label>
              {date(v.created)} · {v.steps} steps{caseSummary(v)}
              {v.base ? ' · based on v' + v.base : ''}
            </label>
          </div>
          <button
            onClick={() =>
              open?.number === v.number
                ? setOpen(undefined)
                : api<Version>('tests/' + draft.id + '/versions/' + v.number).then(setOpen, (e) =>
                    setError((e as Error).message),
                  )
            }
          >
            {open?.number === v.number ? 'Hide changes' : 'Compare with draft'}
          </button>
        </div>
      ))}
      {list && !list.length && <p>Not published yet. Runs use the draft until you publish.</p>}
      {diff && <DiffView diff={diff} label={'Draft compared with v' + open!.number} />}
    </details>
  )
}
