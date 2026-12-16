import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createProject } from './auth.ts'
import { previousIntegrationKeys, resolveIntegrationKey } from './integrationKey.ts'
import { openDb } from './db.ts'
import { migrate } from './migrate.ts'
import { startCloud } from './server.ts'
import { queueOptions } from './worker.ts'
import { evidenceOptions } from './evidence.ts'
import { localFingerprintKey } from './secrets.ts'
import { storageDir } from './storage.ts'

// `npm run cloud`                                  serve the API (CLOUD_PORT, default 4180)
// `npm run cloud -- token "Name" [admin email]`    create a project and print its admin's API
//                                                  token, and with an email a sign-in password
//
// DATABASE_URL selects PostgreSQL. Without it, PGlite stores data in MELLOW_CLOUD_DATA
// (default .mellow-cloud/). CLOUD_WORKERS in-process browser workers (default 2, 0 disables) run
// queued tests; `npm run cloud:worker` runs workers as a separate process. Evidence goes to S3 when
// CLOUD_S3_BUCKET is set, otherwise to the private directory CLOUD_STORAGE_DIR (.mellow-evidence/).
// Without MELLOW_FINGERPRINT_KEY, in-process workers use a key generated once and kept in
// <MELLOW_CLOUD_DATA>.fingerprint-key, so secret references resolve on a first local start.
// Integration secrets are encrypted with CLOUD_INTEGRATION_KEY, else CLOUD_SIGNING_KEY, else a key
// generated once into CLOUD_INTEGRATION_KEY_FILE (default <MELLOW_CLOUD_DATA>.integration-key with
// PGlite; with DATABASE_URL only when the variable is set).

const databaseUrl = process.env.DATABASE_URL || undefined
const dataDir = databaseUrl ? undefined : resolve(process.env.MELLOW_CLOUD_DATA || '.mellow-cloud')
const integrationKeyFile =
  process.env.CLOUD_INTEGRATION_KEY_FILE || (dataDir ? dataDir + '.integration-key' : undefined)
const where = databaseUrl ? 'PostgreSQL' : 'PGlite at ' + dataDir

async function main() {
  const [command, name, email] = process.argv.slice(2)
  if (command === 'token') {
    const db = await openDb({ url: databaseUrl, dataDir })
    await migrate(db)
    const { project, user, password, token } = await createProject(db, name || 'Mellow project', {
      email,
    })
    await db.close()
    console.log('Project ' + project.name + ' (' + project.id + ')\nAPI token: ' + token)
    if (email)
      console.log(
        'Admin ' +
          user.email +
          (password ? ', password (shown once): ' + password : ' (existing user)'),
      )
    return
  }
  if (command) throw Error('Unknown command ' + command)
  const workers = Number(process.env.CLOUD_WORKERS ?? 2)
  if (workers > 0) {
    const file = resolve(process.env.MELLOW_CLOUD_DATA || '.mellow-cloud') + '.fingerprint-key'
    const { key, source } = localFingerprintKey(file)
    if (source !== 'env') {
      process.env.MELLOW_FINGERPRINT_KEY = key
      console.log(
        (source === 'generated' ? 'Generated' : 'Using') +
          ' the fingerprint key of in-process workers in ' +
          file +
          '. Set MELLOW_FINGERPRINT_KEY to share one with other workers.',
      )
    }
  }
  const webDir = resolve('dist')
  const hasWebUi = existsSync(join(webDir, 'cloud.html'))
  const integrationKey = resolveIntegrationKey(process.env, integrationKeyFile)
  if (!integrationKey)
    console.warn(
      'No integration key: set CLOUD_INTEGRATION_KEY (16+ characters, the same on every API process) to use GitHub and Azure DevOps integrations',
    )
  const cloud = await startCloud({
    databaseUrl,
    dataDir,
    port: Number(process.env.CLOUD_PORT || 4180),
    host: process.env.CLOUD_HOST || '127.0.0.1',
    queue: queueOptions(),
    workers,
    storageDir: storageDir(),
    publicUrl: process.env.CLOUD_PUBLIC_URL || undefined,
    integrationKey,
    previousIntegrationKeys: previousIntegrationKeys(process.env),
    webDir: hasWebUi ? webDir : undefined,
    evidence: evidenceOptions(),
  })
  // First start: create a project so a token is available straight away. Shown only once.
  const [{ n }] = await cloud.db.query<{ n: number }>('SELECT count(*)::int AS n FROM projects')
  if (!n) {
    const { project, token } = await createProject(cloud.db, 'Default project')
    console.log('Created project ' + project.name + '. API token (shown once): ' + token)
  }
  console.log(
    'Mellow cloud ready at ' +
      cloud.url +
      (hasWebUi ? ' (Web UI + API, ' : ' (API only — run `npm run build` for Web UI, ') +
      where +
      ', ' +
      cloud.workers.length +
      ' workers)',
  )
  for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.once(signal, () => cloud.close().then(() => process.exit(0)))
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
