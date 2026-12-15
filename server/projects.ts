// Projects: separate local workspaces, each with its own tests, environments, runs, settings,
// secret variables and cloud connection. The default project is the workspace directory itself, so
// existing data stays where it is; every other project lives in `projects/<id>/` beside it. The
// list of projects is `projects.json` in the workspace directory.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'

export const DEFAULT_PROJECT = 'default'
export const projectName = z
  .string()
  .trim()
  .min(1, 'Enter a project name')
  .max(80, 'Use up to 80 characters')
const project = z.object({ id: z.string(), name: projectName })
export type Project = z.infer<typeof project>
/** A project ID that can name a directory: the default project or a UUID. */
export const projectId = z
  .string()
  .regex(/^(default|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/)

export function projects(root: string) {
  const file = join(root, 'projects.json')
  // Read once: only this service changes the list, and every request checks it.
  let cached: Project[] = existsSync(file)
    ? z.array(project).parse(JSON.parse(readFileSync(file, 'utf8')))
    : [{ id: DEFAULT_PROJECT, name: 'Default' }]
  const list = () => cached
  function save(next: Project[]) {
    writeFileSync(file + '.tmp', JSON.stringify(next, null, 2))
    renameSync(file + '.tmp', file)
    cached = next
  }
  function unique(name: string, except?: string) {
    const taken = list().some((p) => p.id !== except && p.name.toLowerCase() === name.toLowerCase())
    if (taken) throw Error('A project named ' + name + ' already exists')
  }
  return {
    list,
    has: (id: string) => list().some((p) => p.id === id),
    /** The directory that holds a project's workspace. */
    dir: (id: string) =>
      id === DEFAULT_PROJECT ? root : join(root, 'projects', projectId.parse(id)),
    add(raw: unknown) {
      const name = projectName.parse(raw)
      unique(name)
      const created = { id: randomUUID(), name }
      mkdirSync(join(root, 'projects', created.id), { recursive: true })
      save([...list(), created])
      return created
    },
    rename(id: string, raw: unknown) {
      const name = projectName.parse(raw)
      const all = list()
      if (!all.some((p) => p.id === id)) throw Error('This project no longer exists')
      unique(name, id)
      save(all.map((p) => (p.id === id ? { ...p, name } : p)))
      return { id, name }
    },
  }
}
