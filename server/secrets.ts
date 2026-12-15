// Values of secret environment variables, kept outside the workspace database. The names stay on
// the environment (Env.secrets); the values live in the same kind of store as the cloud
// credentials (server/cloud.ts): Electron passes one encrypted with safeStorage, `npm run dev`
// uses the clearly labelled file fallback (mode 600, or an ACL granting only the current user on
// Windows) and tests use memory. Values are never returned to the editor.

import { electronStore, fileStore, memoryStore, type Keeper, type Port } from './cloud.ts'

/** Secret values by environment ID, then variable name. */
export type SecretValues = Record<string, Record<string, string>>
export type SecretStore = Keeper<SecretValues>

/** Name of the fallback file in the workspace directory under `npm run dev`. */
export const secretsFile = 'variable-secrets.json'

/** The labelled plain-file fallback outside Electron. */
export const secretFileStore = (path: string): SecretStore =>
  fileStore<SecretValues>(path, 'secret variables')

/** Secrets kept by the Electron main process with safeStorage (desktop/main.cjs). */
export const electronSecretStore = (port: Port, label: string, project?: string): SecretStore =>
  electronStore<SecretValues>(port, label, 'secrets', project)

/** In-memory secrets, forgotten on restart. For tests. */
export const memorySecretStore = (): SecretStore => memoryStore<SecretValues>()

/**
 * The service's view of a secret store: loaded once, then cached in memory. Writes are applied in
 * order and reach the cache only after the store has kept them, so a failed save changes nothing.
 */
export function secretVault(store: SecretStore) {
  let cache: Promise<SecretValues> | undefined
  let queue: Promise<unknown> = Promise.resolve()
  // A failed load (e.g. no OS credential store) is retried next time rather than cached.
  const load = () =>
    (cache ??= store.load().then(
      (v) => v ?? {},
      (e) => {
        cache = undefined
        throw e
      },
    ))
  function write(change: (all: SecretValues) => SecretValues) {
    const next = queue.then(async () => {
      const all = change(structuredClone(await load()))
      for (const [env, values] of Object.entries(all))
        if (!Object.keys(values).length) delete all[env]
      if (Object.keys(all).length) await store.save(all)
      else await store.clear()
      cache = Promise.resolve(all)
    })
    queue = next.catch(() => {})
    return next
  }
  return {
    label: store.label,
    secure: store.secure,
    /** The secret values of one environment. */
    values: async (env: string): Promise<Record<string, string>> => ({ ...(await load())[env] }),
    /** Names of the environment's secrets that have a value. */
    names: async (env: string) => Object.keys((await load())[env] ?? {}),
    /** Set (string) or clear (null) values; names not in `keep` are removed. */
    update: (env: string, values: Record<string, string | null>, keep?: readonly string[]) =>
      write((all) => {
        const mine = { ...all[env] }
        for (const [name, value] of Object.entries(values))
          if (value === null) delete mine[name]
          else mine[name] = value
        if (keep) for (const name of Object.keys(mine)) if (!keep.includes(name)) delete mine[name]
        return { ...all, [env]: mine }
      }),
    /** Forget every secret of a deleted environment. */
    remove: (env: string) =>
      write((all) => {
        delete all[env]
        return all
      }),
  }
}
export type SecretVault = ReturnType<typeof secretVault>
