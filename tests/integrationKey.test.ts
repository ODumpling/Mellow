import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createProject } from '../cloud/auth.ts'
import { openDb, type Db } from '../cloud/db.ts'
import {
  integrationKeyFileFor,
  integrationKeysFromEnv,
  legacyIntegrationKey,
} from '../cloud/integrationkey.ts'
import { decryptWithKey, encryptSecret } from '../cloud/integrations.ts'
import { startCloud, type CloudOptions } from '../cloud/server.ts'
import { bootCloud } from '../cloud/testing.ts'

// The key of stored integration secrets (#51): refused without one outside development, generated
// and kept outside the database for `npm run cloud`, legacy secrets moved to the key, rotation.

const keyA = 'integration-key-a-0123456789'
const keyB = 'integration-key-b-0123456789'

const github = {
  provider: 'github',
  name: 'Web',
  enabled: true,
  config: { owner: 'acme', repo: 'web' },
  token: 'ghp_secret_token_1234',
}

const start = (options: CloudOptions) =>
  startCloud({ reapMs: 0, evidence: { retentionEveryMs: 0 }, ...options })
type Cloud = Awaited<ReturnType<typeof start>>

async function createGitHub(cloud: Cloud, token: string) {
  const res = await fetch(cloud.url + '/v1/integrations', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify(github),
  })
  return { status: res.status, body: (await res.json()) as any }
}

/** A signed GitHub ping: the cloud must decrypt the webhook secret to accept it. */
async function ping(cloud: Cloud, id: string, secret: string) {
  const raw = JSON.stringify({ zen: 'Keep it mellow' })
  const res = await fetch(cloud.url + '/webhooks/github/' + id, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-github-event': 'ping',
      'x-hub-signature-256': 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex'),
    },
    body: raw,
  })
  await res.arrayBuffer()
  return res.status
}

const stored = async (db: Db, id: string) =>
  (
    await db.query<{ token: string; webhook: string }>(
      'SELECT token_enc AS token, webhook_secret_enc AS webhook FROM integrations WHERE id = $1',
      [id],
    )
  )[0]

/** Run `fn` with console.warn captured. */
async function warnings<T>(fn: () => Promise<T>): Promise<[T, string[]]> {
  const seen: string[] = []
  const warn = console.warn
  console.warn = (...args: unknown[]) => void seen.push(args.join(' '))
  try {
    return [await fn(), seen]
  } finally {
    console.warn = warn
  }
}

test('Without an integration key, creating an integration is refused', async () => {
  const [cloud, warned] = await warnings(() => bootCloud({ integrationKey: undefined }))
  try {
    assert.ok(warned.some((w) => /CLOUD_INTEGRATION_KEY/.test(w)))
    const res = await cloud.call('/v1/integrations', { body: github })
    assert.equal(res.status, 503)
    assert.match(res.body.error ?? res.body.message, /set CLOUD_INTEGRATION_KEY/)
    const [{ n }] = await cloud.db.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM integrations',
    )
    assert.equal(n, 0)
  } finally {
    await cloud.close()
  }
  assert.throws(() => encryptSecret('x', undefined), /CLOUD_INTEGRATION_KEY/)
})

test('Integration keys come from CLOUD_INTEGRATION_KEY, then CLOUD_SIGNING_KEY', () => {
  assert.deepEqual(integrationKeysFromEnv({}), { key: undefined, previous: [] })
  assert.deepEqual(
    integrationKeysFromEnv({
      CLOUD_INTEGRATION_KEY: keyB,
      CLOUD_SIGNING_KEY: 'signing-key-0123456789',
      CLOUD_INTEGRATION_KEY_PREVIOUS: ' ' + keyA + ', ,older-key-0123456789',
    }),
    { key: keyB, previous: [keyA, 'older-key-0123456789'] },
  )
  assert.equal(
    integrationKeysFromEnv({ CLOUD_SIGNING_KEY: 'signing-key-0123456789' }).key,
    'signing-key-0123456789',
  )
  assert.throws(() => integrationKeysFromEnv({ CLOUD_INTEGRATION_KEY: 'short' }), /16 characters/)
})

test('npm run cloud generates a development key once and keeps it across restarts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mellow-key-'))
  const dataDir = join(dir, 'data')
  const keyFile = integrationKeyFileFor(dataDir)
  try {
    assert.equal(keyFile, join(dir, 'data.integration-key'))
    const first = await start({ dataDir })
    let created: any
    try {
      assert.ok(existsSync(keyFile))
      const { token } = await createProject(first.db, 'Dev')
      const res = await createGitHub(first, token)
      assert.equal(res.status, 201)
      created = res.body
    } finally {
      await first.close()
    }
    const key = readFileSync(keyFile, 'utf8').trim()
    assert.ok(key.length >= 32)
    assert.ok(!key.includes(legacyIntegrationKey))
    if (process.platform !== 'win32') assert.equal(statSync(keyFile).mode & 0o777, 0o600)

    const second = await start({ dataDir })
    try {
      assert.equal(readFileSync(keyFile, 'utf8').trim(), key)
      const row = await stored(second.db, created.id)
      assert.equal(decryptWithKey(row.webhook, key), created.webhookSecret)
      assert.equal(decryptWithKey(row.token, key), github.token)
      assert.equal(await ping(second, created.id, created.webhookSecret), 200)
    } finally {
      await second.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
  }
})

test('Secrets written with the built-in key of earlier versions stay readable and move to the key', async () => {
  const db = await openDb()
  try {
    const first = await start({ db, integrationKey: keyA })
    const { project } = await createProject(db, 'Legacy')
    const secret = 'mlwh_legacy_webhook_secret'
    const [{ id }] = await db.query<{ id: string }>(
      `INSERT INTO integrations (project_id, provider, name, config, token_enc, token_hint,
         webhook_secret_enc, webhook_secret_prefix)
       VALUES ($1, 'github', 'Old', $2, $3, 'ghp_••••1234', $4, $5) RETURNING id::text`,
      [
        project.id,
        JSON.stringify(github.config),
        encryptSecret(github.token, legacyIntegrationKey),
        encryptSecret(secret, legacyIntegrationKey),
        secret.slice(0, 10),
      ],
    )
    try {
      // Readable straight away, before any restart.
      assert.equal(await ping(first, id, secret), 200)
    } finally {
      await first.close()
    }

    const [second, warned] = await warnings(() => start({ db, integrationKey: keyA }))
    try {
      assert.ok(warned.some((w) => /2 integration secrets were encrypted again/.test(w)))
      const row = await stored(db, id)
      assert.equal(decryptWithKey(row.webhook, keyA), secret)
      assert.equal(decryptWithKey(row.token, keyA), github.token)
      assert.throws(() => decryptWithKey(row.webhook, legacyIntegrationKey))
      assert.equal(await ping(second, id, secret), 200)
    } finally {
      await second.close()
    }
  } finally {
    await db.close()
  }
})

test('Rotating the key re-encrypts secrets that only the previous key opens', async () => {
  const db = await openDb()
  try {
    const first = await start({ db, integrationKey: keyA })
    let created: any
    try {
      const { token } = await createProject(db, 'Rotate')
      created = (await createGitHub(first, token)).body
    } finally {
      await first.close()
    }
    const before = await stored(db, created.id)
    assert.equal(decryptWithKey(before.webhook, keyA), created.webhookSecret)

    // New key, old one listed as previous: everything moves to the new key on start.
    const [second, warned] = await warnings(() =>
      start({ db, integrationKey: keyB, previousIntegrationKeys: [keyA] }),
    )
    try {
      assert.ok(warned.some((w) => /2 integration secrets were encrypted again/.test(w)))
      const after = await stored(db, created.id)
      assert.equal(decryptWithKey(after.webhook, keyB), created.webhookSecret)
      assert.equal(decryptWithKey(after.token, keyB), github.token)
      assert.throws(() => decryptWithKey(after.webhook, keyA))
      assert.equal(await ping(second, created.id, created.webhookSecret), 200)
    } finally {
      await second.close()
    }

    // The previous key can be dropped once rotated.
    const third = await start({ db, integrationKey: keyB })
    try {
      assert.equal(await ping(third, created.id, created.webhookSecret), 200)
    } finally {
      await third.close()
    }

    // A key that opens nothing: secrets are reported unreadable and left as they are.
    const unrelated = 'unrelated-key-0123456789'
    const [fourth, unreadable] = await warnings(() => start({ db, integrationKey: unrelated }))
    try {
      assert.ok(unreadable.some((w) => /2 integration secrets cannot be decrypted/.test(w)))
      assert.notEqual(await ping(fourth, created.id, created.webhookSecret), 200)
      const kept = await stored(db, created.id)
      assert.equal(decryptWithKey(kept.webhook, keyB), created.webhookSecret)
    } finally {
      await fourth.close()
    }
  } finally {
    await db.close()
  }
})
