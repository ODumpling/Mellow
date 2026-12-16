import { createHmac, randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import type { EnvironmentSnapshot } from './environments.ts'

// Secret resolution. WORKER ONLY: call this when a run starts executing, never from an API route.
// Environments store references like `env:STAGING_PASSWORD`; a provider turns the part after the
// scheme into a value on the worker. Values are never stored, logged or returned by the API.

/** Resolves the key of a reference with this provider's scheme, e.g. `env` for `env:NAME`. */
export interface SecretProvider {
  readonly scheme: string
  /** The secret's value, or undefined when this worker does not have it. */
  resolve(key: string): Promise<string | undefined>
}

/** The worker variable that holds `env:NAME` for a project: `MELLOW_SECRET_<PROJECT>__<NAME>`,
 * PROJECT being the project ID without dashes, uppercased. */
export const projectSecretVar = (projectId: string, name: string) =>
  'MELLOW_SECRET_' + projectId.replace(/-/g, '').toUpperCase() + '__' + name

/**
 * `env:NAME` from the worker's process environment, scoped to one project: it resolves only
 * `projectSecretVar(projectId, NAME)`, so a project can reach neither the worker's own settings
 * (DATABASE_URL, CLOUD_SIGNING_KEY…) nor another project's secrets.
 */
export function envSecrets(
  projectId: string,
  env: NodeJS.ProcessEnv = process.env,
): SecretProvider {
  return { scheme: 'env', resolve: async (key) => env[projectSecretVar(projectId, key)] }
}

/** Raised when a reference cannot be resolved. The message names the reference, never a value. */
export class SecretError extends Error {}

/** Combine providers; each reference goes to the one whose scheme it names. */
export function secretProviders(...providers: SecretProvider[]) {
  const by = new Map(providers.map((p) => [p.scheme, p]))
  return {
    async resolve(ref: string) {
      const at = ref.indexOf(':')
      const provider = by.get(ref.slice(0, at))
      if (at < 1 || !provider) throw new SecretError('No secret provider for ' + ref)
      const value = await provider.resolve(ref.slice(at + 1))
      if (value === undefined || value === '')
        throw new SecretError(ref + ' is not available on this worker')
      return value
    },
  }
}

const validKey = (key: string | undefined): key is string => !!key && key.length >= 16

/** Key for secret fingerprints: MELLOW_FINGERPRINT_KEY, shared by every worker. */
export function fingerprintKey(env: NodeJS.ProcessEnv = process.env) {
  const key = env.MELLOW_FINGERPRINT_KEY
  if (!validKey(key))
    throw new SecretError('Set MELLOW_FINGERPRINT_KEY (16+ characters) on the worker')
  return key
}

/** Why this worker cannot resolve secret references, or undefined when its key is usable. */
export function fingerprintKeyWarning(env: NodeJS.ProcessEnv = process.env) {
  if (validKey(env.MELLOW_FINGERPRINT_KEY)) return undefined
  return (
    'MELLOW_FINGERPRINT_KEY is not set (or shorter than 16 characters): runs against environments ' +
    'with secret references will end as infrastructure errors. Set the same key on every worker.'
  )
}

/**
 * Key for in-process workers of a local cloud (`npm run cloud`) when MELLOW_FINGERPRINT_KEY is not
 * set: random, generated once and kept in `file` (mode 0600, never in the database) so fingerprints
 * stay stable across restarts. Standalone and remote workers never call this: workers that compare
 * fingerprints must share one key, so they need it set explicitly.
 */
export function localFingerprintKey(
  file: string,
  env: NodeJS.ProcessEnv = process.env,
): { key: string; source: 'env' | 'file' | 'generated' } {
  if (env.MELLOW_FINGERPRINT_KEY) return { key: fingerprintKey(env), source: 'env' }
  let saved: string | undefined
  try {
    saved = readFileSync(file, 'utf8').trim()
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
  if (saved !== undefined) {
    if (!validKey(saved)) throw new SecretError(file + ' must hold a key of 16+ characters')
    return { key: saved, source: 'file' }
  }
  const key = randomBytes(32).toString('hex')
  writeFileSync(file, key + '\n', { mode: 0o600, flag: 'wx' })
  return { key, source: 'generated' }
}

/**
 * HMAC-SHA256 of reference and value under the server key. Equal fingerprints mean the secret did
 * not change between runs; the value cannot be recovered from it.
 */
export const fingerprint = (key: string, ref: string, value: string) =>
  createHmac('sha256', key)
    .update(ref + '\0' + value)
    .digest('hex')

/**
 * Resolve a snapshot's secret references on the worker at execution time. Returns values by
 * variable name, for `{{name}}` substitution, and fingerprints by name, for recording with the
 * run. Throws SecretError when a reference cannot be resolved.
 */
export async function resolveSecrets(
  snapshot: Pick<EnvironmentSnapshot, 'secretRefs'>,
  provider: SecretProvider | ReturnType<typeof secretProviders>,
  key: string = fingerprintKey(),
): Promise<{ values: Record<string, string>; fingerprints: Record<string, string> }> {
  const resolver = 'scheme' in provider ? secretProviders(provider) : provider
  const values: Record<string, string> = {}
  const fingerprints: Record<string, string> = {}
  for (const [name, ref] of Object.entries(snapshot.secretRefs)) {
    values[name] = await resolver.resolve(ref)
    fingerprints[name] = fingerprint(key, ref, values[name])
  }
  return { values, fingerprints }
}
