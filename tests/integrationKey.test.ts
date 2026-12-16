import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  previousIntegrationKeys,
  reencryptIntegrationSecrets,
  resolveIntegrationKey,
} from '../cloud/integrationKey.ts'
import { decryptSecret, encryptSecret, legacyIntegrationKey } from '../cloud/integrations.ts'
import { bootCloud } from '../cloud/testing.ts'

// Integration secrets have no built-in key (#51): without a configured key nothing is encrypted,
// and secrets under an old key or the former built-in one move to the configured key on start.

const github = {
  provider: 'github',
  name: 'Acme',
  token: 'ghp_1234567890abcdef',
  config: { owner: 'acme', repo: 'web' },
}

test('without an integration key, creating an integration is refused and nothing is stored', async () => {
  const cloud = await bootCloud({ integrationKey: undefined })
  try {
    const res = await cloud.call('/v1/integrations', { body: github })
    assert.equal(res.status, 503)
    assert.match(res.body.message, /CLOUD_INTEGRATION_KEY/)
    const [{ n }] = await cloud.db.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM integrations',
    )
    assert.equal(n, 0)
  } finally {
    await cloud.close()
  }
})

test('with an integration key, secrets are encrypted with it', async () => {
  const key = 'a-configured-integration-key'
  const cloud = await bootCloud({ integrationKey: key })
  try {
    const res = await cloud.call('/v1/integrations', { body: github })
    assert.equal(res.status, 201, JSON.stringify(res.body))
    const [row] = await cloud.db.query<{ token: string; secret: string }>(
      'SELECT token_enc AS token, webhook_secret_enc AS secret FROM integrations',
    )
    assert.equal(decryptSecret(row.token, key), github.token)
    assert.equal(decryptSecret(row.secret, key), res.body.webhookSecret)
    assert.throws(() => decryptSecret(row.token, legacyIntegrationKey))
  } finally {
    await cloud.close()
  }
})

test('the key comes from CLOUD_INTEGRATION_KEY, CLOUD_SIGNING_KEY, then a generated file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mellow-key-'))
  try {
    const file = join(dir, 'nested', 'cloud.integration-key')
    const both = {
      CLOUD_INTEGRATION_KEY: 'integration-key-0123',
      CLOUD_SIGNING_KEY: 'signing-key-0123456',
    }
    assert.equal(resolveIntegrationKey(both, file), 'integration-key-0123')
    assert.equal(
      resolveIntegrationKey({ CLOUD_SIGNING_KEY: 'signing-key-0123456' }, file),
      'signing-key-0123456',
    )
    // Keys configured before are kept, whatever their length.
    assert.equal(resolveIntegrationKey({ CLOUD_INTEGRATION_KEY: 'short' }, file), 'short')
    assert.equal(resolveIntegrationKey({}), undefined)

    const generated = resolveIntegrationKey({}, file)!
    assert.ok(generated.length >= 32)
    assert.equal(readFileSync(file, 'utf8').trim(), generated)
    assert.equal(statSync(file).mode & 0o777, 0o600)
    assert.equal(resolveIntegrationKey({}, file), generated, 'reused on the next start')

    writeFileSync(file, '\n')
    assert.throws(() => resolveIntegrationKey({}, file), /is empty/)

    assert.deepEqual(
      previousIntegrationKeys({
        CLOUD_INTEGRATION_KEY_PREVIOUS: ' old-key-one-0123, ,old-key-two-0123',
        CLOUD_SIGNING_KEY: 'signing-key-0123456',
      }),
      ['old-key-one-0123', 'old-key-two-0123', 'signing-key-0123456'],
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('secrets under an old or the former built-in key are re-encrypted with the current key', async () => {
  const cloud = await bootCloud()
  try {
    const insert = (token: string | null, secret: string) =>
      cloud.db.query(
        `INSERT INTO integrations (project_id, provider, name, enabled, config, token_enc,
           token_hint, webhook_secret_enc, webhook_secret_prefix)
         VALUES ($1, 'github', 'x', true, '{}', $2, NULL, $3, 'mlwh_x')`,
        [cloud.projectId, token, secret],
      )
    const current = 'the-current-key-0123'
    const old = 'the-previous-key-0123'
    await insert(
      encryptSecret('legacy-token', legacyIntegrationKey),
      encryptSecret('legacy-secret', legacyIntegrationKey),
    )
    await insert(null, encryptSecret('old-secret', old))
    await insert(encryptSecret('current-token', current), encryptSecret('current-secret', current))
    await insert(null, encryptSecret('lost-secret', 'a-key-nobody-has-0123'))

    assert.deepEqual(await reencryptIntegrationSecrets(cloud.db, current, [old]), {
      reencrypted: 3,
      unreadable: 1,
    })
    const rows = await cloud.db.query<{ token: string | null; secret: string }>(
      'SELECT token_enc AS token, webhook_secret_enc AS secret FROM integrations ORDER BY created_at, id',
    )
    const plain = rows.map((r) => {
      try {
        return [r.token && decryptSecret(r.token, current), decryptSecret(r.secret, current)]
      } catch {
        return 'unreadable'
      }
    })
    assert.deepEqual(
      new Set(plain.map((p) => JSON.stringify(p))),
      new Set([
        JSON.stringify(['legacy-token', 'legacy-secret']),
        JSON.stringify([null, 'old-secret']),
        JSON.stringify(['current-token', 'current-secret']),
        JSON.stringify('unreadable'),
      ]),
    )

    // Running again changes nothing that is already current.
    assert.deepEqual(await reencryptIntegrationSecrets(cloud.db, current, [old]), {
      reencrypted: 0,
      unreadable: 1,
    })
  } finally {
    await cloud.close()
  }
})
