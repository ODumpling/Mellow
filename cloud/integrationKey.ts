import { randomBytes } from 'node:crypto'
import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Db } from './db.ts'
import { decryptSecret, encryptSecret, legacyIntegrationKey } from './integrations.ts'

// The key that encrypts integration tokens and webhook secrets (cloud/integrations.ts). There is no
// built-in key: without one, creating integrations, setting tokens and rotating webhook secrets fail
// with 503.

function fromFile(keyFile: string) {
  const key = readFileSync(keyFile, 'utf8').trim()
  if (!key) throw Error(keyFile + ' is empty: delete it to generate a new integration key')
  return key
}

/**
 * CLOUD_INTEGRATION_KEY, else CLOUD_SIGNING_KEY, else the key in `keyFile`. When the file does not
 * exist, a random key is generated and written there (mode 0600), so a single-process cloud keeps
 * its key outside the database. Without any of these, undefined.
 */
export function resolveIntegrationKey(
  env: NodeJS.ProcessEnv = process.env,
  keyFile?: string,
): string | undefined {
  if (env.CLOUD_INTEGRATION_KEY) return env.CLOUD_INTEGRATION_KEY
  if (env.CLOUD_SIGNING_KEY) return env.CLOUD_SIGNING_KEY
  if (!keyFile) return undefined
  try {
    return fromFile(keyFile)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
  const key = randomBytes(32).toString('base64url')
  mkdirSync(dirname(keyFile), { recursive: true })
  // Write a private temporary file, then link it into place: the key file appears complete or not
  // at all, and a key another process published first is never replaced.
  const temp = keyFile + '.' + randomBytes(6).toString('hex') + '.tmp'
  writeFileSync(temp, key + '\n', { mode: 0o600, flag: 'wx' })
  try {
    linkSync(temp, keyFile)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return fromFile(keyFile)
    throw e
  } finally {
    rmSync(temp, { force: true })
  }
  return key
}

/** Old keys from CLOUD_INTEGRATION_KEY_PREVIOUS (comma-separated), then CLOUD_SIGNING_KEY, which
 * encrypted secrets when CLOUD_INTEGRATION_KEY was not set. */
export function previousIntegrationKeys(env: NodeJS.ProcessEnv = process.env): string[] {
  const keys = (env.CLOUD_INTEGRATION_KEY_PREVIOUS ?? '')
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean)
  if (env.CLOUD_SIGNING_KEY) keys.push(env.CLOUD_SIGNING_KEY)
  return keys
}

function readable(encoded: string, key: string) {
  try {
    return decryptSecret(encoded, key)
  } catch {
    return undefined
  }
}

/**
 * Re-encrypt with `key` every stored integration token and webhook secret that only one of
 * `previous` or the legacy built-in key can decrypt. Secrets no known key decrypts are counted as
 * unreadable and left as they are.
 */
export async function reencryptIntegrationSecrets(db: Db, key: string, previous: string[] = []) {
  const candidates = [...new Set([...previous, legacyIntegrationKey])].filter((k) => k !== key)
  const rows = await db.query<{ id: string; tokenEnc: string | null; webhookSecretEnc: string }>(
    'SELECT id::text, token_enc AS "tokenEnc", webhook_secret_enc AS "webhookSecretEnc" FROM integrations',
  )
  let reencrypted = 0
  let unreadable = 0
  const migrate = (encoded: string | null) => {
    if (!encoded || readable(encoded, key) !== undefined) return encoded
    for (const old of candidates) {
      const plain = readable(encoded, old)
      if (plain === undefined) continue
      reencrypted++
      return encryptSecret(plain, key)
    }
    unreadable++
    return encoded
  }
  // Each column changes only if it still holds what was read, so a secret another process set
  // meanwhile (already under the current key) is never overwritten with the old value.
  for (const row of rows) {
    const tokenEnc = migrate(row.tokenEnc)
    if (tokenEnc !== row.tokenEnc)
      await db.query('UPDATE integrations SET token_enc = $3 WHERE id = $1 AND token_enc = $2', [
        row.id,
        row.tokenEnc,
        tokenEnc,
      ])
    const webhookSecretEnc = migrate(row.webhookSecretEnc)
    if (webhookSecretEnc !== row.webhookSecretEnc)
      await db.query(
        'UPDATE integrations SET webhook_secret_enc = $3 WHERE id = $1 AND webhook_secret_enc = $2',
        [row.id, row.webhookSecretEnc, webhookSecretEnc],
      )
  }
  return { reencrypted, unreadable }
}
