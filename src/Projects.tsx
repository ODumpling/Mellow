import { useEffect, useState, type FormEvent } from 'react'
import { ChevronDown, FolderKanban, Pencil, Plus } from 'lucide-react'
import { currentProject, DEFAULT_PROJECT, openProject } from './project'

export type Project = { id: string; name: string }
type Api = <T = any>(url: string, data?: unknown, method?: string) => Promise<T>

/**
 * The project this window shows, with New project and Rename. Each project has its own tests,
 * environments, runs and settings; switching reloads the window. Runs of the other projects keep
 * going.
 */
export function ProjectPicker({
  api,
  lock,
  onName,
  leave,
}: {
  api: Api
  lock: boolean
  onName: (name: string) => void
  /** Saves the open test first; false when the tester chose to stay. */
  leave: () => Promise<boolean>
}) {
  const [projects, setProjects] = useState<Project[]>([])
  const [form, setForm] = useState<'new' | 'rename'>()
  const [name, setName] = useState('')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    api<Project[]>('projects').then((list) => {
      // A project removed from projects.json, or another service's: show the default one.
      if (!list.some((p) => p.id === currentProject)) return openProject(DEFAULT_PROJECT)
      setProjects(list)
    }, console.error)
  }, [])
  const current = projects.find((p) => p.id === currentProject)
  useEffect(() => {
    if (current) onName(current.name)
  }, [current?.name])
  function show(next?: 'new' | 'rename') {
    setForm(next)
    setName(next === 'rename' ? (current?.name ?? '') : '')
    setError('')
  }
  async function submit(e: FormEvent) {
    e.preventDefault()
    setSaving(true)
    try {
      if (form === 'new') {
        if (!(await leave())) return
        const created = await api<Project>('projects', { name })
        return openProject(created.id)
      }
      const renamed = await api<Project>('projects/' + currentProject, { name })
      setProjects(projects.map((p) => (p.id === renamed.id ? renamed : p)))
      show()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setSaving(false)
    }
  }
  return (
    <div className="project">
      <div className="project-row">
        <div className="select">
          <FolderKanban />
          <select
            aria-label="Project"
            disabled={lock || !current}
            value={currentProject}
            onChange={async (e) => {
              const id = e.target.value
              if (await leave()) openProject(id)
              else e.target.value = currentProject
            }}
          >
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <ChevronDown />
        </div>
        <button
          className="flat"
          aria-label="New project"
          title="New project"
          aria-expanded={form === 'new'}
          disabled={lock || saving}
          onClick={() => show(form === 'new' ? undefined : 'new')}
        >
          <Plus />
        </button>
        <button
          className="flat"
          aria-label="Rename project"
          title="Rename project"
          aria-expanded={form === 'rename'}
          disabled={lock || saving || !current}
          onClick={() => show(form === 'rename' ? undefined : 'rename')}
        >
          <Pencil />
        </button>
      </div>
      {form && (
        <form className="project-form" onSubmit={submit}>
          <input
            aria-label={form === 'new' ? 'New project name' : 'Project name'}
            placeholder="Project name"
            autoFocus
            maxLength={80}
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => e.key === 'Escape' && show()}
          />
          {error && <div className="project-error">{error}</div>}
          <div className="row">
            <button className="primary" type="submit" disabled={saving || !name.trim()}>
              {form === 'new' ? 'Create project' : 'Rename'}
            </button>
            <button type="button" onClick={() => show()}>
              Cancel
            </button>
          </div>
          {form === 'new' && (
            <label>Starts empty, with its own tests, environments, runs and settings.</label>
          )}
        </form>
      )}
    </div>
  )
}
