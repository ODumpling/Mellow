import { Fragment, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { isElectron, isMac, setNativeTheme, syncDesktopClasses } from './desktop'
import {
  FlaskConical,
  History,
  Globe2,
  Minus,
  Plus,
  Play,
  Search,
  ChevronDown,
  ArrowLeft,
  Trash2,
  GripVertical,
  Eye,
  EyeOff,
  Undo2,
  Redo2,
  PowerOff,
  Disc,
  Square,
  Pause,
  SkipForward,
  RotateCcw,
  Check,
  X,
  Activity,
  Camera,
  ChevronRight,
  Monitor,
  PanelLeft,
  Pencil,
  MousePointer2,
  Keyboard,
  CircleCheck,
  ExternalLink,
  Braces,
  ChevronsUpDown,
  ArrowRightToLine,
  Bug,
  TriangleAlert,
  Crosshair,
  Cloud,
  Settings,
  Sun,
  Moon,
  FolderPlus,
  FileText,
  Upload,
  Move,
  Pointer,
} from 'lucide-react'
import {
  DEFAULT_CONCURRENCY,
  MAX_CONCURRENCY,
  active,
  excerptLine,
  type Run,
  type Env,
  type InspectorState,
  type PickerState,
  type Suite,
  type Summary,
  type WorkspaceSettings,
  type Project,
} from './model'
import { ProjectSettings, ProjectSwitcher } from './Projects'
import {
  SCHEMA_VERSION,
  actions,
  createStep,
  describeFile,
  describeStepTarget,
  describeTarget,
  formatBytes,
  isPageAction,
  maxFileBytes,
  maxScreenshotBytes,
  isPageStep,
  locatorKinds,
  methods,
  parseDefinition,
  literal,
  variable,
  variableName,
  variablesIn,
  type Action,
  type Attachment,
  type LocatorKind,
  type ScreenshotBaseline,
  type Step,
  type StepDraft,
  type Target,
  type Test,
} from './definition'
import { expectedRequest, outcome } from './checks'
import { secretLike, type Migration } from './secrets'
import {
  SecretMigration,
  SecretVariables,
  type SecretEdits,
  type SecretStoreInfo,
} from './SecretVariables'
import type { Scope } from './evidence'
import { reportIndex, type ReportIndex, type Evidence } from './report'
import { ms } from './RequestPanel'
import { ReportPanes } from './ReportView'
import { Library } from './Library'
import { suiteCounts } from './Suites'
import { CaseEditor, CaseChips } from './CaseEditor'
import { expandCases, includedIds } from './cases'
import { groupRuns, latestRun } from './filters'
import { DraftBar, Versions, useAutosave } from './Publish'
import { CloudPage } from './CloudPanel'
import { parseStepLink } from './cloud'
import { BrowserNotice, BrowserSettings, LocalBrowser, browserName } from './LocalBrowser'
import { AppUpdates } from './AppUpdates'
import { ranLabel, type Listed } from './publishing'
import { SplitButton, Status, date } from './ui'
import { INTERACTIONS, succeeded, type Risk } from './debugger'
import { Milestones, RunToHereDialog, type Confirmation } from './DebugPanel'
import {
  describeStep,
  insertRecorded,
  moveStep,
  setDisabled,
  type RecordPlace,
  type ReplayFailure,
} from './editor'
import { useUndo } from './useUndo'
import {
  ExcerptFields,
  excerptProblem,
  noExcerpts,
  parseExcerpts,
  validExcerpts,
  type ExcerptDraft,
} from './ExcerptApproval'
import './style.css'
type State = {
  /** The project shown, and every project to switch to (server/projects.ts). */
  project?: Project
  projects?: Project[]
  tests: Listed[]
  envs: Env[]
  runs: Summary[]
  suites: Suite[]
  settings: WorkspaceSettings
  recording: boolean
  paused: boolean
  steps: Step[]
  /** Where the editor inserts the recorded steps. */
  place?: RecordPlace
  /** The replay before recording stopped at this step. The recording window is paused. */
  replayFailed?: ReplayFailure
  picker?: PickerState
  inspector?: InspectorState
  /** Plain variables that look like secrets, offered for the secret store. */
  migrations?: Migration[]
  /** Where secret variable values are kept. */
  secretStore?: SecretStoreInfo
}
async function api<T = any>(
  url: string,
  data?: unknown,
  method = data === undefined ? 'GET' : 'POST',
): Promise<T> {
  const res = await fetch('/api/' + url, {
    method,
    headers: {
      'x-mellow': '1',
      ...(data !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: JSON.stringify(data),
  })
  const result = await res.json()
  if (!res.ok)
    throw Object.assign(Error(result.message || 'Request failed'), {
      status: res.status,
      body: result,
    })
  return result
}
// Report evidence cache for the open run: resolved step evidence, in-flight fetches and images.
let cached = ''
const known = new Map<Scope, Evidence>(),
  loading = new Map<Scope, Promise<Evidence>>(),
  pictures = new Map<string, Promise<void>>()
function forRun(run: string) {
  if (cached === run) return
  cached = run
  known.clear()
  loading.clear()
  pictures.clear()
}
/** Fetch one step's evidence once. Live runs refetch because their evidence is still growing. */
function load(run: string, scope: Scope, live = false) {
  forRun(run)
  const hit = !live && loading.get(scope)
  if (hit) return hit
  const next = api<Evidence>('runs/' + run + '/steps/' + scope).then((e) => {
    if (cached === run) known.set(scope, e)
    return e
  })
  if (!live) {
    loading.set(scope, next)
    next.catch(() => loading.delete(scope))
  }
  return next
}
function picture(image?: string) {
  if (!image) return Promise.resolve()
  let done = pictures.get(image)
  if (!done) {
    const img = new Image()
    done = new Promise((resolve) => {
      img.onload = img.onerror = () => resolve()
    })
    img.src = '/images/' + image
    pictures.set(image, done)
  }
  return done
}
const focus = (r: ReportIndex) => r.failed ?? r.frames.length - 1
/** Load the report index plus the focused (failed or last) step's requests and image. */
async function openReport(id: string) {
  const r = await api<ReportIndex>('runs/' + id + '/index')
  const n = focus(r)
  if (n >= 0) await Promise.all([load(id, n, active(r)), picture(r.frames[n].image)])
  return r
}
// Local theme preference: follows system by default, or overrides with light/dark.
type Theme = 'system' | 'light' | 'dark'
const THEME_KEY = 'mellow.theme'
function storedTheme(): Theme {
  try {
    const v = localStorage.getItem(THEME_KEY)
    if (v === 'light' || v === 'dark') return v
  } catch {}
  return 'system'
}
function applyTheme(theme: Theme) {
  if (theme === 'system') delete document.documentElement.dataset.theme
  else document.documentElement.dataset.theme = theme
  setNativeTheme(theme)
  try {
    if (theme === 'system') localStorage.removeItem(THEME_KEY)
    else localStorage.setItem(THEME_KEY, theme)
  } catch {}
}
// Local debugger breakpoints per test: run state for this viewer, never saved in the definition.
const BREAKPOINTS = 'mellow.breakpoints'
function storedBreakpoints(): Record<string, string[]> {
  try {
    return JSON.parse(localStorage.getItem(BREAKPOINTS) || '{}')
  } catch {
    return {}
  }
}
type RunOptions = { breakpoints?: string[]; through?: string; confirmed?: boolean;caseIds?:string[];refreshDates?:boolean }
const blank = (action: Action = 'Click', element: Target = { by: 'text', value: '' }): StepDraft =>
  action === 'Check request'
    ? { action, target: '', value: '200', method: 'POST' }
    : action === 'Check screenshot'
      ? { action, target: 'page', value: '0.5' }
      : action === 'Check count'
        ? { action, target: element, value: '1' }
        : action === 'Upload file'
          ? { action, target: element, value: '', file: { name: '', size: 0, data: '' } }
          : action === 'Drag'
            ? { action, target: element, value: '', to: { by: 'text', value: '' } }
            : isPageAction(action)
              ? { action: action as 'Open', target: action === 'Open' ? '.' : '', value: '' }
              : { action: action as 'Click', target: element, value: '' }
/** Placeholder for a step's value, or nothing when the action takes no value. */
const valueHints: Partial<Record<Action, string>> = {
  Fill: 'Value',
  Select: 'Option',
  Press: 'Key, e.g. Enter',
  'Check text': 'Value',
  'Check value': 'Expected value',
  'Check count': 'Expected count',
  'Check request': 'Status, e.g. 200 or 2xx',
  'Check screenshot': 'Max diff %, e.g. 0.5',
}
/** Actions whose target is a path or URL. */
const paths: Action[] = ['Open', 'Check URL']
/** Actions whose value may refer to environment variables. */
const templated: Action[] = ['Fill', 'Select', 'Press', 'Check text', 'Check value']
/** Checks the picker can add for a picked element. */
const elementChecks = ['Check visible', 'Check text', 'Check value', 'Check count'] as const
type ElementCheck = (typeof elementChecks)[number]
/** Read-only demo environments (server/index.ts). */
const builtIn = ['demo', 'fixed', 'changed']
const kinds: Record<LocatorKind, string> = {
  role: 'Role and name',
  testid: 'Test ID',
  label: 'Label',
  text: 'Exact text',
  css: 'CSS selector',
  any: 'Text, label or button',
}
const hints: Record<LocatorKind, string> = {
  role: 'Accessible name',
  testid: 'data-testid value',
  label: 'Field label',
  text: 'Exact visible text',
  css: 'CSS selector, e.g. #count',
  any: 'Text, label or button name',
}
const roles = [
  'button',
  'link',
  'textbox',
  'searchbox',
  'combobox',
  'checkbox',
  'radio',
  'heading',
  'img',
  'tab',
  'menuitem',
  'option',
  'switch',
  'listitem',
  'cell',
  'dialog',
]
/** How an element target is found: kind, role and value. Keeps the target's frame path. */
function TargetInputs({
  target,
  name = 'Target',
  onChange,
}: {
  target: Target
  name?: string
  onChange: (t: Target, typing?: boolean) => void
}) {
  return (
    <>
      <select
        aria-label={name === 'Target' ? 'Find by' : name + ' find by'}
        value={target.by}
        onChange={(e) => {
          const by = e.target.value as LocatorKind
          const { role: _, ...rest } = target
          onChange(by === 'role' ? { ...rest, by, role: target.role ?? 'button' } : { ...rest, by })
        }}
      >
        {locatorKinds.map((k) => (
          <option key={k} value={k}>
            {kinds[k]}
          </option>
        ))}
      </select>
      {target.by === 'role' && (
        <select
          aria-label={name === 'Target' ? 'Role' : name + ' role'}
          value={target.role}
          onChange={(e) => onChange({ ...target, role: e.target.value })}
        >
          {[...new Set([...roles, target.role!])].map((r) => (
            <option key={r}>{r}</option>
          ))}
        </select>
      )}
      <input
        aria-label={name}
        className="grow"
        placeholder={hints[target.by]}
        value={target.value}
        onChange={(e) => onChange({ ...target, value: e.target.value }, true)}
      />
    </>
  )
}
/** Base64 contents of a chosen file. */
const readFile = (f: File) =>
  new Promise<string>((done, fail) => {
    const reader = new FileReader()
    reader.onload = () => {
      const url = String(reader.result)
      done(url.slice(url.indexOf(',') + 1))
    }
    reader.onerror = () => fail(reader.error ?? Error('Could not read ' + f.name))
    reader.readAsDataURL(f)
  })
/** Chooses the file an Upload file step uploads. Shows its name and size, never its contents. */
function FileChoice({
  file,
  onChange,
  onError,
}: {
  file: Attachment
  onChange: (f: Attachment) => void
  onError: (message: string) => void
}) {
  return (
    <label className="fileChoice" title={'Files up to ' + formatBytes(maxFileBytes)}>
      <Upload />
      <span>{file.name ? describeFile(file) : 'Choose file'}</span>
      <input
        type="file"
        aria-label="File to upload"
        className="sr-only"
        onChange={async (e) => {
          const f = e.target.files?.[0]
          e.target.value = ''
          if (!f) return
          if (f.size > maxFileBytes)
            return onError(
              f.name + ' is ' + formatBytes(f.size) + '. Files to upload can be at most ' +
                formatBytes(maxFileBytes) + '.',
            )
          try {
            onChange({ name: f.name, ...(f.type && { type: f.type }), size: f.size, data: await readFile(f) })
          } catch (error) {
            onError((error as Error).message)
          }
        }}
      />
    </label>
  )
}
/** Chooses or replaces the baseline PNG for a Check screenshot step. */
function BaselineChoice({
  baseline,
  onChange,
  onError,
}: {
  baseline?: ScreenshotBaseline
  onChange: (b: ScreenshotBaseline) => void
  onError: (message: string) => void
}) {
  const label = baseline
    ? (baseline.width && baseline.height ? baseline.width + '×' + baseline.height + ' · ' : '') +
      formatBytes(baseline.size)
    : 'Choose baseline PNG'
  return (
    <label className="fileChoice" title={'PNG up to ' + formatBytes(maxScreenshotBytes)}>
      <Camera />
      <span>{label}</span>
      <input
        type="file"
        accept="image/png"
        aria-label="Baseline screenshot"
        className="sr-only"
        onChange={async (e) => {
          const f = e.target.files?.[0]
          e.target.value = ''
          if (!f) return
          if (f.size > maxScreenshotBytes)
            return onError(
              f.name +
                ' is ' +
                formatBytes(f.size) +
                '. Baseline screenshots can be at most ' +
                formatBytes(maxScreenshotBytes) +
                '.',
            )
          try {
            const data = await readFile(f)
            const dims = await new Promise<{ width?: number; height?: number }>((done) => {
              const img = new Image()
              img.onload = () => done({ width: img.naturalWidth, height: img.naturalHeight })
              img.onerror = () => done({})
              img.src = 'data:image/png;base64,' + data
            })
            onChange({ ...dims, size: f.size, data })
          } catch (error) {
            onError((error as Error).message)
          }
        }}
      />
    </label>
  )
}
/** Target problems found by a run: 0 matches means broken, more than 1 means ambiguous. */
type Findings = {
  run: string
  env: string
  steps: Record<string, { target: string; matches: number }>
}
function App() {
  const [state, set] = useState<State>({
    tests: [],
    envs: [],
    runs: [],
    suites: [],
    settings: { concurrency: DEFAULT_CONCURRENCY },
    recording: false,
    paused: false,
    steps: [],
  })
  // A shared step link (#cloud/runs/…/steps/…) opens the Cloud page at that report step.
  const [link] = useState(() => parseStepLink(location.hash))
  useEffect(() => {
    // A step link pasted while the app is open: start over at it.
    const follow = () => parseStepLink(location.hash) && location.reload()
    addEventListener('hashchange', follow)
    return () => removeEventListener('hashchange', follow)
  }, [])
  const [page, go] = useState(link ? 'Cloud' : 'Tests'),
    [settingsTab, setSettingsTab] = useState<'Project' | 'System'>('Project'),
    [env, choose] = useState(''),
    [draft, edit] = useState<Listed>(),
    [run, view] = useState<ReportIndex>(),
    [error, warn] = useState(''),
    [search, filter] = useState(''),
    [rec, setRec] = useState(false),
    [busy, wait] = useState(false),
    [sidebar, showSidebar] = useState(true),
    [creating, createSuite] = useState(false)
  const [environment, configure] = useState<Env>(),
    [vars, setVars] = useState(''),
    [secretEdits, editSecrets] = useState<SecretEdits>({})
  const [breaks, setBreaks] = useState(storedBreakpoints),
    [ask, confirmRun] = useState<Confirmation>(),
    [theme, setTheme] = useState<Theme>(storedTheme)
  useEffect(() => {
    applyTheme(theme)
  }, [theme])
  const setConcurrency = (next: number) => {
    const concurrency = Math.max(1, Math.min(MAX_CONCURRENCY, Math.round(next)))
    void guard(async () => {
      const saved = await api<WorkspaceSettings>('settings', { concurrency })
      set((prev) => ({ ...prev, settings: saved }))
    })
  }
  const breakpoints = (test: string) => breaks[test] ?? []
  function mark(test: string, steps?: string[]) {
    setBreaks((prev) => {
      const next = { ...prev, [test]: steps ?? [] }
      if (!steps?.length) delete next[test]
      try {
        localStorage.setItem(BREAKPOINTS, JSON.stringify(next))
      } catch {}
      return next
    })
  }
  const editEnv = (e?: Env) => {
    configure(e)
    editSecrets({})
    setVars(
      Object.entries(e?.variables ?? {})
        .map(([k, v]) => k + '=' + v)
        .join('\n'),
    )
  }
  const [findings, setFindings] = useState<Findings>()
  const [caseId, chooseCase] = useState('')
  const scope=draft?.cases?includedIds(draft.cases):[]
  const activeId=draft?.cases?.dataset.rows.some(r=>r.id===caseId)?caseId:scope[0]??''
  const activeSteps=(t:Test)=>expandCases(t,{ids:t.cases?[activeId]:undefined,timeZone:selected?.timeZone})[0].test.steps
  const selected =
    state.envs.find((e) => e.id === env) ?? state.envs.find((e) => e.id === 'demo') ?? state.envs[0]
  // Response excerpts approved per environment for new runs in this session (never saved).
  const [excerpts, setExcerpts] = useState<Record<string, ExcerptDraft>>({})
  const approval = parseExcerpts(excerpts[selected?.id ?? ''] ?? noExcerpts)
  const approved = validExcerpts(approval)
  const running = state.runs.some(active)
  const picking = !!state.picker
  // Target problems from the latest finished run of the open test. Step IDs are stable, so they
  // still apply after reorders; a step whose target has changed since is no longer flagged.
  const lastRun = draft?.id
    ? state.runs.find((r) => r.test.id === draft.id && !active(r) && (!draft.cases || r.caseInfo?.id===activeId))
    : undefined
  useEffect(() => {
    if (!lastRun) return
    let current = true
    api<ReportIndex>('runs/' + lastRun.id + '/index').then(
      (r) => {
        const steps: Findings['steps'] = {}
        for (const f of r.frames) {
          const s = r.test.steps.find((x) => x.id === f.step)
          // Count checks record matches only when their frame is missing.
          if (s && (s.action!=='Check count' || f.matches === 0) && f.matches !== undefined && f.matches !== 1)
            steps[s.id] = { target: JSON.stringify(s.target), matches: f.matches }
        }
        if (current) setFindings({ run: r.id, env: r.env.id, steps })
      },
      () => {},
    )
    return () => {
      current = false
    }
  }, [lastRun?.id])
  const refresh = async () => {
    const next = await api<State>('state')
    set(next)
    return next
  }
  const autosave = useAutosave(draft, edit, api)
  const changes = useUndo(draft, edit, !!draft && !busy)
  /** Track a freshly loaded test as saved, with a fresh undo history. */
  const loaded = (t?: Test) => {
    changes.clear()
    autosave.reset(t)
  }
  // Selected step: highlighted in the open browser (Show in browser or the recorder window).
  const [focused, select] = useState<string>(),
    [shown, setShown] = useState<{ open: boolean; step?: string; matches?: number }>()
  // Reordering: the step being dragged and the row under it, then focus back on the moved handle.
  const [moving, setMoving] = useState<{ from: number; over?: number }>(),
    [announcement, announce] = useState(''),
    [refocus, setRefocus] = useState<string>()
  const handles = useRef(new Map<string, HTMLButtonElement>())
  useEffect(() => {
    if (!refocus) return
    handles.current.get(refocus)?.focus()
    setRefocus(undefined)
  }, [refocus])
  function reorder(from: number, to: number) {
    if (!draft) return
    const next = moveStep(draft.steps, from, to)
    if (next === draft.steps) return
    changes.change({ steps: next })
    announce('Step ' + (from + 1) + ' moved to position ' + (next.indexOf(draft.steps[from]) + 1))
  }
  const inspecting = !!state.inspector
  const chosen = draft ? draft.steps.findIndex((s) => s.id === focused) : -1
  const chosenStep = chosen >= 0 ? draft!.steps[chosen] : undefined
  // Re-highlight when the selection, its position or its target changes while a browser is open.
  const showKey =
    chosenStep && (inspecting || state.recording)
      ? JSON.stringify([chosen, chosenStep.id, chosenStep.action, chosenStep.target])
      : ''
  useEffect(() => {
    if (!showKey || !chosenStep) return
    const timer = setTimeout(
      () =>
        api<typeof shown>('inspect', { step: chosenStep, index: chosen }).then(setShown, () => {}),
      200,
    )
    return () => clearTimeout(timer)
  }, [showKey])
  const guard = async (fn: () => Promise<void>) => {
    warn('')
    try {
      await fn()
    } catch (e) {
      warn((e as Error).message)
    }
  }
  useEffect(() => {
    let closed = false,
      timer: number
    async function tick() {
      try {
        const next = await api<State>('state')
        const detail =
          run && active(run) ? await api<ReportIndex>('runs/' + run.id + '/index') : undefined
        if (!closed) {
          set(next)
          if (detail) view((prev) => (prev?.id === detail.id ? detail : prev))
        }
      } catch {
        if (!closed) warn('Cannot reach the Vesper service')
      }
      if (!closed)
        timer = window.setTimeout(
          tick,
          running || rec || picking || inspecting || (run && active(run)) ? 450 : 4000,
        )
    }
    tick()
    return () => {
      closed = true
      clearTimeout(timer)
    }
  }, [run?.id, running, rec, picking, inspecting, page])
  /** Switch, create or delete a project, then show the new project's workspace from its lists. */
  async function enterProject(change: () => Promise<unknown>) {
    if (rec || busy) return
    if (draft && !(await autosave.leave())) return
    await change()
    edit(undefined)
    view(undefined)
    choose('')
    filter('')
    warn('')
    await refresh()
  }
  async function navigate(name: string) {
    if (rec || busy) return
    // Drafts autosave. Leaving saves pending edits first.
    if (draft && !(await autosave.leave())) return
    edit(undefined)
    view(undefined)
    go(name)
    filter('')
    warn('')
  }
  function openTest(t?: Test) {
    chooseCase('')
    const next = t || {
      id: '',
      schema: SCHEMA_VERSION,
      name: '',
      version: 0,
      updated: 0,
      steps: [createStep(blank('Open'))],
    }
    loaded(next)
    edit(next)
    select(undefined)
    warn('')
  }
  /** Autosave the draft now. Breakpoints of a new test move to its saved ID. */
  async function save() {
    if (!draft) return
    const t = await autosave.flush()
    if (!t) throw Error('Make a change before running')
    const ids = new Set(t.steps.map((s) => s.id))
    if (breakpoints(draft.id).length) {
      if (!draft.id) mark('')
      mark(
        t.id,
        breakpoints(draft.id).filter((b) => ids.has(b)),
      )
    }
    return t
  }
  /** Run a test's latest published version (its draft until first published), or its draft. */
  async function launch(
    test?: string,
    parent?: string,
    original = false,
    options?: RunOptions & { draft?: boolean },
  ) {
    if (!original && !selected) throw Error('Create an environment first')
    const problem = excerptProblem(approval)
    if (!parent && problem) throw Error('Response excerpts: ' + problem)
    const result = await api<Run>('runs', {
      test,
      parent,
      env: original ? undefined : selected.id,
      // A rerun keeps its original approval (the service copies it); new runs use this one.
      ...(!parent && approved ? { bodyExcerpts: approved } : {}),
      ...options,
    })
    edit(undefined)
    view((result.groupSize??1)>1?undefined:reportIndex(result))
    go('Runs')
    filter('')
    await refresh()
  }
  /** Run to here: a fresh session through `steps[through]`, after a warning when it may change data. */
  async function runToHere(
    steps: Step[],
    through: number,
    test?: string,
    parent?: string,
    draft = false,
  ) {
    const original = !!parent
    const caseIds=!original && draft && activeId ? [activeId] : undefined
    if (!original && !selected) throw Error('Create an environment first')
    const target = {
      caseIds,
      test,
      parent,
      env: original ? undefined : selected.id,
      ...(draft ? { draft } : {}),
    }
    const { risks } = await api<{ risks: Risk[] }>('risks', {
      ...target,
      through: steps[through].id,
    })
    const start = (confirmed: boolean) =>
      launch(test, parent, original, { through: steps[through].id, confirmed, draft,caseIds })
    if (!risks.length) return start(false)
    confirmRun({
      steps,
      through,
      risks,
      run: () =>
        guard(async () => {
          confirmRun(undefined)
          await start(true)
        }),
    })
  }
  const remove = (type: string, item: Env) =>
    guard(async () => {
      if (confirm('Delete “' + item.name + '”? Existing reports will be kept.')) {
        await api(type + '/' + item.id, undefined, 'DELETE')
        edit(undefined)
        await refresh()
      }
    })
  const query = search.toLowerCase()
  const library = new Set(state.tests.filter((t) => !t.archived).map((t) => t.id))
  const runs = state.runs.filter((r) =>
    [r.test.name,r.env.name,r.status,r.caseInfo?.label,r.suite?.name,...(r.caseInfo?.paths??[])].join(' ').toLowerCase().includes(query),
  )
  const latest = new Map<string, Summary>()
  for (const item of state.runs) {
    const key = JSON.stringify([item.test.id, item.env.id,item.caseInfo?.id])
    if (!latest.has(key)) latest.set(key, item)
  }
  // Deleted and archived tests no longer run, so their failures are not retried.
  const failed = [...latest.values()].filter(
    (item) => item.status === 'Failed' && library.has(item.test.id) && runs.includes(item),
  )
  const head = draft ? 'Test editor' : run ? 'Run report' : page
  const lock = rec || busy || picking
  const repair = (s: Step, on?: string) =>
    guard(async () => {
      if (!draft) return
      const env =
        on ?? (state.envs.some((e) => e.id === findings?.env) ? findings!.env : selected?.id)
      wait(true)
      try {
        await api('picker', { env, steps: activeSteps(draft), step: s.id })
        await refresh()
      } finally {
        wait(false)
      }
    })
  /**
   * Record from step N: replay the steps through `draft.steps[after]` (the last step by default) in
   * the recording window, after the Run to here data-change warning, then capture new steps after
   * it. A test that does not start with Open records from the environment's start page and gains
   * an Open step at the end, as runs of it would not open that page.
   */
  async function startRecording(after?: number) {
    if (!draft) return
    if (!selected) throw Error('Create an environment first')
    const open = async (body: object) => {
      wait(true)
      try {
        await api('record', body)
        setRec(true)
        await refresh()
      } finally {
        wait(false)
      }
    }
    if (draft.steps[0]?.action !== 'Open') {
      if (after !== undefined) throw Error('Start the test with an Open step to record from a step')
      return open({ env: selected.id })
    }
    const id = draft.steps[after ?? draft.steps.length - 1].id
    const steps = activeSteps(draft)
    const through = steps.findIndex((s) => s.id === id)
    if (through < 0) throw Error('Choose a case that executes this step')
    const target = {
      env: selected.id,
      steps,
      after: id,
      ...(draft.id ? { test: draft.id } : {}),
      ...(draft.cases && activeId ? { caseId: activeId } : {}),
    }
    const { risks } = await api<{ risks: Risk[] }>('record/risks', target)
    if (!risks.length) return open(target)
    confirmRun({
      steps,
      through,
      risks,
      record: true,
      run: () =>
        guard(async () => {
          confirmRun(undefined)
          await open({ ...target, confirmed: true })
        }),
    })
  }
  /** Closes the recording window. Keeps the recorded steps at their place unless `discard`. */
  async function finishRecording(discard = false) {
    if (!draft) return
    wait(true)
    try {
      const { steps: extra, place } = await api<{ steps: Step[]; place: RecordPlace }>('finish', {})
      if (!discard && extra.length)
        changes.change({ steps: insertRecorded(draft.steps, extra, place) })
      setRec(false)
      await refresh()
    } finally {
      wait(false)
    }
  }
  // Recording replays the test first only when it starts with Open, like its runs.
  const recordsFrom = draft?.steps[0]?.action === 'Open'
  const failedAt = state.replayFailed
    ? (draft?.steps.findIndex((s) => s.id === state.replayFailed!.step) ?? -1)
    : -1
  // Recorded steps go after this many existing steps, or at the end when undefined.
  const placed = (id?: string) => (id ? (draft?.steps.findIndex((s) => s.id === id) ?? -1) : -1)
  const placeAt =
    placed(state.place?.before) >= 0
      ? placed(state.place?.before)
      : placed(state.place?.after) >= 0
        ? placed(state.place?.after) + 1
        : undefined
  const closePicker = () =>
    guard(async () => {
      await api('picker/close', {})
      await refresh()
    })
  // Replays every step in a visible browser so the tester can pick an element to check.
  const pickCheck = () =>
    guard(async () => {
      if (!draft) return
      wait(true)
      try {
        await api('picker', { env: selected?.id, steps: parseDefinition({...draft,steps:activeSteps(draft)}).steps })
        await refresh()
      } finally {
        wait(false)
      }
    })
  // Adds the check as the last step only now, after the tester confirms it.
  const confirmCheck = (check: StepDraft) =>
    guard(async () => {
      if (!draft) return
      const next = { ...draft, steps: [...draft.steps, createStep(check)] }
      parseDefinition(next)
      const saved = await api<Test>('tests', next)
      await api('picker/close', {})
      // Adding the check is one undo level, like any other edit.
      changes.remember(draft)
      autosave.reset(saved)
      edit(saved)
      await refresh()
    })
  // Saves the chosen target only now, after the tester confirms the previewed match.
  const confirmRepair = () =>
    guard(async () => {
      const picked = state.picker?.candidates?.[state.picker.choice ?? 0]
      if (!draft || !state.picker || !picked) return
      const { matches: _, ...target } = picked
      const next = {
        ...draft,
        steps: draft.steps.map((s) =>
          s.id === state.picker!.step ? ({ ...s, target } as Step) : s,
        ),
      }
      parseDefinition(next)
      const saved = await api<Test>('tests', next)
      await api('picker/close', {})
      // The repair is one undo level, like any other edit.
      changes.remember(draft)
      autosave.reset(saved)
      edit(saved)
      await refresh()
    })
  return (
    <div className={sidebar ? 'shell' : 'shell collapsed'}>
      <aside>
        <div
          className={
            isElectron
              ? 'sidebar-header drag-region' + (isMac ? ' clear-window-buttons' : '')
              : 'sidebar-header'
          }
        >
          <div className="brand">
            <span className="brand-mark" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
                <path
                  d="M12 2.5C12.9 8.7 15.3 11.1 21.5 12C15.3 12.9 12.9 15.3 12 21.5C11.1 15.3 8.7 12.9 2.5 12C8.7 11.1 11.1 8.7 12 2.5Z"
                  fill="currentColor"
                />
                <circle cx="12" cy="12" r="2.1" fill="var(--brand-core)" />
              </svg>
            </span>
            <span className="brand-name">Vesper</span>
          </div>
        </div>
        <div className="sidebar-body">
          <ProjectSwitcher
            project={state.project}
            projects={state.projects ?? []}
            disabled={lock}
            onSwitch={(id) => void guard(() => enterProject(() => api('projects/current', { id })))}
            onCreate={(name) => enterProject(() => api('projects', { name }))}
          />
          <small>Workspace</small>
          <div className="nav-group">
            {(['Tests', 'Runs', 'Environments', 'Cloud', 'Settings'] as const).map((name, i) => {
              const Icon = [FlaskConical, History, Globe2, Cloud, Settings][i]
              return (
                <button
                  disabled={lock}
                  key={name}
                  className={page === name ? 'nav selected' : 'nav'}
                  onClick={() => navigate(name)}
                >
                  <Icon />
                  <span>{name}</span>
                  {i === 0 && <span className="nav-count">{library.size}</span>}
                </button>
              )
            })}
          </div>
        </div>
      </aside>
      <div className="body">
        <div className="sheet">
          <header
            className={
              isElectron
                ? 'drag-region' + (isMac && !sidebar ? ' clear-window-buttons' : '')
                : undefined
            }
          >
            <button
              className="flat sidebar-toggle"
              aria-label={sidebar ? 'Hide sidebar' : 'Show sidebar'}
              title={sidebar ? 'Hide sidebar' : 'Show sidebar'}
              aria-expanded={sidebar}
              onClick={() => showSidebar(!sidebar)}
            >
              <PanelLeft />
            </button>
            {state.project?.name ?? 'Workspace'} <ChevronRight />
            <span className="crumb-current">{head}</span>
            <div className="grow" />
            <div className="select">
              <Globe2 />
              <select
                aria-label="Environment"
                disabled={lock}
                value={selected?.id || ''}
                onChange={(e) => choose(e.target.value)}
              >
                {state.envs.map((e) => (
                  <option key={e.id} value={e.id}>
                    {e.name}
                  </option>
                ))}
              </select>
              <ChevronDown />
            </div>
            {selected && (
              <details className="excerpts">
                <summary
                  title="Response excerpts approved for new runs on this environment"
                >
                  <FileText />
                  {approved ? 'Excerpts · ' + approved.urls.join(', ') : 'Excerpts off'}
                </summary>
                <div className="excerpts-panel">
                  <ExcerptFields
                    value={excerpts[selected.id] ?? noExcerpts}
                    onChange={(next) => setExcerpts((all) => ({ ...all, [selected.id]: next }))}
                  />
                  <small>
                    Applies to new runs and Run to here on {selected.name} until Vesper closes.
                    Reruns keep the approval of the run they repeat.
                  </small>
                </div>
              </details>
            )}
          </header>
          <main key={state.project?.id} className={!draft && run ? 'wide' : undefined}>
            <BrowserNotice api={api} />
            <SecretMigration
              migrations={state.migrations ?? []}
              envs={state.envs}
              store={state.secretStore}
              migrate={() =>
                guard(async () => {
                  await api('envs/migrate', { migrate: state.migrations })
                  await refresh()
                })
              }
              keep={() =>
                guard(async () => {
                  await api('envs/migrate', { keep: state.migrations })
                  await refresh()
                })
              }
            />
            {error && (
              <div className="error">
                {error}
                <button onClick={() => warn('')}>
                  <X />
                </button>
              </div>
            )}
            {draft ? (
              <>
                <div className="row">
                  <button disabled={lock} onClick={() => navigate('Tests')}>
                    <ArrowLeft /> Tests
                  </button>
                  <DraftBar
                    api={api}
                    draft={draft}
                    edit={edit}
                    autosave={{ ...autosave, reset: loaded }}
                    lock={lock}
                    guard={guard}
                    refresh={async () => {
                      await refresh()
                    }}
                    runDraft={(id) => launch(id, undefined, false, { draft: true })}
                  />
                  {!draft.cases && breakpoints(draft.id).length > 0 && (
                    <button
                      className="primary"
                      disabled={lock}
                      onClick={() =>
                        guard(async () => {
                          const marks = breakpoints(draft.id)
                          const t = await save()
                          if (t)
                            await launch(t.id, undefined, false, {
                              breakpoints: marks,
                              draft: true,
                            })
                        })
                      }
                    >
                      <Bug /> Save & debug
                    </button>
                  )}
                </div>
                <input
                  className="title"
                  placeholder="Name your test"
                  aria-label="Test name"
                  value={draft.name}
                  onChange={(e) => changes.change({ name: e.target.value }, 'name')}
                />
                <fieldset disabled={lock}>
                <CaseEditor draft={draft} env={selected} api={api} active={activeId} onActive={chooseCase}
                  onEdit={id=>{select(id);handles.current.get(id)?.focus()}}
                  onChange={(cases,steps)=>changes.change({cases,...(steps&&{steps})})}
                  onRun={(caseIds,debug)=>guard(async()=>{
                    const t=await save()
                    if(!t)return
                    const options:RunOptions={caseIds}
                    if(debug){
                      const route=activeSteps(t).filter(s=>!s.disabled)
                      const marks=route.filter(s=>breakpoints(draft.id).includes(s.id)).map(s=>s.id)
                      options.breakpoints=marks.length?marks:[route[0].id]
                    }
                    await launch(t.id,undefined,false,{draft:true,...options})
                  })}/>
                </fieldset>
                <div className="row">
                  <h3>Test steps</h3>
                  <span className="count">{draft.steps.length}</span>
                  <div className="grow" />
                  <button
                    title="Undo (Ctrl+Z)"
                    aria-label="Undo"
                    disabled={lock || !changes.canUndo}
                    onClick={changes.undo}
                  >
                    <Undo2 />
                  </button>
                  <button
                    title="Redo (Ctrl+Shift+Z)"
                    aria-label="Redo"
                    disabled={lock || !changes.canRedo}
                    onClick={changes.redo}
                  >
                    <Redo2 />
                  </button>
                  <button
                    disabled={busy || picking || rec}
                    title="Open a browser at the selected step and highlight its target"
                    onClick={() =>
                      guard(async () => {
                        if (!selected) throw Error('Create an environment first')
                        const at =
                          chosenStep ?? draft.steps.find((s) => !isPageStep(s)) ?? draft.steps[0]
                        wait(true)
                        try {
                          select(at.id)
                          const opened = await api<InspectorState>('inspect/open', {
                            env: selected.id,
                            steps: activeSteps(draft),
                            step: at.id,
                          })
                          setShown({ open: true, step: opened.step, matches: opened.matches })
                          await refresh()
                        } finally {
                          wait(false)
                        }
                      })
                    }
                  >
                    <Eye />
                    {inspecting && chosen >= 0
                      ? 'Replay to step ' + (chosen + 1)
                      : 'Show in browser'}
                  </button>
                  {inspecting && (
                    <button
                      onClick={() =>
                        guard(async () => {
                          await api('inspect/close', {})
                          setShown(undefined)
                          await refresh()
                        })
                      }
                    >
                      <EyeOff /> Close browser
                    </button>
                  )}
                  <button
                    disabled={busy || picking || inspecting}
                    className={rec ? 'stop' : ''}
                    title={
                      rec || !recordsFrom
                        ? undefined
                        : 'Replay the test through its last step, then record new steps after it'
                    }
                    onClick={() => guard(() => (rec ? finishRecording() : startRecording()))}
                  >
                    {rec ? <Square /> : <Disc color="#dc2626" />}
                    {rec
                      ? 'Finish recording (' + state.steps.length + ')'
                      : busy
                        ? 'Opening browser…'
                        : recordsFrom
                          ? 'Record from step ' + draft.steps.length
                          : 'Record steps'}
                  </button>
                  {rec && !state.replayFailed && (
                    <button
                      onClick={() =>
                        guard(async () => {
                          await api('record/pause', { paused: !state.paused })
                          await refresh()
                        })
                      }
                    >
                      {state.paused ? <Play /> : <Pause />}
                      {state.paused ? 'Resume recording' : 'Pause recording'}
                    </button>
                  )}
                </div>
                {rec && state.replayFailed && (
                  <div className="targetWarning row" role="region" aria-label="Replay stopped">
                    <TriangleAlert />
                    <span className="grow">
                      {state.replayFailed.error} Recording is paused before step {failedAt + 1}.
                      Repair the step, or record from here: new steps go before it.
                    </span>
                    {failedAt >= 0 && (
                      <button
                        onClick={() =>
                          guard(async () => {
                            const env = selected?.id
                            await finishRecording(true)
                            await repair(draft.steps[failedAt], env)
                          })
                        }
                      >
                        <Crosshair />
                        Repair step {failedAt + 1}
                      </button>
                    )}
                    <button
                      onClick={() =>
                        guard(async () => {
                          await api('record/continue', {})
                          await refresh()
                        })
                      }
                    >
                      <Disc color="#dc2626" />
                      Record from here
                    </button>
                    <button onClick={() => guard(() => finishRecording(true))}>Cancel</button>
                  </div>
                )}
                <p>
                  {rec && state.replayFailed
                    ? 'Nothing is captured until you choose Record from here.'
                    : rec && state.paused
                      ? 'Paused. Explore freely: nothing is captured until you resume.'
                      : rec
                        ? 'Interact with the browser window, or right-click any element to add an evaluation. Finish recording to insert captured clicks, fields and selections' +
                          (placeAt === undefined
                            ? '.'
                            : placeAt
                              ? ' after step ' + placeAt + '.'
                              : ' at the start.') +
                          ' Passwords are recorded as variables.'
                        : 'Open uses the selected environment. Use . for its start page. Find elements by role and name, test ID, label, exact text or CSS selector. Use {{name}} in a value for an environment variable.'}
                </p>
                <p>
                  Select a step number to pause before that step when you run from the editor. Run
                  to here starts a fresh browser and executes through a step, then pauses.
                  {breakpoints(draft.id).length > 0 &&
                    ' Pauses before step ' +
                      draft.steps
                        .flatMap((s, i) => (breakpoints(draft.id).includes(s.id) ? [i + 1] : []))
                        .join(', ') +
                      '.'}
                </p>
                <p>
                  Drag a step by its handle, or focus the handle and press the Up and Down arrow
                  keys, to reorder. Disabled steps stay in the test and are skipped when it runs.
                  Show in browser replays the steps before the selected step, then highlights its
                  target; select another step to highlight it there. Record from step N replays the
                  steps through N in the recording window, then inserts what you record after it;
                  record from any step with its record button.
                </p>
                {(inspecting || rec) &&
                  chosenStep &&
                  shown?.open &&
                  shown.step === chosenStep.id && (
                    <p className="shown" role="status">
                      <Crosshair />
                      {typeof chosenStep.target === 'string'
                        ? 'Step ' + (chosen + 1) + ' has no element to highlight.'
                        : !shown.matches
                          ? 'Step ' +
                            (chosen + 1) +
                            ' matches nothing on the browser’s current page.' +
                            (inspecting ? ' Replay to step ' + (chosen + 1) + ' to reach it.' : '')
                          : 'Step ' +
                            (chosen + 1) +
                            ' is highlighted in the browser · ' +
                            (shown.matches === 1 ? '1 match' : shown.matches + ' matches')}
                    </p>
                  )}
                {state.picker && !state.picker.step && (
                  <CheckPanel
                    picker={state.picker}
                    choose={(choice) =>
                      guard(async () => {
                        await api('picker/choose', { choice })
                        await refresh()
                      })
                    }
                    cancel={closePicker}
                    add={confirmCheck}
                  />
                )}
                {state.picker?.step && (
                  <RepairPanel
                    picker={state.picker}
                    steps={draft.steps}
                    choose={(choice) =>
                      guard(async () => {
                        await api('picker/choose', { choice })
                        await refresh()
                      })
                    }
                    cancel={closePicker}
                    confirm={confirmRepair}
                  />
                )}
                <fieldset disabled={lock}>
                  <span className="sr-only" role="status">
                    {announcement}
                  </span>
                  {draft.steps.map((s, i) => {
                    const change = (steps: Step[]) => changes.change({ steps })
                    // Typing into one field of one step is a single undo level.
                    const patch = (update: Partial<Step>, typing?: string) =>
                      changes.change(
                        {
                          steps: draft.steps.map((v, j) =>
                            j === i ? ({ ...v, ...update } as Step) : v,
                          ),
                        },
                        typing && s.id + ':' + typing,
                      )
                    const finding =
                      findings?.run === lastRun?.id ? findings?.steps[s.id] : undefined
                    const flagged =
                      finding && finding.target === JSON.stringify(s.target) ? finding : undefined
                    return (
                      <Fragment key={s.id}>
                        <div
                          className={
                            'step row' +
                            (s.id === focused ? ' selected' : '') +
                            (s.disabled ? ' off' : '') +
                            (moving && moving.over === i && moving.from !== i
                              ? moving.from < i
                                ? ' dropAfter'
                                : ' dropBefore'
                              : '')
                          }
                          role="group"
                          aria-label={'Step ' + (i + 1)}
                          onFocus={() => select(s.id)}
                          onClick={() => select(s.id)}
                          onDragOver={(e) => {
                            if (!moving) return
                            e.preventDefault()
                            if (moving.over !== i) setMoving({ ...moving, over: i })
                          }}
                          onDrop={(e) => {
                            e.preventDefault()
                            if (moving) reorder(moving.from, i)
                            setMoving(undefined)
                          }}
                        >
                          <p className="sentence">
                            {s.disabled && <span className="chip">Disabled · skipped</span>}
                            <span>{describeStep(s)}</span>
                            {draft.cases && <CaseChips table={draft.cases} step={s} active={activeId} />}
                          </p>
                          <button
                            className="handle"
                            draggable
                            aria-label={'Reorder step ' + (i + 1)}
                            title="Drag, or press the Up and Down arrow keys, to reorder"
                            ref={(el) => {
                              if (el) handles.current.set(s.id, el)
                              else handles.current.delete(s.id)
                            }}
                            onDragStart={(e) => {
                              e.dataTransfer.effectAllowed = 'move'
                              e.dataTransfer.setData('text/plain', s.id)
                              const row = e.currentTarget.closest('.step')
                              if (row) e.dataTransfer.setDragImage(row, 16, 16)
                              setMoving({ from: i })
                            }}
                            onDragEnd={() => setMoving(undefined)}
                            onKeyDown={(e) => {
                              const to = (
                                {
                                  ArrowUp: i - 1,
                                  ArrowDown: i + 1,
                                  Home: 0,
                                  End: draft.steps.length - 1,
                                } as Record<string, number>
                              )[e.key]
                              if (to === undefined) return
                              e.preventDefault()
                              reorder(i, to)
                              setRefocus(s.id)
                            }}
                          >
                            <GripVertical />
                          </button>
                          <button
                            className={
                              'gutter' + (breakpoints(draft.id).includes(s.id) ? ' on' : '')
                            }
                            title={
                              s.disabled
                                ? 'Disabled steps are skipped and never pause'
                                : 'Pause before step ' + (i + 1)
                            }
                            disabled={s.disabled}
                            aria-pressed={breakpoints(draft.id).includes(s.id)}
                            onClick={() => {
                              const marks = breakpoints(draft.id)
                              mark(
                                draft.id,
                                marks.includes(s.id)
                                  ? marks.filter((b) => b !== s.id)
                                  : [...marks, s.id],
                              )
                            }}
                          >
                            {i + 1}
                          </button>
                          <select
                            aria-label="Action"
                            value={s.action}
                            onChange={(e) => {
                              const action = e.target.value as Action
                              // Keep the target when switching between element actions, or
                              // between Open and Check URL.
                              const next = blank(
                                action,
                                typeof s.target === 'string' ? undefined : s.target,
                              )
                              if (paths.includes(action) && paths.includes(s.action))
                                next.target = s.target
                              change(
                                draft.steps.map((v, j) =>
                                  j === i ? ({ ...next, id: s.id } as Step) : v,
                                ),
                              )
                            }}
                          >
                            {actions.map((a) => (
                              <option key={a}>{a}</option>
                            ))}
                          </select>
                          {s.action === 'Check request' && (
                            <select
                              aria-label="Method"
                              value={s.method ?? ''}
                              onChange={(e) =>
                                patch({
                                  method: (e.target.value || undefined) as (typeof methods)[number],
                                })
                              }
                            >
                              <option value="">Any method</option>
                              {methods.map((m) => (
                                <option key={m}>{m}</option>
                              ))}
                            </select>
                          )}
                          {s.action === 'Check screenshot' ? (
                            <>
                              <select
                                aria-label="Screenshot scope"
                                value={s.target === 'page' ? 'page' : 'element'}
                                onChange={(e) =>
                                  patch({
                                    target:
                                      e.target.value === 'page'
                                        ? 'page'
                                        : { by: 'text', value: '' },
                                  })
                                }
                              >
                                <option value="page">Page</option>
                                <option value="element">Element</option>
                              </select>
                              {s.target !== 'page' && (
                                <TargetInputs
                                  target={s.target}
                                  onChange={(target, typing) =>
                                    patch({ target }, typing ? 'target' : undefined)
                                  }
                                />
                              )}
                              <BaselineChoice
                                baseline={s.baseline}
                                onChange={(baseline) =>
                                  changes.change((c) =>
                                    c.steps.some(
                                      (v) => v.id === s.id && v.action === 'Check screenshot',
                                    )
                                      ? {
                                          steps: c.steps.map((v) =>
                                            v.id === s.id && v.action === 'Check screenshot'
                                              ? { ...v, baseline }
                                              : v,
                                          ),
                                        }
                                      : undefined,
                                  )
                                }
                                onError={warn}
                              />
                            </>
                          ) : isPageStep(s) ? (
                            <input
                              aria-label="Target"
                              className="grow"
                              placeholder={
                                s.action === 'Check request'
                                  ? 'URL pattern, e.g. /basket/*'
                                  : 'Path or URL'
                              }
                              value={s.target}
                              onChange={(e) => patch({ target: e.target.value }, 'target')}
                            />
                          ) : (
                            <>
                              <TargetInputs
                                target={s.target}
                                onChange={(target, typing) =>
                                  patch({ target }, typing ? 'target' : undefined)
                                }
                              />
                              {s.action === 'Upload file' && (
                                <FileChoice
                                  file={s.file}
                                  // Read asynchronously: applied to the draft as it is now.
                                  onChange={(file) =>
                                    changes.change((c) =>
                                      c.steps.some(
                                        (v) => v.id === s.id && v.action === 'Upload file',
                                      )
                                        ? {
                                            steps: c.steps.map((v) =>
                                              v.id === s.id && v.action === 'Upload file'
                                                ? { ...v, file }
                                                : v,
                                            ),
                                          }
                                        : undefined,
                                    )
                                  }
                                  onError={warn}
                                />
                              )}
                            </>
                          )}
                          {valueHints[s.action] && (
                            <input
                              aria-label="Value"
                              className={templated.includes(s.action) ? undefined : 'short'}
                              placeholder={valueHints[s.action]}
                              inputMode={
                                s.action === 'Check screenshot'
                                  ? 'decimal'
                                  : ['Check count', 'Check request'].includes(s.action)
                                    ? 'numeric'
                                    : undefined
                              }
                              value={s.value}
                              onChange={(e) => patch({ value: e.target.value }, 'value')}
                            />
                          )}
                          {templated.includes(s.action) && (
                            <>
                              <button
                                title="Use variable"
                                onClick={() =>
                                  guard(async () => {
                                    const name = prompt(
                                      'Variable name. Its value comes from the environment when the test runs.',
                                      variablesIn(s.value)[0] ?? '',
                                    )?.trim()
                                    if (!name) return
                                    variableName.parse(name)
                                    // Keep the typed value as the variable's value in the selected
                                    // environment, unless that environment already defines it.
                                    const typed = variablesIn(s.value).length ? '' : s.value
                                    // A name like password or token becomes a secret variable.
                                    const target = state.envs.find((e) => e.id === selected?.id)
                                    if (
                                      typed &&
                                      target &&
                                      !builtIn.includes(target.id) &&
                                      !Object.hasOwn(target.variables ?? {}, name) &&
                                      !target.secrets?.includes(name)
                                    ) {
                                      await api(
                                        'envs',
                                        secretLike(name)
                                          ? {
                                              ...target,
                                              secrets: [...(target.secrets ?? []), name],
                                              secretValues: { [name]: typed },
                                            }
                                          : {
                                              ...target,
                                              variables: { ...target.variables, [name]: typed },
                                            },
                                      )
                                      await refresh()
                                    }
                                    patch({ value: variable(name) })
                                  })
                                }
                              >
                                <Braces />
                              </button>
                            </>
                          )}
                          <button
                            title="Record from here"
                            disabled={inspecting}
                            onClick={() => guard(() => startRecording(i))}
                          >
                            <Disc />
                          </button>
                          <button
                            title="Run to here"
                            onClick={() =>
                              guard(async () => {
                                const t = await save()
                                if (t) {
                                  const route=activeSteps(t)
                                  const through=route.findIndex(step=>step.id===s.id)
                                  if(through<0)throw Error('Choose a case that executes this step')
                                  await runToHere(route,through,t.id,undefined,true)
                                }
                              })
                            }
                          >
                            <ArrowRightToLine />
                          </button>
                          <button
                            title="Disable step"
                            aria-pressed={!!s.disabled}
                            className={s.disabled ? 'on' : ''}
                            onClick={() =>
                              change(
                                draft.steps.map((v, j) =>
                                  j === i ? setDisabled(v, !v.disabled) : v,
                                ),
                              )
                            }
                          >
                            <PowerOff />
                          </button>
                          <button
                            title="Delete step"
                            onClick={() => {
                              const steps=draft.steps.filter((_, j) => i !== j)
                              if(!draft.cases)return change(steps)
                              const cases=structuredClone(draft.cases)
                              delete cases.bindings[s.id]
                              for(const split of cases.splits) for(const p of split.paths)p.stepIds=p.stepIds.filter(id=>id!==s.id)
                              changes.change({steps,cases})
                            }}
                          >
                            <Trash2 />
                          </button>
                          {s.action === 'Drag' && (
                            <div className="destination" role="group" aria-label="Drop on">
                              <span>Drop on</span>
                              <TargetInputs
                                target={s.to}
                                name="Destination"
                                onChange={(to, typing) =>
                                  patch({ to } as Partial<Step>, typing ? 'to' : undefined)
                                }
                              />
                            </div>
                          )}
                        </div>
                        {flagged && (
                          <div className="targetWarning row" role="status">
                            <TriangleAlert />
                            <span className="grow">
                              {flagged.matches
                                ? 'This target matched ' +
                                  flagged.matches +
                                  ' elements in the last run. Make it more specific.'
                                : 'This target matched nothing in the last run.'}
                            </span>
                            <button onClick={() => repair(s)}>
                              <Crosshair />
                              Repair
                            </button>
                          </div>
                        )}
                      </Fragment>
                    )
                  })}
                  <div className="row">
                    <button
                      onClick={() =>
                        changes.change({ steps: [...draft.steps, createStep(blank())] })
                      }
                    >
                      <Plus />
                      Add step
                    </button>
                    <button onClick={pickCheck}>
                      <Crosshair />
                      Pick element to check
                    </button>
                  </div>
                </fieldset>
                {(() => {
                  const names = variablesIn(...draft.steps.filter(s=>!draft.cases?.bindings[s.id]).map((s) => s.value))
                  const missing = names.filter(
                    (n) =>
                      !Object.hasOwn(selected?.variables ?? {}, n) &&
                      !selected?.secretsSet?.includes(n),
                  )
                  return (
                    names.length > 0 && (
                      <p>
                        Variables: {names.join(', ')}.{' '}
                        {missing.length > 0 && (
                          <span className="stop">
                            Set {missing.join(', ')} in {selected?.name ?? 'an environment'} before
                            running.
                          </span>
                        )}
                      </p>
                    )
                  )
                })()}
                <Versions api={api} draft={draft} />
                <p>
                  Use test data only. Passwords and fields marked sensitive are recorded as secret
                  variables. Other recorded values and report snapshots may contain private
                  information.
                </p>
              </>
            ) : run ? (
              <Report
                key={run.id}
                run={run}
                env={selected}
                back={() => navigate('Runs')}
                discard={() =>
                  guard(async () => {
                    if (confirm('Delete this run and its report?')) {
                      await api('run/' + run.id, undefined, 'DELETE')
                      navigate('Runs')
                      await refresh()
                    }
                  })
                }
                rerun={(original,refreshDates) => guard(() => launch(undefined, run.id, original,{refreshDates}))}
                siblings={run.groupId?state.runs.filter(r=>r.groupId===run.groupId):[]}
                switchRun={id=>guard(async()=>view(await openReport(id)))}
                runToHere={(n) => guard(() => runToHere(run.test.steps, n, undefined, run.id))}
                control={(action) =>
                  guard(async () => {
                    await api('runs/' + run.id + '/' + action, {})
                  })
                }
              />
            ) : (
              <>
                <div className="row heading">
                  <div>
                    <h1>
                      {page === 'Tests'
                        ? 'Test library'
                        : page === 'Runs'
                          ? 'Test runs'
                          : page === 'Cloud'
                            ? 'Cloud'
                            : page === 'Settings'
                              ? 'Settings'
                              : 'Environments'}
                    </h1>
                    <p>
                      {page === 'Tests'
                        ? 'Create, organise and run your browser tests. Suites group tests to run together.'
                        : page === 'Runs'
                          ? 'Review results and replay each step.'
                          : page === 'Cloud'
                            ? 'Share published versions through the cloud API.'
                            : page === 'Settings'
                              ? settingsTab === 'Project'
                                ? 'Preferences for ' + (state.project?.name ?? 'this project') + '.'
                                : 'Preferences for Vesper on this machine.'
                              : 'Choose where your tests run.'}
                    </p>
                  </div>
                  <div className="grow" />
                  {page === 'Tests' ? (
                    <SplitButton
                      onClick={() => openTest()}
                      menuLabel="More create options"
                      items={[
                        {
                          label: 'New Suite',
                          icon: <FolderPlus />,
                          onSelect: () => createSuite(true),
                        },
                      ]}
                    >
                      <Plus /> New Test
                    </SplitButton>
                  ) : page === 'Environments' ? (
                    <button
                      className="primary"
                      onClick={() => editEnv({ id: '', name: '', url: '' })}
                    >
                      <Plus /> Add environment
                    </button>
                  ) : null}
                </div>
                {page === 'Tests' &&
                  (() => {
                    const activeTests = state.tests.filter((t) => !t.archived)
                    let passing = 0,
                      failing = 0
                    for (const t of activeTests) {
                      const st = latestRun(t,state.runs,selected?.id)?.status
                      if (st === 'Passed') passing++
                      else if (st === 'Failed') failing++
                    }
                    const published = activeTests.filter((t) => t.published).length
                    return (
                      <div className="stats" aria-label="Workspace overview">
                        <div className="stat">
                          <hr />
                          <div className="stat-label">Active tests</div>
                          <div className="stat-value">{activeTests.length}</div>
                          <div className="stat-meta">
                            <span className="badge neutral">{published} published</span>
                            <span>in library</span>
                          </div>
                        </div>
                        <div className="stat">
                          <hr />
                          <div className="stat-label">Passing</div>
                          <div className="stat-value">{passing}</div>
                          <div className="stat-meta">
                            <span className="badge lime">
                              {activeTests.length
                                ? Math.round((passing / activeTests.length) * 100) + '%'
                                : '0%'}
                            </span>
                            <span>on {selected?.name ?? 'current env'}</span>
                          </div>
                        </div>
                        <div className="stat">
                          <hr />
                          <div className="stat-label">Failing</div>
                          <div className="stat-value">{failing}</div>
                          <div className="stat-meta">
                            <span className={failing ? 'badge rose' : 'badge neutral'}>
                              {failing ? 'Needs attention' : 'All clear'}
                            </span>
                            <span>latest run</span>
                          </div>
                        </div>
                        <div className="stat">
                          <hr />
                          <div className="stat-label">Total runs</div>
                          <div className="stat-value">{state.runs.length}</div>
                          <div className="stat-meta">
                            <span className="badge neutral">{state.envs.length} envs</span>
                            <span>configured</span>
                          </div>
                        </div>
                      </div>
                    )
                  })()}
                {page === 'Runs' &&
                  (() => {
                    const finished = state.runs.filter((r) => !active(r))
                    const passedCount = finished.filter((r) => r.status === 'Passed').length
                    const activeCount = state.runs.length - finished.length
                    const rate = finished.length
                      ? Math.round((passedCount / finished.length) * 100) + '%'
                      : '—'
                    return (
                      <div className="stats" aria-label="Runs overview">
                        <div className="stat">
                          <hr />
                          <div className="stat-label">Total runs</div>
                          <div className="stat-value">{state.runs.length}</div>
                          <div className="stat-meta">
                            <span className="badge neutral">{finished.length} completed</span>
                            <span>recorded</span>
                          </div>
                        </div>
                        <div className="stat">
                          <hr />
                          <div className="stat-label">Pass rate</div>
                          <div className="stat-value">{rate}</div>
                          <div className="stat-meta">
                            <span className="badge lime">{passedCount} passed</span>
                            <span>across all envs</span>
                          </div>
                        </div>
                        <div className="stat">
                          <hr />
                          <div className="stat-label">Open failures</div>
                          <div className="stat-value">{failed.length}</div>
                          <div className="stat-meta">
                            <span className={failed.length ? 'badge rose' : 'badge neutral'}>
                              {failed.length ? 'Retryable' : 'None'}
                            </span>
                            <span>latest per test and case</span>
                          </div>
                        </div>
                        <div className="stat">
                          <hr />
                          <div className="stat-label">In progress</div>
                          <div className="stat-value">{activeCount}</div>
                          <div className="stat-meta">
                            <span className={activeCount ? 'badge sky' : 'badge neutral'}>
                              {activeCount ? 'Active' : 'Idle'}
                            </span>
                            <span>
                              {state.settings.concurrency === 1
                                ? '1 at a time'
                                : 'up to ' + state.settings.concurrency + ' parallel'}
                            </span>
                          </div>
                        </div>
                      </div>
                    )
                  })()}
                {page === 'Runs' && (
                  <div className="row toolbar">
                    <div className="search">
                      <Search />
                      <input
                        placeholder="Search runs…"
                        value={search}
                        onChange={(e) => filter(e.target.value)}
                      />
                    </div>
                    <div className="grow" />
                    <button
                      disabled={!failed.length}
                      title="Retry the latest failed run for each filtered test and environment"
                      onClick={() =>
                        guard(async () => {
                          for (const r of failed) await api('runs', { parent: r.id })
                          filter('')
                          await refresh()
                        })
                      }
                    >
                      <RotateCcw />
                      Retry failures ({failed.length})
                    </button>
                  </div>
                )}
                {page === 'Tests' ? (
                  <Library
                    api={api}
                    tests={state.tests}
                    suites={state.suites}
                    runs={state.runs}
                    env={selected}
                    guard={guard}
                    refresh={async () => void (await refresh())}
                    open={openTest}
                    run={(id) => launch(id)}
                    report={async (id) => {
                      view(await openReport(id))
                      go('Runs')
                    }}
                    runAll={async (ids) => {
                      for (const id of ids) await api('runs', { test: id, env: selected.id })
                      navigate('Runs')
                      await refresh()
                    }}
                    runSuite={async (s) => {
                      await api('suites/' + s.id + '/run', { env: selected.id })
                      navigate('Runs')
                      await refresh()
                    }}
                    creatingSuite={creating}
                    onCreateSuite={() => createSuite(false)}
                  />
                ) : page === 'Cloud' ? (
                  <CloudPage
                    api={api}
                    guard={guard}
                    refresh={async () => void (await refresh())}
                    link={link}
                  />
                ) : page === 'Settings' ? (
                  <div className="settings">
                    <div className="settings-tabs" role="tablist" aria-label="Settings">
                      {(['Project', 'System'] as const).map((tab) => (
                        <button
                          key={tab}
                          type="button"
                          role="tab"
                          id={'settings-tab-' + tab}
                          aria-selected={settingsTab === tab}
                          aria-controls={settingsTab === tab ? 'settings-panel' : undefined}
                          tabIndex={settingsTab === tab ? 0 : -1}
                          className={settingsTab === tab ? 'active' : undefined}
                          onClick={() => setSettingsTab(tab)}
                          onKeyDown={(e) => {
                            // Two tabs: every arrow, Home and End moves to the other one.
                            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return
                            e.preventDefault()
                            const next =
                              e.key === 'Home'
                                ? 'Project'
                                : e.key === 'End'
                                  ? 'System'
                                  : tab === 'Project'
                                    ? 'System'
                                    : 'Project'
                            setSettingsTab(next)
                            document.getElementById('settings-tab-' + next)?.focus()
                          }}
                        >
                          {tab}
                        </button>
                      ))}
                    </div>
                    <div
                      role="tabpanel"
                      id="settings-panel"
                      aria-labelledby={'settings-tab-' + settingsTab}
                    >
                      {settingsTab === 'Project' ? (
                        <>
                          <section className="settings-section">
                            <div className="settings-info">
                              <h2>Project</h2>
                              <p>
                                Each project keeps its own tests, environments, suites, runs and
                                data sets. Switch projects in the sidebar.
                              </p>
                            </div>
                            <div className="settings-control">
                              <ProjectSettings
                                project={state.project}
                                contents={{
                                  tests: state.tests.length,
                                  envs: state.envs.length,
                                  suites: state.suites.length,
                                  runs: state.runs.length,
                                }}
                                deletable={(state.projects?.length ?? 0) > 1}
                                disabled={lock}
                                onRename={async (name) => {
                                  await api('projects/' + state.project!.id + '/rename', { name })
                                  await refresh()
                                }}
                                onDelete={() =>
                                  enterProject(() =>
                                    api('projects/' + state.project!.id + '/delete', {}),
                                  )
                                }
                              />
                            </div>
                          </section>
                          <hr />
                          <section className="settings-section">
                            <div className="settings-info">
                              <h2>Environment</h2>
                              <p>Where this project's tests run unless you choose another.</p>
                            </div>
                            <div className="settings-control">
                              <div className="settings-row">
                                <div>
                                  <strong>Active environment</strong>
                                  <span>{selected?.url || 'No environment configured'}</span>
                                </div>
                                <select
                                  aria-label="Default environment"
                                  disabled={lock}
                                  value={selected?.id || ''}
                                  onChange={(e) => choose(e.target.value)}
                                >
                                  {state.envs.map((e) => (
                                    <option key={e.id} value={e.id}>
                                      {e.name}
                                    </option>
                                  ))}
                                </select>
                              </div>
                            </div>
                          </section>
                        </>
                      ) : (
                        <>
                          <section className="settings-section">
                            <div className="settings-info">
                              <h2>Appearance</h2>
                              <p>
                                Choose how Vesper looks. System automatically matches your device
                                light or dark mode.
                              </p>
                            </div>
                            <div className="settings-control">
                              <div
                                className="theme-picker"
                                role="radiogroup"
                                aria-label="Color theme"
                              >
                                {(
                                  [
                                    ['system', 'System', 'Match OS setting', Monitor],
                                    ['light', 'Light', 'Always light', Sun],
                                    ['dark', 'Dark', 'Always dark', Moon],
                                  ] as const
                                ).map(([value, title, desc, Icon]) => (
                                  <button
                                    key={value}
                                    type="button"
                                    role="radio"
                                    aria-checked={theme === value}
                                    className={
                                      'theme-option' + (theme === value ? ' selected' : '')
                                    }
                                    onClick={() => setTheme(value)}
                                  >
                                    <Icon />
                                    <strong>{title}</strong>
                                    <span>{desc}</span>
                                  </button>
                                ))}
                              </div>
                            </div>
                          </section>
                          <hr />
                          <section className="settings-section">
                            <div className="settings-info">
                              <h2>Updates</h2>
                              <p>Vesper downloads new versions in the background.</p>
                            </div>
                            <div className="settings-control">
                              <AppUpdates />
                            </div>
                          </section>
                          <hr />
                          <section className="settings-section">
                            <div className="settings-info">
                              <h2>Local runs</h2>
                              <p>How tests run on this machine, and the browser they open.</p>
                            </div>
                            <div className="settings-control">
                              <div className="settings-row">
                                <div>
                                  <strong>Parallel runs</strong>
                                  <span>
                                    Run up to {state.settings.concurrency} test
                                    {state.settings.concurrency === 1 ? '' : 's'} at the same time
                                    on this machine.
                                  </span>
                                </div>
                                <div className="stepper" role="group" aria-label="Parallel runs">
                                  <button
                                    type="button"
                                    aria-label="Decrease parallel runs"
                                    disabled={state.settings.concurrency <= 1}
                                    onClick={() => setConcurrency(state.settings.concurrency - 1)}
                                  >
                                    <Minus />
                                  </button>
                                  <span className="stepper-value" aria-live="polite">
                                    {state.settings.concurrency}
                                  </span>
                                  <button
                                    type="button"
                                    aria-label="Increase parallel runs"
                                    disabled={state.settings.concurrency >= MAX_CONCURRENCY}
                                    onClick={() => setConcurrency(state.settings.concurrency + 1)}
                                  >
                                    <Plus />
                                  </button>
                                </div>
                              </div>
                              <div className="settings-row">
                                <div>
                                  <strong>Browser runner</strong>
                                  <span>
                                    <LocalBrowser api={api} fallback="Chromium runner" />
                                  </span>
                                </div>
                                <span className={running ? 'badge sky' : 'badge lime'}>
                                  {running ? 'Running' : 'Ready'}
                                </span>
                              </div>
                              <BrowserSettings api={api} />
                              {Object.keys(breaks).length > 0 && (
                                <div className="settings-row">
                                  <div>
                                    <strong>Saved breakpoints</strong>
                                    <span>
                                      {Object.values(breaks).reduce(
                                        (n, list) => n + list.length,
                                        0,
                                      )}{' '}
                                      across {Object.keys(breaks).length} test
                                      {Object.keys(breaks).length === 1 ? '' : 's'}
                                    </span>
                                  </div>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setBreaks({})
                                      try {
                                        localStorage.removeItem(BREAKPOINTS)
                                      } catch {}
                                    }}
                                  >
                                    Clear all
                                  </button>
                                </div>
                              )}
                            </div>
                          </section>
                        </>
                      )}
                    </div>
                  </div>
                ) : (
                  <div className="table">
                    {page === 'Runs' ? (
                      <>
                        <div className="tr th">
                          <span>Test name</span>
                          <span>Result</span>
                          <span>Started</span>
                          <span>Duration</span>
                        </div>
                        {Array.from(groupRuns(runs),([id,items])=>{
                          const first=items[0]
                          const row=(r:Summary)=>(
                          <button
                            key={r.id}
                            className="tr"
                            onClick={() => guard(async () => view(await openReport(r.id)))}
                          >
                            <div>
                              {r.caseInfo ? (first.suite ? r.test.name + ' · ' : '') + r.caseInfo.label : r.test.name}
                              {r.caseInfo?.paths.length ? ' · '+r.caseInfo.paths.join(' → ') : ''}
                              <label>
                                {r.env.name} · {ranLabel(r)}
                              </label>
                            </div>
                            <Status run={r} />
                            <span>{date(r.created)}</span>
                            <span>
                              {ms(r.duration)} <ChevronRight />
                            </span>
                          </button>
                        )
                        if(!first.caseInfo && !first.suite)return row(first)
                        const pending=items.filter(active)
                        const retry=items.filter(r=>failed.includes(r))
                        // A suite run lists its tests in suite order; their cases follow each test.
                        const ordered=first.suite?[...items].sort((a,b)=>a.suite!.position-b.suite!.position):items
                        return <details key={id} className="case-group" open>
                          <summary>{first.suite
                            ? <>Suite {first.suite.name} · {first.env.name} · {first.suite.size} test{first.suite.size===1?'':'s'}{items.length!==first.suite.size && ' · '+items.length+' runs'} · {suiteCounts(items)}</>
                            : <>{first.test.name} · {items.length} of {first.caseInfo!.total??first.groupSize} cases · {items.filter(r=>r.status==='Passed').length} passed · {items.filter(r=>r.status==='Failed').length} failed
                          {pending.length>0 && ' · '+pending.length+' pending'}
                          {items.some(r=>r.status==='Cancelled') && ' · '+items.filter(r=>r.status==='Cancelled').length+' cancelled'}</>}
                          </summary>
                          {ordered.map(row)}
                          {pending.length>0 && <button onClick={()=>guard(async()=>{
                            await Promise.all(pending.map(r=>api('runs/'+r.id+'/stop',{})))
                            await refresh()
                          })}>Cancel remaining ({pending.length})</button>}
                          {retry.length>0 && <button onClick={()=>guard(async()=>{
                            for(const r of retry)await api('runs',{parent:r.id})
                            await refresh()
                          })}>Retry failed {first.suite?'tests':'cases'} ({retry.length})</button>}
                        </details>
                        })}
                        {!runs.length && (
                          <p className="empty">
                            No runs found. Run a test from the library to see its report.
                          </p>
                        )}
                      </>
                    ) : (
                      state.envs.map((e) => (
                        <div className="row env" key={e.id}>
                          <Globe2 />
                          <div className="grow">
                            {e.name}
                            <label>{e.url}</label>
                          </div>
                          {!builtIn.includes(e.id) && (
                            <>
                              <button title="Edit environment" onClick={() => editEnv(e)}>
                                <Pencil />
                              </button>
                              <button title="Delete environment" onClick={() => remove('env', e)}>
                                <Trash2 />
                              </button>
                            </>
                          )}
                          <button onClick={() => choose(e.id)}>
                            {selected?.id === e.id ? (
                              <>
                                <Check />
                                Selected
                              </>
                            ) : (
                              'Use environment'
                            )}
                          </button>
                        </div>
                      ))
                    )}
                  </div>
                )}
                {page === 'Tests' &&
                  state.envs.some((e) => e.id === selected?.id && e.id === 'demo') && (
                    <div className="tip">
                      <Activity />
                      <div>
                        <strong>Try a failed run</strong>
                        <p>
                          Run the notebook test on Demo · Staging. Inspect the failed basket
                          request, then rerun on Demo · Fixed.
                        </p>
                      </div>
                    </div>
                  )}
              </>
            )}
          </main>
        </div>
      </div>
      {ask && <RunToHereDialog ask={ask} cancel={() => confirmRun(undefined)} />}
      {environment && (
        <div className="overlay">
          <form
            onSubmit={(e) => {
              e.preventDefault()
              guard(async () => {
                const variables: Record<string, string> = {}
                for (const [i, line] of vars.split('\n').entries()) {
                  if (!line.trim()) continue
                  const at = line.indexOf('=')
                  if (at < 1) throw Error('Variables line ' + (i + 1) + ': use name=value')
                  variables[line.slice(0, at).trim()] = line.slice(at + 1)
                }
                // An empty Replace or Set field changes nothing.
                const secretValues = Object.fromEntries(
                  Object.entries(secretEdits).filter(([, value]) => value !== ''),
                )
                const saved = await api('envs', {
                  ...environment,
                  variables,
                  secretValues: Object.keys(secretValues).length ? secretValues : undefined,
                })
                editEnv(undefined)
                choose(saved.id)
                await refresh()
              })
            }}
          >
            <h2>Environment</h2>
            <p>Name</p>
            <input
              required
              value={environment.name}
              onChange={(e) => configure({ ...environment, name: e.target.value })}
            />
            <p>Base URL</p>
            <input
              type="url"
              required
              placeholder="https://staging.example.com"
              value={environment.url}
              onChange={(e) => configure({ ...environment, url: e.target.value })}
            />
            <p>Time zone</p>
            <input aria-label="Time zone" list="zones" placeholder="UTC" value={environment.timeZone??''}
              onChange={e=>configure({...environment,timeZone:e.target.value||undefined})}/>
            <datalist id="zones">{['UTC',...Intl.supportedValuesOf('timeZone')].map(zone=><option key={zone} value={zone}/>)}</datalist>
            <p>Variables</p>
            <textarea
              aria-label="Variables"
              rows={4}
              spellCheck={false}
              placeholder={'username=ada\nlocale=en-GB'}
              value={vars}
              onChange={(e) => setVars(e.target.value)}
            />
            <label>
              One name=value per line. Steps use {'{{name}}'}. Stored as plain text on this machine
              and never saved in reports.
            </label>
            <SecretVariables
              names={environment.secrets ?? []}
              set={environment.secretsSet ?? []}
              edits={secretEdits}
              plain={plainNames(vars)}
              store={state.secretStore}
              change={(secrets, edits) => {
                configure({ ...environment, secrets })
                editSecrets(edits)
              }}
              makeSecret={(name) => {
                // Move the plain line, value and all, to the secret variables.
                const lines = vars.split('\n')
                const line = lines.find((l) => l.slice(0, l.indexOf('=')).trim() === name)
                const value = line?.slice(line.indexOf('=') + 1) ?? ''
                setVars(lines.filter((l) => l !== line).join('\n'))
                configure({ ...environment, secrets: [...(environment.secrets ?? []), name] })
                if (value) editSecrets({ ...secretEdits, [name]: value })
              }}
            />
            {error && <p className="stop">{error}</p>}
            <div className="row">
              <button
                type="button"
                onClick={() => {
                  editEnv(undefined)
                  warn('')
                }}
              >
                Cancel
              </button>
              <button className="primary">Save environment</button>
            </div>
          </form>
        </div>
      )}
    </div>
  )
}
/** Names of the plain variables in the editor's name=value lines. */
function plainNames(vars: string) {
  return vars.split('\n').flatMap((line) => {
    const at = line.indexOf('=')
    return at > 0 ? [line.slice(0, at).trim()] : []
  })
}
function Report({
  siblings,switchRun,
  run: r,
  env,
  back,
  rerun,
  runToHere,
  control,
  discard,
}: {
  run: ReportIndex
  env: Env
  back: () => void
  siblings:Summary[]
  switchRun:(id:string)=>void
  rerun: (original: boolean,refreshDates?:boolean) => void
  runToHere: (step: number) => void
  control: (action: string) => void
  discard: () => void
}) {
  const [cursor, seek] = useState<number>(),
    [, loaded] = useState(0),
    [failure, fail] = useState<{ step: number; attempt: number }>(),
    [attempt, retry] = useState(0)
  const index = cursor ?? Math.max(0, focus(r))
  const frame = r.frames[index]
  const live = active(r)
  // While paused, the next step to execute. Steps run in order, so it follows the last frame.
  const next = r.status === 'Paused' ? r.frames.length : undefined
  const marks = new Set(r.debug?.breakpoints)
  // Selected step on demand (cached), then its neighbours once it is on screen.
  useEffect(() => {
    if (!frame) return
    let current = true
    fail(undefined)
    load(r.id, index, live).then(
      () => current && loaded((n) => n + 1),
      () => current && fail({ step: index, attempt }),
    )
    if (!live)
      for (const n of [index - 1, index + 1])
        if (r.frames[n]) {
          load(r.id, n).catch(() => {})
          picture(r.frames[n].image)
        }
    return () => {
      current = false
    }
  }, [r, index, attempt])
  const requests = (cached === r.id && known.get(index)?.requests) || undefined
  const unavailable = !requests && failure?.step === index && failure.attempt === attempt
  const scoped = (scope: 'setup' | 'teardown') =>
    (cached === r.id && known.get(scope)?.requests) || undefined
  return (
    <>
      <div className="report-header">
        <div className="report-header-main">
          <div className="row reportTitle">
            <button className="back-btn" onClick={back} title="Back to Runs">
              <ArrowLeft />
              Runs
            </button>
            <h2>{r.test.name}{r.caseInfo && ' · '+r.caseInfo.label}</h2>
            <Status run={r} />
          </div>
          <p className="report-meta">
            {r.env.name} · {r.env.url} · {ranLabel(r)} · {date(r.created)}{' '}
            {r.duration ? ' · ' + ms(r.duration) : ''}
            {r.browser ? ' · ' + browserName(r.browser) : ''}
            {r.parent ? ' · Rerun' : ''}
            {r.debug ? ' · Debug session' : ''}
          </p>
        </div>
        <div className="row report-actions">
          {live ? (
            <>
              <span className="mode live">
                Live execution
                {next !== undefined && r.test.steps[next]
                  ? ' · paused before step ' +
                    (next + 1) +
                    (INTERACTIONS.includes(r.test.steps[next].action)
                      ? ', which may change data'
                      : '')
                  : ''}
              </span>
              {r.status === 'Paused' && (
                <button onClick={() => control('step')}>
                  <SkipForward />
                  Step
                </button>
              )}
              <button
                disabled={r.status === 'Queued'}
                onClick={() => control(r.status === 'Paused' ? 'resume' : 'pause')}
              >
                {r.status === 'Paused' ? 'Resume' : 'Pause after step'}
              </button>
              <button className="stop" onClick={() => control('stop')}>
                <Square />
                Stop run
              </button>
            </>
          ) : (
            <>
              <button title="Delete report" onClick={discard}>
                <Trash2 />
              </button>
              {frame && (
                <button
                  title="Start a fresh browser session and execute through the selected step"
                  onClick={() => runToHere(index)}
                >
                  <ArrowRightToLine />
                  Run to step {index + 1}
                </button>
              )}
              {env?.url !== r.env.url && (
                <button onClick={() => rerun(false)}>
                  <Play />
                  Run on {env?.name}
                </button>
              )}
              {r.caseInfo?.relative && <button onClick={()=>rerun(true,true)}>Run again with today's dates</button>}
              <button className="primary" onClick={() => rerun(true)}>
                <RotateCcw />
                Rerun original
              </button>
            </>
          )}
        </div>
      </div>
      {r.bodyExcerpts && (
        <p className="excerpt-approval">
          Response excerpts approved for {excerptLine(r.bodyExcerpts)}
        </p>
      )}
      {r.caseInfo && <div className="row case-report">
        {siblings.length>1 && <select aria-label="Case report" value={r.id} onChange={e=>switchRun(e.target.value)}>
          {siblings.map(item=><option key={item.id} value={item.id}>{item.caseInfo?.label} · {item.status}</option>)}
        </select>}
        <strong>{r.caseInfo.paths.join(' → ')}</strong>
        {Object.entries(r.caseInfo.inputs).map(([k,v])=><span key={k}>{k} · {v}</span>)}
        <span>{r.caseInfo.timeZone}</span>
      </div>}
      {(live || r.failed !== undefined || r.status === 'Failed') && (
        <Milestones r={r} jump={seek} />
      )}
      {r.error && <div className="error">{r.error}</div>}
      <ReportPanes
        steps={r.test.steps.map((s, i) => {
          const f = r.frames[i],
            Icon =
              s.action === 'Open'
                ? ExternalLink
                : s.action === 'Select'
                  ? ChevronsUpDown
                  : s.action === 'Click'
                    ? MousePointer2
                    : s.action === 'Hover'
                      ? Pointer
                      : s.action === 'Upload file'
                        ? Upload
                        : s.action === 'Drag'
                          ? Move
                          : s.action.startsWith('Check')
                            ? CircleCheck
                            : Keyboard
          const target =
            s.action === 'Check request' ? expectedRequest(s) : describeStepTarget(s)
          return {
            key: s.id ?? String(i),
            name: i + 1 + '. ' + s.action + ' ' + target,
            icon: <Icon />,
            content: (
              <>
                {marks.has(s.id) && <i className="dot" title="Breakpoint" />}
                {i + 1}. {s.action}
                <label>{target}</label>
                {f?.error && f.expected !== undefined && (
                  <label className="outcome">{outcome(f.expected, f.actual ?? '')}</label>
                )}
                {f?.skipped && <em className="Skipped">Disabled · skipped</em>}
                {i === r.passed && <em className="Passed">Last success</em>}
                {i === r.failed && <em className="Failed">First failure</em>}
                {i === next && <em className="Paused">Paused before this step</em>}
              </>
            ),
            end: f?.error ? (
              <X color="#e11d48" />
            ) : f && succeeded(f) ? (
              <Check color="#059669" />
            ) : null,
          }
        })}
        frames={r.frames}
        index={index}
        seek={seek}
        image={frame?.image && '/images/' + frame.image}
        baselineImage={frame?.baselineImage && '/images/' + frame.baselineImage}
        diffImage={frame?.diffImage && '/images/' + frame.diffImage}
        placeholder={
          frame?.skipped
            ? 'Step ' + (index + 1) + ' is disabled and was skipped'
            : live
              ? 'Capturing…'
              : 'Snapshot unavailable'
        }
        live={live}
        omitted={{ ...r.dropped, capture: r.truncated }}
        network={{
          requests,
          unavailable,
          onRetry: () => retry((n) => n + 1),
          setup: { count: r.setup, list: scoped('setup') },
          teardown: { count: r.teardown, list: scoped('teardown') },
          onOpen: (scope) =>
            load(r.id, scope, live).then(
              () => loaded((n) => n + 1),
              () => {},
            ),
          labels: r.test.steps.map((s) => s.action + ' ' + describeStepTarget(s)),
        }}
      />
    </>
  )
}
/** Picked element's candidate targets with their match counts. Choosing one previews it. */
function Candidates({
  picker,
  choose,
  many,
}: {
  picker: PickerState
  choose: (choice: number) => void
  /** The step may match several elements (count checks). */
  many?: boolean
}) {
  const chosen = picker.candidates?.[picker.choice ?? 0]
  if (!chosen) return null
  return (
    <>
      <p>The browser highlights what the selected target matches.</p>
      {picker.candidates!.map((c, i) => (
        <label className="candidate" key={i}>
          <input
            type="radio"
            name="candidate"
            checked={i === picker.choice}
            onChange={() => choose(i)}
          />
          <span className="grow">
            {kinds[c.by]} · {describeTarget(c)}
          </span>
          <span className={c.matches === 1 || (many && c.matches) ? 'count' : 'count bad'}>
            {c.matches} {c.matches === 1 ? 'match' : 'matches'}
          </span>
        </label>
      ))}
      {chosen.matches !== 1 && !(many && chosen.matches) && (
        <p className="targetWarning" role="status">
          <TriangleAlert />
          {chosen.matches
            ? 'This target matches ' + chosen.matches + ' elements. Choose one with 1 match.'
            : 'This target matches nothing on this page.'}
        </p>
      )}
    </>
  )
}
/** Picker controls for repairing a step: choose a previewed target, then confirm or cancel. */
function RepairPanel({
  picker,
  steps,
  choose,
  cancel,
  confirm,
}: {
  picker: PickerState
  steps: Step[]
  choose: (choice: number) => void
  cancel: () => void
  confirm: () => void
}) {
  const index = steps.findIndex((s) => s.id === picker.step)
  const step = steps[index]
  const chosen = picker.candidates?.[picker.choice ?? 0]
  // A count check may match any number of elements; every other step needs exactly one.
  const many = step?.action === 'Check count'
  return (
    <section className="repair" aria-label="Repair step">
      <h3>
        <Crosshair /> Repair step {index + 1}
      </h3>
      {step && <p>Current target: {describeTarget(step.target)}</p>}
      {picker.status === 'opening' ? (
        <p>Opening Chromium and replaying the earlier steps…</p>
      ) : !chosen ? (
        <p>
          Click the element this step should use in the Chromium window. Earlier steps were replayed
          there and may have changed application data.
        </p>
      ) : (
        <Candidates picker={picker} choose={choose} many={many} />
      )}
      <div className="row">
        <div className="grow" />
        <button onClick={cancel}>Cancel</button>
        <button
          className="primary"
          disabled={!step || !chosen || (many ? !chosen.matches : chosen.matches !== 1)}
          onClick={confirm}
        >
          <Check /> Confirm and save
        </button>
      </div>
    </section>
  )
}
/**
 * Picker controls for adding a check: pick an element in the browser, choose its target and the
 * kind of check, adjust the expected value (prefilled from the element), then add it as the last
 * step.
 */
function CheckPanel({
  picker,
  choose,
  cancel,
  add,
}: {
  picker: PickerState
  choose: (choice: number) => void
  cancel: () => void
  add: (step: StepDraft) => void
}) {
  const chosen = picker.candidates?.[picker.choice ?? 0]
  const [kind, setKind] = useState<ElementCheck>('Check visible')
  const [typed, type] = useState<string>()
  const sample = picker.sample
  // Prefilled from the picked element until the tester edits it.
  const prefill =
    kind === 'Check count'
      ? String(chosen?.matches ?? 1)
      : kind === 'Check value'
        ? (sample?.value ?? '')
        : kind === 'Check text'
          ? (sample?.text.split('\n')[0].trim().slice(0, 160) ?? '')
          : ''
  const expected = typed ?? prefill
  useEffect(() => type(undefined), [kind, sample?.text, sample?.value, picker.choice])
  const many = kind === 'Check count'
  const ready = !!chosen && (many || chosen.matches === 1)
  return (
    <section className="repair" aria-label="Add a check">
      <h3>
        <Crosshair /> Add a check
      </h3>
      {picker.status === 'opening' ? (
        <p>Opening Chromium and replaying every step…</p>
      ) : !chosen ? (
        <p>
          Click the element to check in the Chromium window. The test's steps were replayed there
          and may have changed application data.
        </p>
      ) : (
        <>
          <Candidates picker={picker} choose={choose} many={many} />
          <div className="checkKinds" role="radiogroup" aria-label="Check">
            {elementChecks.map((k) => (
              <label key={k}>
                <input type="radio" name="check" checked={k === kind} onChange={() => setKind(k)} />
                {k}
              </label>
            ))}
          </div>
          {kind !== 'Check visible' && (
            <div className="row">
              <input
                aria-label="Expected"
                className="grow"
                placeholder={valueHints[kind]}
                value={expected}
                onChange={(e) => type(e.target.value)}
              />
            </div>
          )}
        </>
      )}
      <div className="row">
        <div className="grow" />
        <button onClick={cancel}>Cancel</button>
        <button
          className="primary"
          disabled={!ready}
          onClick={() => {
            const { matches: _, ...target } = chosen!
            add(
              kind === 'Check count'
                ? { action: kind, target, value: expected.trim() }
                : {
                    action: kind,
                    target,
                    value: kind === 'Check visible' ? '' : literal(expected),
                  },
            )
          }}
        >
          <Check /> Add check
        </button>
      </div>
    </section>
  )
}
syncDesktopClasses()
createRoot(document.getElementById('root')!).render(<App />)
