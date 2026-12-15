// The project this window shows (server/projects.ts). Each tab or window keeps its own choice for
// as long as it is open; a new one starts with the project chosen last.

const KEY = 'mellow-project'
export const DEFAULT_PROJECT = 'default'

function read(storage: () => Storage) {
  try {
    return storage().getItem(KEY)
  } catch {
    return null
  }
}

export const currentProject =
  read(() => sessionStorage) ?? read(() => localStorage) ?? DEFAULT_PROJECT
// Keep it for this tab, so a reload stays here when another tab chooses another project.
try {
  sessionStorage.setItem(KEY, currentProject)
} catch {}

/** Headers every request to the local service carries. */
export const localHeaders = { 'x-mellow': '1', 'x-mellow-project': currentProject }

/** A run image of this project. */
export const imageUrl = (image: string) =>
  '/images/' + image + '?project=' + encodeURIComponent(currentProject)

/** Show another project: this window reloads with its tests, environments and runs. */
export function openProject(id: string) {
  for (const storage of [() => sessionStorage, () => localStorage])
    try {
      storage().setItem(KEY, id)
    } catch {}
  location.reload()
}
