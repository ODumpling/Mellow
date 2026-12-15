import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createProject } from '../cloud/auth.ts'
import { openDb } from '../cloud/db.ts'
import { HttpError } from '../cloud/errors.ts'
import {
  createIntegration,
  decryptSecret,
  encryptSecret,
  reencryptIntegrationSecrets,
  resolveIntegrationKey,
} from '../cloud/integrations.ts'
import { migrate } from '../cloud/migrate.ts'
import { bootCloud } from '../cloud/testing.ts'
import { integrationInputSchema } from '../src/integrations.ts'

// Issue #51: integration secrets must never be encrypted with a key that is in the source.

const legacyKey = 'mellow-cloud-local-dev-key-change-in-production'
const keyA = 'integration-key-A-0123456789'
const keyB = 'integration-key-B-0123456789'
const github = integrationInputSchema.parse({
  provider: 'github',
  name: 'GitHub',
  enabled: true,
  token: 'ghp_exampletoken1234567890',
  config: { owner: 'acme', repo: 'web' },
})

test('encrypting without a key is refused instead of using a built-in key', () => {
  assert.throws(
    () => encryptSecret('secret'),
    (e) => e instanceof HttpError && e.status === 503 && /CLOUD_INTEGRATION_KEY/.test(e.message),
  )
  assert.throws(() => encryptSecret('secret', ''), HttpError)
  const enc = encryptSecret('secret', keyA)
  assert.equal(decryptSecret(enc, keyA), 'secret')
  assert.throws(() => decryptSecret(enc, legacyKey))
})

test('a cloud without an integration key refuses to create integrations', async (t) => {
  const cloud = await bootCloud({ integrationKey: undefined })
  t.after(() => cloud.close())
  const res = await cloud.call('/v1/integrations', {
    body: { provider: 'github', name: 'GitHub', enabled: true, config: { owner: 'a', repo: 'b' } },
  })
  assert.equal(res.status, 503)
  assert.match(res.body.error ?? JSON.stringify(res.body), /CLOUD_INTEGRATION_KEY/)
  const [{ n }] = await cloud.db.query<{ n: number }>('SELECT count(*)::int AS n FROM integrations')
  assert.equal(n, 0)
})

test('resolveIntegrationKey: env first, then a generated key file outside the database', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mellow-integration-key-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'nested', 'cloud.integration-key')

  assert.deepEqual(resolveIntegrationKey({}), { source: 'none', previous: [] })
  assert.equal(resolveIntegrationKey({ CLOUD_INTEGRATION_KEY: keyA }, file).key, keyA)
  assert.equal(
    resolveIntegrationKey({ CLOUD_INTEGRATION_KEY: keyA, CLOUD_SIGNING_KEY: keyB }, file).key,
    keyA,
  )
  const signing = resolveIntegrationKey({ CLOUD_SIGNING_KEY: keyB }, file)
  assert.equal(signing.key, keyB)
  assert.equal(signing.source, 'signing-key')
  assert.throws(() => resolveIntegrationKey({ CLOUD_INTEGRATION_KEY: 'short' }), /16 characters/)
  assert.deepEqual(
    resolveIntegrationKey({
      CLOUD_INTEGRATION_KEY: keyB,
      CLOUD_INTEGRATION_KEY_PREVIOUS: ` ${keyA}, ,x-key-0123456789abcdef`,
    }).previous,
    [keyA, 'x-key-0123456789abcdef'],
  )

  const generated = resolveIntegrationKey({}, file)
  assert.equal(generated.source, 'generated')
  assert.ok(generated.key && generated.key.length >= 32)
  assert.notEqual(generated.key, legacyKey)
  assert.equal(readFileSync(file, 'utf8').trim(), generated.key)
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)
  const again = resolveIntegrationKey({}, file)
  assert.equal(again.source, 'file')
  assert.equal(again.key, generated.key)

  writeFileSync(file, 'tooshort\n')
  assert.throws(() => resolveIntegrationKey({}, file), /16 characters/)
})

test('rotation and legacy secrets are re-encrypted with the current key on start', async (t) => {
  const db = await openDb()
  t.after(() => db.close())
  await migrate(db)
  const { project } = await createProject(db, 'Keys')
  const created = await createIntegration(db, project.id, github, 'http://localhost', keyA)
  const legacy = await createIntegration(db, project.id, github, 'http://localhost', keyA)
  const lost = await createIntegration(db, project.id, github, 'http://localhost', keyA)
  // A row written by an earlier version with the built-in key, and one with a key nobody has.
  await db.query('UPDATE integrations SET token_enc = $2, webhook_secret_enc = $3 WHERE id = $1', [
    legacy.id,
    encryptSecret(github.token!, legacyKey),
    encryptSecret(legacy.webhookSecret, legacyKey),
  ])
  await db.query('UPDATE integrations SET token_enc = $2 WHERE id = $1', [
    lost.id,
    encryptSecret(github.token!, 'some-key-nobody-has-anymore'),
  ])

  const result = await reencryptIntegrationSecrets(db, keyB, [keyA])
  // created: 2 (from A), legacy: 2 (from the built-in key), lost: webhook from A; token unreadable.
  assert.deepEqual(result, { reencrypted: 5, unreadable: 1 })

  const rows = await db.query<{ id: string; tokenEnc: string; webhookSecretEnc: string }>(
    'SELECT id::text AS id, token_enc AS "tokenEnc", webhook_secret_enc AS "webhookSecretEnc" FROM integrations',
  )
  const byId = new Map(rows.map((r) => [r.id, r]))
  for (const [id, secret] of [
    [created.id, created.webhookSecret],
    [legacy.id, legacy.webhookSecret],
    [lost.id, lost.webhookSecret],
  ]) {
    const row = byId.get(id)!
    assert.equal(decryptSecret(row.webhookSecretEnc, keyB), secret)
    assert.throws(() => decryptSecret(row.webhookSecretEnc, legacyKey))
  }
  assert.equal(decryptSecret(byId.get(created.id)!.tokenEnc, keyB), github.token)
  assert.equal(decryptSecret(byId.get(legacy.id)!.tokenEnc, keyB), github.token)
  assert.throws(() => decryptSecret(byId.get(lost.id)!.tokenEnc, keyB))

  // Idempotent: a second start changes nothing.
  assert.deepEqual(await reencryptIntegrationSecrets(db, keyB, [keyA]), {
    reencrypted: 0,
    unreadable: 1,
  })
})
