import { useEffect, useState } from 'react'
import { ChevronDown, FolderKanban } from 'lucide-react'
import type { Project } from './model'

const NEW = '\u0000new'

/** The sidebar's project choice. Choosing **New project…** asks for a name, creates the project
 * and switches to it. */
export function ProjectSwitcher({
  project,
  projects,
  disabled,
  onSwitch,
  onCreate,
}: {
  project?: Project
  projects: Project[]
  disabled: boolean
  onSwitch: (id: string) => void
  onCreate: (name: string) => Promise<unknown>
}) {
  const [naming, setNaming] = useState(false),
    [name, setName] = useState(''),
    [problem, setProblem] = useState(''),
    [saving, setSaving] = useState(false)
  const cancel = () => {
    setNaming(false)
    setName('')
    setProblem('')
  }
  async function create() {
    setSaving(true)
    setProblem('')
    try {
      await onCreate(name)
      cancel()
    } catch (e) {
      setProblem((e as Error).message)
    } finally {
      setSaving(false)
    }
  }
  return (
    <div className="project-switcher">
      <small id="project-label">Project</small>
      <div className="select">
        <FolderKanban />
        <select
          aria-labelledby="project-label"
          disabled={disabled || saving}
          value={naming ? NEW : (project?.id ?? '')}
          onChange={(e) => {
            if (e.target.value === NEW) setNaming(true)
            else {
              cancel()
              onSwitch(e.target.value)
            }
          }}
        >
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
          <option value={NEW}>New project…</option>
        </select>
        <ChevronDown />
      </div>
      {naming && (
        <form
          className="project-new"
          onSubmit={(e) => {
            e.preventDefault()
            void create()
          }}
        >
          <input
            autoFocus
            aria-label="New project name"
            placeholder="e.g. example.com"
            maxLength={80}
            value={name}
            disabled={saving}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => e.key === 'Escape' && cancel()}
          />
          {problem && (
            <span className="project-problem" role="alert">
              {problem}
            </span>
          )}
          <div className="project-actions">
            <button type="button" disabled={saving} onClick={cancel}>
              Cancel
            </button>
            <button type="submit" className="primary" disabled={saving || !name.trim()}>
              Create
            </button>
          </div>
        </form>
      )}
    </div>
  )
}

/** What a project holds, counted for the delete confirmation. */
export type ProjectContents = { tests: number; envs: number; suites: number; runs: number }

const count = (n: number, one: string, many = one + 's') => n + ' ' + (n === 1 ? one : many)

/** Settings: rename the current project, or delete it with everything in it after confirming. */
export function ProjectSettings({
  project,
  contents,
  deletable,
  disabled,
  onRename,
  onDelete,
}: {
  project?: Project
  contents: ProjectContents
  /** Another project exists to open instead. */
  deletable: boolean
  disabled: boolean
  onRename: (name: string) => Promise<unknown>
  onDelete: () => Promise<unknown>
}) {
  const [name, setName] = useState(project?.name ?? ''),
    [problem, setProblem] = useState(''),
    [saving, setSaving] = useState(false),
    [confirming, setConfirming] = useState(false)
  useEffect(() => {
    setName(project?.name ?? '')
    setProblem('')
    setConfirming(false)
  }, [project?.id, project?.name])
  async function attempt(fn: () => Promise<unknown>) {
    setSaving(true)
    setProblem('')
    try {
      await fn()
      return true
    } catch (e) {
      setProblem((e as Error).message)
      return false
    } finally {
      setSaving(false)
    }
  }
  const unchanged = name.trim() === project?.name
  const held = [
    count(contents.tests, 'test'),
    count(contents.envs, 'environment'),
    count(contents.suites, 'suite'),
    count(contents.runs, 'run'),
  ]
  return (
    <>
      <form
        className="settings-row"
        onSubmit={(e) => {
          e.preventDefault()
          void attempt(() => onRename(name))
        }}
      >
        <label className="field grow">
          <span className="field-label">Project name</span>
          <input
            maxLength={80}
            value={name}
            disabled={disabled || saving}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <button type="submit" disabled={disabled || saving || unchanged || !name.trim()}>
          Rename
        </button>
      </form>
      <div className="settings-row">
        <div>
          <strong>Delete project</strong>
          <span>
            {deletable
              ? 'Permanently deletes this project with its tests, environments, suites, runs and data sets.'
              : 'Create another project before deleting this one.'}
          </span>
        </div>
        <button
          type="button"
          className="danger"
          disabled={disabled || saving || !deletable}
          onClick={() => {
            setProblem('')
            setConfirming(true)
          }}
        >
          Delete
        </button>
      </div>
      {problem && !confirming && (
        <span className="project-problem" role="alert">
          {problem}
        </span>
      )}
      {confirming && project && (
        <div
          className="overlay"
          onKeyDown={(e) => {
            if (e.key === 'Escape' && !saving) setConfirming(false)
          }}
        >
          <form
            className="project-delete"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="project-delete-title"
            aria-describedby="project-delete-detail"
            onSubmit={(e) => {
              e.preventDefault()
              void attempt(onDelete).then((ok) => ok && setConfirming(false))
            }}
          >
            <h2 id="project-delete-title">Delete “{project.name}”?</h2>
            <p id="project-delete-detail">
              This permanently deletes {held.slice(0, -1).join(', ')} and {held.at(-1)}, along with
              the project’s data sets and saved secrets. This can’t be undone.
            </p>
            {problem && (
              <span className="project-problem" role="alert">
                {problem}
              </span>
            )}
            <div className="row">
              <button
                type="button"
                autoFocus
                disabled={saving}
                onClick={() => setConfirming(false)}
              >
                Cancel
              </button>
              <button type="submit" className="danger" disabled={saving}>
                {saving ? 'Deleting…' : 'Delete project'}
              </button>
            </div>
          </form>
        </div>
      )}
    </>
  )
}
