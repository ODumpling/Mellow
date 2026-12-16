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

/** Settings: rename the current project, or delete it once it holds nothing. */
export function ProjectSettings({
  project,
  deletable,
  disabled,
  onRename,
  onDelete,
}: {
  project?: Project
  /** Not the default project, which holds the demo. */
  deletable: boolean
  disabled: boolean
  onRename: (name: string) => Promise<unknown>
  onDelete: () => Promise<unknown>
}) {
  const [name, setName] = useState(project?.name ?? ''),
    [problem, setProblem] = useState(''),
    [saving, setSaving] = useState(false)
  useEffect(() => {
    setName(project?.name ?? '')
    setProblem('')
  }, [project?.id, project?.name])
  async function attempt(fn: () => Promise<unknown>) {
    setSaving(true)
    setProblem('')
    try {
      await fn()
    } catch (e) {
      setProblem((e as Error).message)
    } finally {
      setSaving(false)
    }
  }
  const unchanged = name.trim() === project?.name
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
      {deletable && (
        <div className="settings-row">
          <div>
            <strong>Delete project</strong>
            <span>
              Only a project without tests, environments, suites or runs can be deleted. Its data
              sets are deleted with it, and Vesper opens the default project.
            </span>
          </div>
          <button
            type="button"
            className="danger"
            disabled={disabled || saving}
            onClick={() => void attempt(onDelete)}
          >
            Delete
          </button>
        </div>
      )}
      {problem && (
        <span className="project-problem" role="alert">
          {problem}
        </span>
      )}
    </>
  )
}
