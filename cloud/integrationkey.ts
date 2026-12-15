import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

// The key that encrypts integration tokens and webhook secrets in the database (#51).
//
// Production (DATABASE_URL) needs CLOUD_INTEGRATION_KEY, or CLOUD_SIGNING_KEY as before; without
// one, integrations cannot be created or changed. Local development (`npm run cloud` with PGlite)
// generates a random key once and keeps it in a file next to the data directory, outside the
// database. CLOUD_INTEGRATION_KEY_PREVIOUS lists keys that are still tried when decrypting, so a
// key can be rotated: on start, secrets only an old key opens are encrypted again with the new one.

/** The built-in key of earlier versions. Only decrypts secrets they wrote; never encrypts. */
export const legacyIntegrationKey = 'mellow-cloud-local-dev-key-change-in-production'

const minLength = 16

function checked(name: string, value: string) {
  if (value.length < minLength) throw Error(name + ' must be at least 16 characters')
  return value
}

/**
 * The configured keys: CLOUD_INTEGRATION_KEY, else CLOUD_SIGNING_KEY (which earlier versions used
 * when set), and the comma-separated CLOUD_INTEGRATION_KEY_PREVIOUS.
 */
export function integrationKeysFromEnv(env: NodeJS.ProcessEnv = process.env): {
  key?: string
  previous: string[]
} {
  const key = env.CLOUD_INTEGRATION_KEY
    ? checked('CLOUD_INTEGRATION_KEY', env.CLOUD_INTEGRATION_KEY)
    : env.CLOUD_SIGNING_KEY || undefined
  const previous = (env.CLOUD_INTEGRATION_KEY_PREVIOUS ?? '')
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean)
  return { key, previous }
}

/** Where `npm run cloud` keeps its generated key: next to the PGlite data directory. */
export const integrationKeyFileFor = (dataDir: string) =>
  dataDir.replace(/[\\/]+$/, '') + '.integration-key'

let warned = false

/**
 * The development key in `file`, generated and written (owner read/write only) when missing.
 * Warns once per process that the key is generated, not configured.
 */
export function loadOrCreateKeyFile(file: string): string {
  let key: string
  try {
    key = checked(file, readFileSync(file, 'utf8').trim())
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    mkdirSync(dirname(file), { recursive: true })
    try {
      // 'wx' fails if another process created it meanwhile; then use theirs.
      writeFileSync(file, randomBytes(32).toString('base64url') + '\n', { mode: 0o600, flag: 'wx' })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
    }
    key = checked(file, readFileSync(file, 'utf8').trim())
  }
  try {
    chmodSync(file, 0o600)
  } catch {}
  if (!warned) {
    warned = true
    console.warn(
      'Integration secrets are encrypted with a key generated for local development, kept in ' +
        file +
        '. Set CLOUD_INTEGRATION_KEY (16+ characters) in production.',
    )
  }
  return key
}
