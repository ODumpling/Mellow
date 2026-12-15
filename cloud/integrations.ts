import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type {
  AzureDevOpsConfig,
  ConnectionTestResult,
  GitHubConfig,
  Integration,
  IntegrationCreated,
  IntegrationDelivery,
  IntegrationInput,
  IntegrationProvider,
  IntegrationTriggerInput,
  PipelineSnippet,
  RunSource,
} from '../src/integrations.ts'
import type { Db, Queryable } from './db.ts'
import { HttpError, notFound } from './errors.ts'
import type { Queue } from './queue.ts'
import { loadRun, resolveScope } from './runs.ts'

export type FetchLike = typeof fetch

export type IntegrationEnv = {
  db: Db
  queue: Queue
  publicUrl?: string
  integrationKey?: string
  fetcher?: FetchLike
}

// --- Encryption helpers (AES-256-GCM) ------------------------------------------------------------

// Secrets are only ever encrypted with a key the deployment supplies (CLOUD_INTEGRATION_KEY) or one
// generated at random and kept in a file outside the database (CLOUD_INTEGRATION_KEY_FILE). Without
// a key, integrations cannot be created or changed.

/** Minimum length of a configured integration key. */
export const minIntegrationKeyLength = 16

/**
 * The key earlier versions fell back to when none was configured. It is public, so it is only
 * tried to decrypt secrets stored by those versions, which are then re-encrypted with the
 * configured key on start (see reencryptIntegrationSecrets). Never used to encrypt.
 */
const legacyDevKey = 'mellow-cloud-local-dev-key-change-in-production'

export const missingIntegrationKey = () =>
  new HttpError(
    503,
    'Integrations need an encryption key: set CLOUD_INTEGRATION_KEY on the cloud server',
  )

function deriveKey(secret?: string): Buffer {
  if (!secret) throw missingIntegrationKey()
  return createHash('sha256').update(secret).digest()
}

export type IntegrationKeyResolution = {
  key?: string
  /** Where the key came from. */
  source: 'env' | 'signing-key' | 'file' | 'generated' | 'none'
  file?: string
  /** Earlier keys from CLOUD_INTEGRATION_KEY_PREVIOUS, tried when re-encrypting on start. */
  previous: string[]
}

/**
 * The integration key of the deployment: CLOUD_INTEGRATION_KEY, else CLOUD_SIGNING_KEY (which
 * earlier versions also used), else the key in `keyFile`, generated at random (mode 0600) on first
 * use. Without `keyFile` and without either variable there is no key.
 */
export function resolveIntegrationKey(
  env: NodeJS.ProcessEnv = process.env,
  keyFile?: string,
): IntegrationKeyResolution {
  const previous = (env.CLOUD_INTEGRATION_KEY_PREVIOUS ?? '')
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean)
  const check = (name: string, key: string) => {
    if (key.length < minIntegrationKeyLength)
      throw Error(`${name} must be at least ${minIntegrationKeyLength} characters`)
    return key
  }
  if (env.CLOUD_INTEGRATION_KEY)
    return {
      key: check('CLOUD_INTEGRATION_KEY', env.CLOUD_INTEGRATION_KEY),
      source: 'env',
      previous,
    }
  if (env.CLOUD_SIGNING_KEY)
    return {
      key: check('CLOUD_SIGNING_KEY', env.CLOUD_SIGNING_KEY),
      source: 'signing-key',
      previous,
    }
  if (!keyFile) return { source: 'none', previous }
  if (existsSync(keyFile)) {
    const key = check(keyFile, readFileSync(keyFile, 'utf8').trim())
    return { key, source: 'file', file: keyFile, previous }
  }
  const key = randomBytes(32).toString('base64url')
  mkdirSync(dirname(keyFile), { recursive: true })
  // `wx`: never overwrite a key another process wrote in the meantime.
  try {
    writeFileSync(keyFile, key + '\n', { mode: 0o600, flag: 'wx' })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    return resolveIntegrationKey(env, keyFile)
  }
  return { key, source: 'generated', file: keyFile, previous }
}

/**
 * Re-encrypt stored integration tokens and webhook secrets that do not decrypt with `key` but do
 * with one of `previous` (CLOUD_INTEGRATION_KEY_PREVIOUS) or the legacy built-in key. Run on start,
 * this is how a key is rotated. Secrets that decrypt with none of them are counted as unreadable:
 * their integration needs its token entered again and its webhook secret rotated.
 */
export async function reencryptIntegrationSecrets(
  db: Queryable,
  key: string,
  previous: string[] = [],
): Promise<{ reencrypted: number; unreadable: number }> {
  const candidates = [...previous, legacyDevKey].filter((k) => k !== key)
  const rows = await db.query<{ id: string; tokenEnc: string | null; webhookSecretEnc: string }>(
    'SELECT id::text AS id, token_enc AS "tokenEnc", webhook_secret_enc AS "webhookSecretEnc" FROM integrations',
  )
  let reencrypted = 0
  let unreadable = 0
  const recover = (enc: string | null): string | null | undefined => {
    if (!enc) return undefined
    try {
      decryptSecret(enc, key)
      return undefined
    } catch {}
    for (const old of candidates) {
      try {
        return encryptSecret(decryptSecret(enc, old), key)
      } catch {}
    }
    unreadable++
    return undefined
  }
  for (const row of rows) {
    const tokenEnc = recover(row.tokenEnc)
    const webhookSecretEnc = recover(row.webhookSecretEnc)
    if (tokenEnc === undefined && webhookSecretEnc === undefined) continue
    await db.query(
      `UPDATE integrations SET token_enc = COALESCE($2, token_enc),
         webhook_secret_enc = COALESCE($3, webhook_secret_enc) WHERE id = $1`,
      [row.id, tokenEnc ?? null, webhookSecretEnc ?? null],
    )
    reencrypted += (tokenEnc ? 1 : 0) + (webhookSecretEnc ? 1 : 0)
  }
  return { reencrypted, unreadable }
}

export function encryptSecret(plaintext: string, secret?: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', deriveKey(secret), iv)
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `v1$${iv.toString('base64url')}$${tag.toString('base64url')}$${ct.toString('base64url')}`
}

export function decryptSecret(encoded: string, secret?: string): string {
  const [ver, ivB64, tagB64, ctB64] = encoded.split('$')
  if (ver !== 'v1' || !ivB64 || !tagB64 || !ctB64) throw Error('Malformed encrypted secret')
  const decipher = createDecipheriv(
    'aes-256-gcm',
    deriveKey(secret),
    Buffer.from(ivB64, 'base64url'),
  )
  decipher.setAuthTag(Buffer.from(tagB64, 'base64url'))
  return Buffer.concat([
    decipher.update(Buffer.from(ctB64, 'base64url')),
    decipher.final(),
  ]).toString('utf8')
}

export function makeTokenHint(token: string): string {
  const trimmed = token.trim()
  if (trimmed.length <= 6) return '••••'
  const prefixMatch = /^([a-zA-Z]{2,6}_)/.exec(trimmed)
  const prefix = prefixMatch ? prefixMatch[1] : ''
  return `${prefix}••••${trimmed.slice(-4)}`
}

const newWebhookSecret = () => 'mlwh_' + randomBytes(24).toString('base64url')

// --- Branch pattern matching ---------------------------------------------------------------------

export function matchesBranch(branch: string | null | undefined, patterns: string[]): boolean {
  if (!patterns.length) return true
  if (!branch) return false
  const clean = branch.replace(/^refs\/heads\//, '')
  return patterns.some((p) => {
    const escaped = p
      .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*/g, '___GLOBSTAR___')
      .replace(/\*/g, '[^/]*')
      .replace(/___GLOBSTAR___/g, '.*')
    return new RegExp(`^${escaped}$`).test(clean)
  })
}

// --- Database rows & mapping ---------------------------------------------------------------------

type IntegrationRow = {
  id: string
  projectId: string
  provider: IntegrationProvider
  name: string
  enabled: boolean
  config: GitHubConfig | AzureDevOpsConfig
  tokenEnc: string | null
  tokenHint: string | null
  webhookSecretEnc: string
  webhookSecretPrefix: string
  lastEventAt: number | null
  lastStatus: 'ok' | 'ignored' | 'failed' | null
  lastError: string | null
  created: number
  updated: number
}

const integrationColumns = `id::text, project_id::text AS "projectId", provider, name, enabled, config,
  token_enc AS "tokenEnc", token_hint AS "tokenHint",
  webhook_secret_enc AS "webhookSecretEnc", webhook_secret_prefix AS "webhookSecretPrefix",
  round(extract(epoch FROM last_event_at) * 1000)::float8 AS "lastEventAt",
  last_status AS "lastStatus", last_error AS "lastError",
  round(extract(epoch FROM created_at) * 1000)::float8 AS created,
  round(extract(epoch FROM updated_at) * 1000)::float8 AS updated`

function webhookUrlFor(origin: string, provider: IntegrationProvider, id: string): string {
  const base = origin.replace(/\/$/, '')
  const slug = provider === 'github' ? 'github' : 'azure-devops'
  return `${base}/webhooks/${slug}/${id}`
}

function toPublicIntegration(row: IntegrationRow, origin: string): Integration {
  return {
    id: row.id,
    provider: row.provider,
    name: row.name,
    enabled: row.enabled,
    config: row.config,
    hasToken: Boolean(row.tokenEnc),
    tokenHint: row.tokenHint,
    webhookSecretPrefix: row.webhookSecretPrefix,
    webhookUrl: webhookUrlFor(origin, row.provider, row.id),
    lastEventAt: row.lastEventAt,
    lastStatus: row.lastStatus,
    lastError: row.lastError,
    created: row.created,
    updated: row.updated,
  }
}

async function loadIntegrationRow(
  db: Queryable,
  projectId: string,
  id: string,
): Promise<IntegrationRow | undefined> {
  const [row] = await db.query<IntegrationRow>(
    `SELECT ${integrationColumns} FROM integrations WHERE project_id = $1 AND id = $2`,
    [projectId, id],
  )
  return row
}

async function loadIntegrationById(db: Queryable, id: string): Promise<IntegrationRow | undefined> {
  const [row] = await db.query<IntegrationRow>(
    `SELECT ${integrationColumns} FROM integrations WHERE id = $1`,
    [id],
  )
  return row
}

async function validateTargets(
  db: Queryable,
  projectId: string,
  config: GitHubConfig | AzureDevOpsConfig,
) {
  if (config.suiteId) {
    const rows = await db.query('SELECT 1 FROM suites WHERE project_id = $1 AND id = $2', [
      projectId,
      config.suiteId,
    ])
    if (!rows.length) throw notFound('Suite')
  }
  if (config.testId) {
    const rows = await db.query(
      'SELECT 1 FROM tests WHERE project_id = $1 AND id = $2 AND deleted_at IS NULL',
      [projectId, config.testId],
    )
    if (!rows.length) throw notFound('Test')
  }
  if (config.environmentId) {
    const rows = await db.query(
      'SELECT 1 FROM environments WHERE project_id = $1 AND id = $2 AND deleted_at IS NULL',
      [projectId, config.environmentId],
    )
    if (!rows.length) throw notFound('Environment')
  }
}

// --- CRUD ----------------------------------------------------------------------------------------

export async function listIntegrations(
  db: Queryable,
  projectId: string,
  origin: string,
): Promise<Integration[]> {
  const rows = await db.query<IntegrationRow>(
    `SELECT ${integrationColumns} FROM integrations WHERE project_id = $1 ORDER BY created_at DESC, id`,
    [projectId],
  )
  return rows.map((r) => toPublicIntegration(r, origin))
}

export async function getIntegration(
  db: Queryable,
  projectId: string,
  id: string,
  origin: string,
): Promise<Integration> {
  const row = await loadIntegrationRow(db, projectId, id)
  if (!row) throw notFound('Integration')
  return toPublicIntegration(row, origin)
}

export async function createIntegration(
  db: Db,
  projectId: string,
  input: IntegrationInput,
  origin: string,
  integrationKey?: string,
): Promise<IntegrationCreated> {
  await validateTargets(db, projectId, input.config)
  const webhookSecret = newWebhookSecret()
  const token = input.token?.trim() || undefined
  const [row] = await db.query<IntegrationRow>(
    `INSERT INTO integrations (
      project_id, provider, name, enabled, config,
      token_enc, token_hint, webhook_secret_enc, webhook_secret_prefix
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
    RETURNING ${integrationColumns}`,
    [
      projectId,
      input.provider,
      input.name,
      input.enabled,
      JSON.stringify(input.config),
      token ? encryptSecret(token, integrationKey) : null,
      token ? makeTokenHint(token) : null,
      encryptSecret(webhookSecret, integrationKey),
      webhookSecret.slice(0, 10),
    ],
  )
  return { ...toPublicIntegration(row, origin), webhookSecret }
}

export async function updateIntegration(
  db: Db,
  projectId: string,
  id: string,
  input: IntegrationInput,
  origin: string,
  integrationKey?: string,
): Promise<Integration> {
  const existing = await loadIntegrationRow(db, projectId, id)
  if (!existing) throw notFound('Integration')
  if (existing.provider !== input.provider)
    throw new HttpError(400, 'Integration provider cannot be changed')
  await validateTargets(db, projectId, input.config)
  const tokenProvided = input.token !== undefined
  const token = input.token?.trim() || ''
  const tokenEnc = tokenProvided
    ? token
      ? encryptSecret(token, integrationKey)
      : null
    : existing.tokenEnc
  const tokenHint = tokenProvided ? (token ? makeTokenHint(token) : null) : existing.tokenHint
  const [row] = await db.query<IntegrationRow>(
    `UPDATE integrations
     SET name = $3, enabled = $4, config = $5, token_enc = $6, token_hint = $7, updated_at = now()
     WHERE project_id = $1 AND id = $2
     RETURNING ${integrationColumns}`,
    [projectId, id, input.name, input.enabled, JSON.stringify(input.config), tokenEnc, tokenHint],
  )
  return toPublicIntegration(row, origin)
}

export async function deleteIntegration(db: Db, projectId: string, id: string): Promise<boolean> {
  const rows = await db.query(
    'DELETE FROM integrations WHERE project_id = $1 AND id = $2 RETURNING id',
    [projectId, id],
  )
  return rows.length > 0
}

export async function rotateWebhookSecret(
  db: Db,
  projectId: string,
  id: string,
  origin: string,
  integrationKey?: string,
): Promise<IntegrationCreated> {
  const webhookSecret = newWebhookSecret()
  const [row] = await db.query<IntegrationRow>(
    `UPDATE integrations
     SET webhook_secret_enc = $3, webhook_secret_prefix = $4, updated_at = now()
     WHERE project_id = $1 AND id = $2
     RETURNING ${integrationColumns}`,
    [projectId, id, encryptSecret(webhookSecret, integrationKey), webhookSecret.slice(0, 10)],
  )
  if (!row) throw notFound('Integration')
  return { ...toPublicIntegration(row, origin), webhookSecret }
}

// --- Deliveries ----------------------------------------------------------------------------------

export async function listDeliveries(
  db: Queryable,
  projectId: string,
  integrationId: string,
  limit = 50,
): Promise<IntegrationDelivery[]> {
  const exists = await loadIntegrationRow(db, projectId, integrationId)
  if (!exists) throw notFound('Integration')
  return db.query<IntegrationDelivery>(
    `SELECT id::text, integration_id::text AS "integrationId", direction,
      event_type AS "eventType", delivery_id AS "deliveryId", status,
      run_id::text AS "runId", summary, payload,
      round(extract(epoch FROM created_at) * 1000)::float8 AS created
     FROM integration_deliveries
     WHERE project_id = $1 AND integration_id = $2
     ORDER BY created_at DESC, id
     LIMIT $3`,
    [projectId, integrationId, Math.min(Math.max(1, limit), 200)],
  )
}

export async function recordDelivery(
  db: Queryable,
  entry: {
    projectId: string
    integrationId: string
    direction: 'inbound' | 'outbound'
    eventType: string
    deliveryId?: string | null
    status: 'ok' | 'ignored' | 'failed'
    runId?: string | null
    summary: string
    payload?: Record<string, unknown>
  },
): Promise<void> {
  await db.query(
    `INSERT INTO integration_deliveries (
      project_id, integration_id, direction, event_type, delivery_id, status, run_id, summary, payload
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      entry.projectId,
      entry.integrationId,
      entry.direction,
      entry.eventType,
      entry.deliveryId ?? null,
      entry.status,
      entry.runId ?? null,
      entry.summary,
      JSON.stringify(entry.payload ?? {}),
    ],
  )
  await db.query(
    `UPDATE integrations
     SET last_event_at = now(), last_status = $3, last_error = $4, updated_at = now()
     WHERE project_id = $1 AND id = $2`,
    [
      entry.projectId,
      entry.integrationId,
      entry.status,
      entry.status === 'failed' ? entry.summary : null,
    ],
  )
}

export async function getRunSource(
  db: Queryable,
  projectId: string,
  runId: string,
): Promise<RunSource | null> {
  const [row] = await db.query<RunSource>(
    `SELECT run_id::text AS "runId", integration_id::text AS "integrationId", provider, repo,
      branch, commit_sha AS "commitSha", pr_number AS "prNumber", actor,
      commit_message AS "commitMessage", commit_url AS "commitUrl",
      round(extract(epoch FROM notified_at) * 1000)::float8 AS "notifiedAt"
     FROM run_sources WHERE project_id = $1 AND run_id = $2`,
    [projectId, runId],
  )
  return row ?? null
}

// --- Connection testing --------------------------------------------------------------------------

function githubHeaders(token: string) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'Mellow-Cloud/1.0',
    'Content-Type': 'application/json',
  }
}

function adoHeaders(token: string) {
  return {
    Authorization: `Basic ${Buffer.from(':' + token).toString('base64')}`,
    Accept: 'application/json',
    'User-Agent': 'Mellow-Cloud/1.0',
    'Content-Type': 'application/json',
  }
}

export async function testIntegrationConnection(
  env: IntegrationEnv,
  projectId: string,
  id: string,
): Promise<ConnectionTestResult> {
  const row = await loadIntegrationRow(env.db, projectId, id)
  if (!row) throw notFound('Integration')
  if (!row.tokenEnc) {
    const res: ConnectionTestResult = {
      ok: false,
      message: 'No access token configured. Add a personal access token to test the connection.',
    }
    await recordDelivery(env.db, {
      projectId,
      integrationId: id,
      direction: 'outbound',
      eventType: 'connection_test',
      status: 'failed',
      summary: res.message,
    })
    return res
  }

  const token = decryptSecret(row.tokenEnc, env.integrationKey)
  const doFetch = env.fetcher ?? fetch

  try {
    if (row.provider === 'github') {
      const cfg = row.config as GitHubConfig
      const base = cfg.apiBaseUrl.replace(/\/$/, '')
      const url = `${base}/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}`
      const resp = await doFetch(url, { headers: githubHeaders(token) })
      const data = (await resp.json().catch(() => ({}))) as Record<string, any>
      if (!resp.ok) {
        const msg = `GitHub API responded ${resp.status}: ${data.message || resp.statusText}`
        await recordDelivery(env.db, {
          projectId,
          integrationId: id,
          direction: 'outbound',
          eventType: 'connection_test',
          status: 'failed',
          summary: msg,
          payload: { status: resp.status },
        })
        return { ok: false, message: msg }
      }
      const result: ConnectionTestResult = {
        ok: true,
        message: `Connected to ${data.full_name || `${cfg.owner}/${cfg.repo}`}`,
        repository: {
          name: data.name || cfg.repo,
          fullName: data.full_name || `${cfg.owner}/${cfg.repo}`,
          defaultBranch: data.default_branch,
          url: data.html_url,
          private: Boolean(data.private),
        },
      }
      await recordDelivery(env.db, {
        projectId,
        integrationId: id,
        direction: 'outbound',
        eventType: 'connection_test',
        status: 'ok',
        summary: result.message,
        payload: { status: resp.status, repo: result.repository?.fullName },
      })
      return result
    } else {
      const cfg = row.config as AzureDevOpsConfig
      const base = cfg.apiBaseUrl.replace(/\/$/, '')
      const url = `${base}/${encodeURIComponent(cfg.organization)}/${encodeURIComponent(cfg.project)}/_apis/git/repositories/${encodeURIComponent(cfg.repository)}?api-version=7.1`
      const resp = await doFetch(url, { headers: adoHeaders(token) })
      const data = (await resp.json().catch(() => ({}))) as Record<string, any>
      if (!resp.ok) {
        const msg = `Azure DevOps API responded ${resp.status}: ${data.message || resp.statusText}`
        await recordDelivery(env.db, {
          projectId,
          integrationId: id,
          direction: 'outbound',
          eventType: 'connection_test',
          status: 'failed',
          summary: msg,
          payload: { status: resp.status },
        })
        return { ok: false, message: msg }
      }
      const result: ConnectionTestResult = {
        ok: true,
        message: `Connected to ${cfg.organization}/${cfg.project}/${data.name || cfg.repository}`,
        repository: {
          name: data.name || cfg.repository,
          fullName: `${cfg.organization}/${cfg.project}/${data.name || cfg.repository}`,
          defaultBranch:
            typeof data.defaultBranch === 'string'
              ? data.defaultBranch.replace(/^refs\/heads\//, '')
              : undefined,
          url: data.webUrl || data.remoteUrl,
        },
      }
      await recordDelivery(env.db, {
        projectId,
        integrationId: id,
        direction: 'outbound',
        eventType: 'connection_test',
        status: 'ok',
        summary: result.message,
        payload: { status: resp.status, repo: result.repository?.fullName },
      })
      return result
    }
  } catch (err) {
    const msg = `Connection failed: ${(err as Error).message}`
    await recordDelivery(env.db, {
      projectId,
      integrationId: id,
      direction: 'outbound',
      eventType: 'connection_test',
      status: 'failed',
      summary: msg,
    })
    return { ok: false, message: msg }
  }
}

// --- Enqueue run for integration -----------------------------------------------------------------

type ScmContext = {
  repo: string
  branch?: string | null
  commitSha?: string | null
  prNumber?: number | null
  actor?: string | null
  commitMessage?: string | null
  commitUrl?: string | null
}

async function enqueueForIntegration(
  env: IntegrationEnv,
  row: IntegrationRow,
  scm: ScmContext,
  origin: string,
) {
  const cfg = row.config
  if (!cfg.environmentId)
    throw new HttpError(400, 'Configure a target environment on this integration first')
  if (!cfg.suiteId && !cfg.testId)
    throw new HttpError(400, 'Configure a target suite or test on this integration first')

  const scope = await resolveScope(env.db, row.projectId, {
    ...(cfg.suiteId ? { suiteId: cfg.suiteId } : { testId: cfg.testId! }),
    environment: { id: cfg.environmentId },
  })
  const runId = await env.queue.enqueue({
    project: row.projectId,
    items: scope.items,
    scope: scope.scope,
    sourceRun: scope.sourceRun,
    target: scope.target,
    environmentId: scope.environmentId,
    environmentRevision: scope.environmentRevision,
    workerPool: scope.workerPool,
  })
  await env.db.query(
    `INSERT INTO run_sources (
      run_id, project_id, integration_id, provider, repo, branch, commit_sha, pr_number, actor, commit_message, commit_url
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      runId,
      row.projectId,
      row.id,
      row.provider,
      scm.repo,
      scm.branch ?? null,
      scm.commitSha ?? null,
      scm.prNumber ?? null,
      scm.actor ?? null,
      scm.commitMessage?.slice(0, 300) ?? null,
      scm.commitUrl ?? null,
    ],
  )

  // Post initial pending commit status (best-effort)
  if (row.tokenEnc && cfg.postCommitStatus && scm.commitSha) {
    postPendingStatus(env, row, runId, scm, origin).catch(() => {})
  }

  const loaded = await loadRun(env.db, row.projectId, runId)
  if (!loaded) throw notFound('Run')
  return loaded
}

async function postPendingStatus(
  env: IntegrationEnv,
  row: IntegrationRow,
  runId: string,
  scm: ScmContext,
  origin: string,
) {
  if (!row.tokenEnc || !scm.commitSha) return
  const token = decryptSecret(row.tokenEnc, env.integrationKey)
  const doFetch = env.fetcher ?? fetch
  const targetUrl = `${origin.replace(/\/$/, '')}/runs/${runId}`

  if (row.provider === 'github') {
    const cfg = row.config as GitHubConfig
    const url = `${cfg.apiBaseUrl.replace(/\/$/, '')}/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/statuses/${encodeURIComponent(scm.commitSha)}`
    const resp = await doFetch(url, {
      method: 'POST',
      headers: githubHeaders(token),
      body: JSON.stringify({
        state: 'pending',
        target_url: targetUrl,
        description: `Mellow run queued (${row.name})`,
        context: `mellow/${row.name.toLowerCase().replace(/[^a-z0-9-]+/g, '-')}`,
      }),
    })
    await recordDelivery(env.db, {
      projectId: row.projectId,
      integrationId: row.id,
      direction: 'outbound',
      eventType: 'commit_status',
      status: resp.ok ? 'ok' : 'failed',
      runId,
      summary: resp.ok
        ? `Posted pending commit status on ${scm.commitSha.slice(0, 7)}`
        : `Failed to post pending status (${resp.status})`,
      payload: { state: 'pending', commitSha: scm.commitSha, httpStatus: resp.status },
    })
  } else {
    const cfg = row.config as AzureDevOpsConfig
    const url = `${cfg.apiBaseUrl.replace(/\/$/, '')}/${encodeURIComponent(cfg.organization)}/${encodeURIComponent(cfg.project)}/_apis/git/repositories/${encodeURIComponent(cfg.repository)}/commits/${encodeURIComponent(scm.commitSha)}/statuses?api-version=7.1`
    const resp = await doFetch(url, {
      method: 'POST',
      headers: adoHeaders(token),
      body: JSON.stringify({
        state: 'pending',
        description: `Mellow run queued (${row.name})`,
        targetUrl,
        context: {
          name: row.name.toLowerCase().replace(/[^a-z0-9-]+/g, '-'),
          genre: 'mellow',
        },
      }),
    })
    await recordDelivery(env.db, {
      projectId: row.projectId,
      integrationId: row.id,
      direction: 'outbound',
      eventType: 'commit_status',
      status: resp.ok ? 'ok' : 'failed',
      runId,
      summary: resp.ok
        ? `Posted pending commit status on ${scm.commitSha.slice(0, 7)}`
        : `Failed to post pending status (${resp.status})`,
      payload: { state: 'pending', commitSha: scm.commitSha, httpStatus: resp.status },
    })
  }
}

export async function triggerIntegrationRun(
  env: IntegrationEnv,
  projectId: string,
  id: string,
  input: IntegrationTriggerInput,
  actor: string,
  origin: string,
) {
  const row = await loadIntegrationRow(env.db, projectId, id)
  if (!row) throw notFound('Integration')
  const repo =
    row.provider === 'github'
      ? `${(row.config as GitHubConfig).owner}/${(row.config as GitHubConfig).repo}`
      : `${(row.config as AzureDevOpsConfig).organization}/${(row.config as AzureDevOpsConfig).project}/${(row.config as AzureDevOpsConfig).repository}`
  const branch = input.branch ?? row.config.defaultBranch
  const run = await enqueueForIntegration(
    env,
    row,
    {
      repo,
      branch,
      commitSha: input.commitSha ?? null,
      prNumber: input.prNumber ?? null,
      actor,
      commitMessage: input.commitMessage ?? 'Manual trigger from Mellow Cloud',
    },
    origin,
  )
  await recordDelivery(env.db, {
    projectId,
    integrationId: id,
    direction: 'inbound',
    eventType: 'manual_trigger',
    status: 'ok',
    runId: run.id,
    summary: `Manually triggered run on ${branch}`,
    payload: { branch, commitSha: input.commitSha ?? null, prNumber: input.prNumber ?? null, actor },
  })
  return run
}

// --- Webhook signature verification --------------------------------------------------------------

export function verifyGitHubSignature(
  rawBody: Buffer | string,
  signatureHeader: string | undefined,
  secret: string,
): boolean {
  if (!signatureHeader || !signatureHeader.startsWith('sha256=')) return false
  const expected = createHmac('sha256', secret).update(rawBody).digest('hex')
  const received = signatureHeader.slice('sha256='.length)
  if (expected.length !== received.length) return false
  return timingSafeEqual(Buffer.from(expected, 'utf8'), Buffer.from(received, 'utf8'))
}

export function verifyAzureDevOpsSecret(
  headers: Record<string, string | string[] | undefined>,
  secret: string,
): boolean {
  const direct = headers['x-mellow-webhook-secret']
  if (typeof direct === 'string' && direct.length === secret.length) {
    if (timingSafeEqual(Buffer.from(direct, 'utf8'), Buffer.from(secret, 'utf8'))) return true
  }
  const auth = headers.authorization
  if (typeof auth === 'string' && /^Basic\s+/i.test(auth)) {
    const decoded = Buffer.from(auth.replace(/^Basic\s+/i, '').trim(), 'base64').toString('utf8')
    const idx = decoded.indexOf(':')
    const pass = idx >= 0 ? decoded.slice(idx + 1) : decoded
    if (pass.length === secret.length) {
      if (timingSafeEqual(Buffer.from(pass, 'utf8'), Buffer.from(secret, 'utf8'))) return true
    }
  }
  return false
}

// --- Inbound GitHub Webhook ----------------------------------------------------------------------

export async function handleGitHubWebhook(
  env: IntegrationEnv,
  integrationId: string,
  rawBody: Buffer,
  headers: Record<string, string | string[] | undefined>,
  origin: string,
) {
  const row = await loadIntegrationById(env.db, integrationId)
  if (!row || row.provider !== 'github') throw notFound('Integration')

  const secret = decryptSecret(row.webhookSecretEnc, env.integrationKey)
  const sig = typeof headers['x-hub-signature-256'] === 'string' ? headers['x-hub-signature-256'] : undefined
  if (!verifyGitHubSignature(rawBody, sig, secret))
    throw new HttpError(401, 'Invalid GitHub webhook signature')

  const event = String(headers['x-github-event'] || 'unknown')
  const deliveryId = typeof headers['x-github-delivery'] === 'string' ? headers['x-github-delivery'] : null
  let payload: Record<string, any>
  try {
    payload = JSON.parse(rawBody.toString('utf8'))
  } catch {
    throw new HttpError(400, 'Invalid JSON payload')
  }

  if (event === 'ping') {
    await recordDelivery(env.db, {
      projectId: row.projectId,
      integrationId: row.id,
      direction: 'inbound',
      eventType: 'ping',
      deliveryId,
      status: 'ok',
      summary: `GitHub webhook verified (${payload.zen || 'ping'})`,
      payload: { hookId: payload.hook_id },
    })
    return { ok: true, event: 'ping' }
  }

  const cfg = row.config as GitHubConfig
  if (!row.enabled) {
    await recordDelivery(env.db, {
      projectId: row.projectId,
      integrationId: row.id,
      direction: 'inbound',
      eventType: event,
      deliveryId,
      status: 'ignored',
      summary: 'Integration is paused',
    })
    return { ok: true, ignored: true, reason: 'Integration is paused' }
  }

  if (!cfg.triggerOn.includes(event as any)) {
    await recordDelivery(env.db, {
      projectId: row.projectId,
      integrationId: row.id,
      direction: 'inbound',
      eventType: event,
      deliveryId,
      status: 'ignored',
      summary: `Event "${event}" is not enabled for triggers`,
    })
    return { ok: true, ignored: true, reason: 'Event not enabled' }
  }

  let scm: ScmContext | undefined
  const defaultRepo = `${cfg.owner}/${cfg.repo}`

  if (event === 'push') {
    if (payload.deleted) {
      await recordDelivery(env.db, {
        projectId: row.projectId,
        integrationId: row.id,
        direction: 'inbound',
        eventType: 'push',
        deliveryId,
        status: 'ignored',
        summary: 'Ignored branch deletion push',
      })
      return { ok: true, ignored: true, reason: 'Branch deleted' }
    }
    const branch = typeof payload.ref === 'string' ? payload.ref.replace(/^refs\/heads\//, '') : null
    scm = {
      repo: payload.repository?.full_name || defaultRepo,
      branch,
      commitSha: payload.after || payload.head_commit?.id || null,
      actor: payload.pusher?.name || payload.sender?.login || null,
      commitMessage: payload.head_commit?.message || null,
      commitUrl: payload.head_commit?.url || payload.compare || null,
    }
  } else if (event === 'pull_request') {
    const action = String(payload.action || '')
    if (!['opened', 'synchronize', 'reopened'].includes(action)) {
      await recordDelivery(env.db, {
        projectId: row.projectId,
        integrationId: row.id,
        direction: 'inbound',
        eventType: 'pull_request',
        deliveryId,
        status: 'ignored',
        summary: `Ignored pull_request.${action}`,
      })
      return { ok: true, ignored: true, reason: `Ignored action ${action}` }
    }
    const pr = payload.pull_request || {}
    scm = {
      repo: payload.repository?.full_name || defaultRepo,
      branch: pr.head?.ref || null,
      commitSha: pr.head?.sha || null,
      prNumber: typeof payload.number === 'number' ? payload.number : pr.number ?? null,
      actor: payload.sender?.login || pr.user?.login || null,
      commitMessage: pr.title || null,
      commitUrl: pr.html_url || null,
    }
  } else if (event === 'workflow_dispatch') {
    scm = {
      repo: payload.repository?.full_name || defaultRepo,
      branch: typeof payload.ref === 'string' ? payload.ref.replace(/^refs\/heads\//, '') : cfg.defaultBranch,
      commitSha: null,
      actor: payload.sender?.login || null,
      commitMessage: 'GitHub workflow_dispatch',
    }
  }

  if (!scm) {
    return { ok: true, ignored: true, reason: 'Unsupported event' }
  }

  if (!matchesBranch(scm.branch, cfg.branches)) {
    await recordDelivery(env.db, {
      projectId: row.projectId,
      integrationId: row.id,
      direction: 'inbound',
      eventType: event,
      deliveryId,
      status: 'ignored',
      summary: `Branch "${scm.branch ?? 'unknown'}" did not match filter`,
      payload: { branch: scm.branch, filters: cfg.branches },
    })
    return { ok: true, ignored: true, reason: 'Branch filtered' }
  }

  try {
    const run = await enqueueForIntegration(env, row, scm, origin)
    await recordDelivery(env.db, {
      projectId: row.projectId,
      integrationId: row.id,
      direction: 'inbound',
      eventType: event,
      deliveryId,
      status: 'ok',
      runId: run.id,
      summary: `Queued run from ${event}${scm.branch ? ` on ${scm.branch}` : ''}${scm.prNumber ? ` (PR #${scm.prNumber})` : ''}`,
      payload: {
        branch: scm.branch,
        commitSha: scm.commitSha,
        prNumber: scm.prNumber,
        actor: scm.actor,
      },
    })
    return { ok: true, runId: run.id }
  } catch (err) {
    await recordDelivery(env.db, {
      projectId: row.projectId,
      integrationId: row.id,
      direction: 'inbound',
      eventType: event,
      deliveryId,
      status: 'failed',
      summary: `Could not queue run: ${(err as Error).message}`,
      payload: { branch: scm.branch, commitSha: scm.commitSha },
    })
    throw err
  }
}

// --- Inbound Azure DevOps Webhook ----------------------------------------------------------------

export async function handleAzureDevOpsWebhook(
  env: IntegrationEnv,
  integrationId: string,
  payload: Record<string, any>,
  headers: Record<string, string | string[] | undefined>,
  origin: string,
) {
  const row = await loadIntegrationById(env.db, integrationId)
  if (!row || row.provider !== 'azure_devops') throw notFound('Integration')

  const secret = decryptSecret(row.webhookSecretEnc, env.integrationKey)
  if (!verifyAzureDevOpsSecret(headers, secret))
    throw new HttpError(401, 'Invalid Azure DevOps webhook secret')

  const eventType = String(payload?.eventType || 'unknown')
  const deliveryId = typeof payload?.id === 'string' ? payload.id : null
  const cfg = row.config as AzureDevOpsConfig

  if (!row.enabled) {
    await recordDelivery(env.db, {
      projectId: row.projectId,
      integrationId: row.id,
      direction: 'inbound',
      eventType,
      deliveryId,
      status: 'ignored',
      summary: 'Integration is paused',
    })
    return { ok: true, ignored: true, reason: 'Integration is paused' }
  }

  if (!cfg.triggerOn.includes(eventType as any)) {
    await recordDelivery(env.db, {
      projectId: row.projectId,
      integrationId: row.id,
      direction: 'inbound',
      eventType,
      deliveryId,
      status: 'ignored',
      summary: `Event "${eventType}" is not enabled for triggers`,
    })
    return { ok: true, ignored: true, reason: 'Event not enabled' }
  }

  const res = payload.resource || {}
  const defaultRepo = `${cfg.organization}/${cfg.project}/${cfg.repository}`
  let scm: ScmContext | undefined

  if (eventType === 'git.push') {
    const ref = Array.isArray(res.refUpdates) ? res.refUpdates[0] : undefined
    const branch = typeof ref?.name === 'string' ? ref.name.replace(/^refs\/heads\//, '') : null
    const headCommit = Array.isArray(res.commits) ? res.commits[0] : undefined
    scm = {
      repo: res.repository?.name ? `${cfg.organization}/${cfg.project}/${res.repository.name}` : defaultRepo,
      branch,
      commitSha: ref?.newObjectId || headCommit?.commitId || null,
      actor: res.pushedBy?.displayName || res.pushedBy?.uniqueName || null,
      commitMessage: headCommit?.comment || payload.message?.text || null,
      commitUrl: res.repository?.remoteUrl || null,
    }
  } else if (eventType === 'git.pullrequest.created' || eventType === 'git.pullrequest.updated') {
    const branch =
      typeof res.sourceRefName === 'string' ? res.sourceRefName.replace(/^refs\/heads\//, '') : null
    scm = {
      repo: res.repository?.name ? `${cfg.organization}/${cfg.project}/${res.repository.name}` : defaultRepo,
      branch,
      commitSha: res.lastMergeSourceCommit?.commitId || null,
      prNumber: typeof res.pullRequestId === 'number' ? res.pullRequestId : null,
      actor: res.createdBy?.displayName || res.createdBy?.uniqueName || null,
      commitMessage: res.title || null,
      commitUrl: res.url || null,
    }
  } else if (eventType === 'build.complete') {
    const branch =
      typeof res.sourceBranch === 'string' ? res.sourceBranch.replace(/^refs\/heads\//, '') : null
    scm = {
      repo: defaultRepo,
      branch,
      commitSha: res.sourceVersion || null,
      actor: res.requestedFor?.displayName || null,
      commitMessage: `Build ${res.buildNumber || ''} (${res.status || 'completed'})`.trim(),
      commitUrl: res.uri || null,
    }
  }

  if (!scm) return { ok: true, ignored: true, reason: 'Unsupported event' }

  if (!matchesBranch(scm.branch, cfg.branches)) {
    await recordDelivery(env.db, {
      projectId: row.projectId,
      integrationId: row.id,
      direction: 'inbound',
      eventType,
      deliveryId,
      status: 'ignored',
      summary: `Branch "${scm.branch ?? 'unknown'}" did not match filter`,
      payload: { branch: scm.branch, filters: cfg.branches },
    })
    return { ok: true, ignored: true, reason: 'Branch filtered' }
  }

  try {
    const run = await enqueueForIntegration(env, row, scm, origin)
    await recordDelivery(env.db, {
      projectId: row.projectId,
      integrationId: row.id,
      direction: 'inbound',
      eventType,
      deliveryId,
      status: 'ok',
      runId: run.id,
      summary: `Queued run from ${eventType}${scm.branch ? ` on ${scm.branch}` : ''}${scm.prNumber ? ` (PR #${scm.prNumber})` : ''}`,
      payload: {
        branch: scm.branch,
        commitSha: scm.commitSha,
        prNumber: scm.prNumber,
        actor: scm.actor,
      },
    })
    return { ok: true, runId: run.id }
  } catch (err) {
    await recordDelivery(env.db, {
      projectId: row.projectId,
      integrationId: row.id,
      direction: 'inbound',
      eventType,
      deliveryId,
      status: 'failed',
      summary: `Could not queue run: ${(err as Error).message}`,
      payload: { branch: scm.branch, commitSha: scm.commitSha },
    })
    throw err
  }
}

// --- Outbound Run Completion Notification --------------------------------------------------------

function buildPrMarkdown(
  integrationName: string,
  runId: string,
  state: string,
  items: { name: string; status: string; version: number }[],
  reportUrl: string,
) {
  const passed = items.filter((i) => i.status === 'passed').length
  const failed = items.length - passed
  const icon = state === 'passed' ? '✅' : '❌'
  const lines = [
    `### ${icon} Mellow Cloud — ${integrationName}`,
    '',
    `**Status:** \`${state}\` · **${passed}/${items.length} passed**${failed ? ` · ${failed} failed` : ''}`,
    '',
    '| Test | Version | Result |',
    '| --- | --- | --- |',
    ...items.slice(0, 30).map((i) => `| ${i.name} | v${i.version} | ${i.status} |`),
    '',
    `[View full report & evidence in Mellow Cloud](${reportUrl}) (Run \`${runId.slice(0, 8)}\`)`,
  ]
  return lines.join('\n')
}

/**
 * Dispatch outbound GitHub / Azure DevOps notifications when a run triggered by an integration
 * reaches a terminal state. Safe to call multiple times: atomically marks `notified_at` once.
 */
export async function notifyRunCompleted(
  env: IntegrationEnv,
  runId: string,
  origin?: string,
): Promise<boolean> {
  const [claimed] = await env.db.query<RunSource & { projectId: string }>(
    `UPDATE run_sources SET notified_at = now()
     WHERE run_id = $1 AND notified_at IS NULL AND integration_id IS NOT NULL
     RETURNING run_id::text AS "runId", project_id::text AS "projectId",
       integration_id::text AS "integrationId", provider, repo, branch,
       commit_sha AS "commitSha", pr_number AS "prNumber", actor,
       commit_message AS "commitMessage", commit_url AS "commitUrl",
       round(extract(epoch FROM notified_at) * 1000)::float8 AS "notifiedAt"`,
    [runId],
  )
  if (!claimed || !claimed.integrationId) return false

  const row = await loadIntegrationRow(env.db, claimed.projectId, claimed.integrationId)
  if (!row || !row.tokenEnc) return false

  const run = await loadRun(env.db, claimed.projectId, runId)
  if (!run) return false
  const token = decryptSecret(row.tokenEnc, env.integrationKey)
  const doFetch = env.fetcher ?? fetch
  const baseOrigin = (origin ?? env.publicUrl ?? 'http://127.0.0.1:4180').replace(/\/$/, '')
  const reportUrl = `${baseOrigin}/runs/${runId}`
  const passed = run.status === 'passed'
  const passedCount = run.items.filter((i) => i.status === 'passed').length
  const totalCount = run.items.length
  const description = `${passedCount}/${totalCount} tests passed (${run.status})`
  const markdown = buildPrMarkdown(row.name, runId, run.status, run.items, reportUrl)

  if (row.provider === 'github') {
    const cfg = row.config as GitHubConfig
    const api = cfg.apiBaseUrl.replace(/\/$/, '')
    const repoPath = `${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}`

    if (cfg.postCommitStatus && claimed.commitSha) {
      const resp = await doFetch(`${api}/repos/${repoPath}/statuses/${encodeURIComponent(claimed.commitSha)}`, {
        method: 'POST',
        headers: githubHeaders(token),
        body: JSON.stringify({
          state: passed ? 'success' : run.status === 'infrastructure_error' ? 'error' : 'failure',
          target_url: reportUrl,
          description,
          context: `mellow/${row.name.toLowerCase().replace(/[^a-z0-9-]+/g, '-')}`,
        }),
      })
      await recordDelivery(env.db, {
        projectId: row.projectId,
        integrationId: row.id,
        direction: 'outbound',
        eventType: 'commit_status',
        status: resp.ok ? 'ok' : 'failed',
        runId,
        summary: resp.ok
          ? `Posted ${passed ? 'success' : 'failure'} status on ${claimed.commitSha.slice(0, 7)}`
          : `GitHub status failed (${resp.status})`,
        payload: { state: run.status, commitSha: claimed.commitSha, httpStatus: resp.status },
      })
    }

    if (cfg.commentOnPr && claimed.prNumber) {
      const resp = await doFetch(`${api}/repos/${repoPath}/issues/${claimed.prNumber}/comments`, {
        method: 'POST',
        headers: githubHeaders(token),
        body: JSON.stringify({ body: markdown }),
      })
      await recordDelivery(env.db, {
        projectId: row.projectId,
        integrationId: row.id,
        direction: 'outbound',
        eventType: 'pr_comment',
        status: resp.ok ? 'ok' : 'failed',
        runId,
        summary: resp.ok
          ? `Commented on PR #${claimed.prNumber}`
          : `GitHub PR comment failed (${resp.status})`,
        payload: { prNumber: claimed.prNumber, httpStatus: resp.status },
      })
    }

    if (cfg.createIssueOnFailure && !passed) {
      const resp = await doFetch(`${api}/repos/${repoPath}/issues`, {
        method: 'POST',
        headers: githubHeaders(token),
        body: JSON.stringify({
          title: `[Mellow] ${row.name} failed (${passedCount}/${totalCount} passed)`,
          body: markdown,
          labels: ['mellow', 'test-failure'],
        }),
      })
      await recordDelivery(env.db, {
        projectId: row.projectId,
        integrationId: row.id,
        direction: 'outbound',
        eventType: 'issue_created',
        status: resp.ok ? 'ok' : 'failed',
        runId,
        summary: resp.ok
          ? 'Opened failure issue in GitHub'
          : `GitHub issue creation failed (${resp.status})`,
        payload: { httpStatus: resp.status },
      })
    }
  } else {
    const cfg = row.config as AzureDevOpsConfig
    const api = cfg.apiBaseUrl.replace(/\/$/, '')
    const projPath = `${encodeURIComponent(cfg.organization)}/${encodeURIComponent(cfg.project)}`
    const repoEnc = encodeURIComponent(cfg.repository)

    if (cfg.postCommitStatus && claimed.commitSha) {
      const resp = await doFetch(
        `${api}/${projPath}/_apis/git/repositories/${repoEnc}/commits/${encodeURIComponent(claimed.commitSha)}/statuses?api-version=7.1`,
        {
          method: 'POST',
          headers: adoHeaders(token),
          body: JSON.stringify({
            state: passed ? 'succeeded' : run.status === 'infrastructure_error' ? 'error' : 'failed',
            description,
            targetUrl: reportUrl,
            context: {
              name: row.name.toLowerCase().replace(/[^a-z0-9-]+/g, '-'),
              genre: 'mellow',
            },
          }),
        },
      )
      await recordDelivery(env.db, {
        projectId: row.projectId,
        integrationId: row.id,
        direction: 'outbound',
        eventType: 'commit_status',
        status: resp.ok ? 'ok' : 'failed',
        runId,
        summary: resp.ok
          ? `Posted ${passed ? 'succeeded' : 'failed'} status on ${claimed.commitSha.slice(0, 7)}`
          : `Azure DevOps status failed (${resp.status})`,
        payload: { state: run.status, commitSha: claimed.commitSha, httpStatus: resp.status },
      })
    }

    if (cfg.commentOnPr && claimed.prNumber) {
      const resp = await doFetch(
        `${api}/${projPath}/_apis/git/repositories/${repoEnc}/pullRequests/${claimed.prNumber}/threads?api-version=7.1`,
        {
          method: 'POST',
          headers: adoHeaders(token),
          body: JSON.stringify({
            comments: [{ parentCommentId: 0, content: markdown, commentType: 1 }],
            status: passed ? 4 : 1, // 4=closed, 1=active
          }),
        },
      )
      await recordDelivery(env.db, {
        projectId: row.projectId,
        integrationId: row.id,
        direction: 'outbound',
        eventType: 'pr_comment',
        status: resp.ok ? 'ok' : 'failed',
        runId,
        summary: resp.ok
          ? `Posted thread on PR #${claimed.prNumber}`
          : `Azure DevOps PR comment failed (${resp.status})`,
        payload: { prNumber: claimed.prNumber, httpStatus: resp.status },
      })
    }

    if (cfg.publishTestResults) {
      const resp = await doFetch(`${api}/${projPath}/_apis/test/runs?api-version=7.1`, {
        method: 'POST',
        headers: adoHeaders(token),
        body: JSON.stringify({
          name: `Mellow · ${row.name} (${runId.slice(0, 8)})`,
          isAutomated: true,
          state: 'Completed',
          comment: `${description} — ${reportUrl}`,
        }),
      })
      await recordDelivery(env.db, {
        projectId: row.projectId,
        integrationId: row.id,
        direction: 'outbound',
        eventType: 'test_results',
        status: resp.ok ? 'ok' : 'failed',
        runId,
        summary: resp.ok
          ? 'Published test run to Azure Test Plans'
          : `Azure Test Plans publish failed (${resp.status})`,
        payload: { httpStatus: resp.status },
      })
    }

    if (cfg.createWorkItemOnFailure && !passed) {
      const resp = await doFetch(`${api}/${projPath}/_apis/wit/workitems/$Bug?api-version=7.1`, {
        method: 'POST',
        headers: {
          ...adoHeaders(token),
          'Content-Type': 'application/json-patch+json',
        },
        body: JSON.stringify([
          {
            op: 'add',
            path: '/fields/System.Title',
            value: `[Mellow] ${row.name} failed (${passedCount}/${totalCount} passed)`,
          },
          {
            op: 'add',
            path: '/fields/System.Description',
            value: markdown,
          },
        ]),
      })
      await recordDelivery(env.db, {
        projectId: row.projectId,
        integrationId: row.id,
        direction: 'outbound',
        eventType: 'work_item_created',
        status: resp.ok ? 'ok' : 'failed',
        runId,
        summary: resp.ok
          ? 'Created Bug work item in Azure Boards'
          : `Azure Boards work item failed (${resp.status})`,
        payload: { httpStatus: resp.status },
      })
    }
  }

  return true
}

// --- CI/CD Pipeline YAML Generator ---------------------------------------------------------------

export async function generatePipelineSnippet(
  db: Queryable,
  projectId: string,
  id: string,
  origin: string,
): Promise<PipelineSnippet> {
  const row = await loadIntegrationRow(db, projectId, id)
  if (!row) throw notFound('Integration')
  const base = origin.replace(/\/$/, '')
  const cfg = row.config
  const branches = cfg.branches.length ? cfg.branches : [cfg.defaultBranch || 'main']

  if (row.provider === 'github') {
    const gh = cfg as GitHubConfig
    const bodyPayload = JSON.stringify({
      branch: '${{ github.ref_name }}',
      commitSha: '${{ github.sha }}',
      ...(gh.triggerOn.includes('pull_request')
        ? { prNumber: '${{ github.event.pull_request.number }}' }
        : {}),
    })
    const yaml = `name: Mellow Browser Tests (${row.name})

on:
  push:
    branches: [${branches.map((b) => `'${b}'`).join(', ')}]
  pull_request:
    branches: [${branches.map((b) => `'${b}'`).join(', ')}]
  workflow_dispatch:

jobs:
  mellow:
    runs-on: ubuntu-latest
    steps:
      - name: Trigger Mellow Cloud run
        env:
          MELLOW_CLOUD_URL: \${{ secrets.MELLOW_CLOUD_URL || '${base}' }}
          MELLOW_API_TOKEN: \${{ secrets.MELLOW_API_TOKEN }}
        run: |
          RUN_JSON=$(curl -fsSL -X POST "$MELLOW_CLOUD_URL/v1/integrations/${row.id}/trigger" \\
            -H "Authorization: Bearer $MELLOW_API_TOKEN" \\
            -H "Content-Type: application/json" \\
            -d '${bodyPayload.replace(/"\$\{\{ github\.event\.pull_request\.number \}\}"/, 'null')}')
          RUN_ID=$(echo "$RUN_JSON" | node -e "console.log(JSON.parse(require('fs').readFileSync(0,'utf8')).id)")
          echo "Started Mellow run: $MELLOW_CLOUD_URL/runs/$RUN_ID"
          while true; do
            STATUS=$(curl -fsSL "$MELLOW_CLOUD_URL/v1/runs/$RUN_ID" \\
              -H "Authorization: Bearer $MELLOW_API_TOKEN" \\
              | node -e "console.log(JSON.parse(require('fs').readFileSync(0,'utf8')).status)")
            echo "Run status: $STATUS"
            if [ "$STATUS" = "passed" ]; then exit 0; fi
            if [ "$STATUS" != "queued" ] && [ "$STATUS" != "running" ]; then exit 1; fi
            sleep 5
          done
`
    return {
      provider: 'github',
      filename: '.github/workflows/mellow-tests.yml',
      language: 'yaml',
      yaml,
      notes: [
        'Add MELLOW_API_TOKEN (create one under Team & Access → API Tokens) to your GitHub repository Secrets.',
        'Optionally set MELLOW_CLOUD_URL if your Mellow Cloud server uses a custom domain.',
        'Or configure a GitHub Webhook pointing to the Webhook URL above for zero-workflow automatic triggers.',
      ],
    }
  } else {
    const yaml = `trigger:
  branches:
    include:
${branches.map((b) => `      - ${b}`).join('\n')}

pr:
  branches:
    include:
${branches.map((b) => `      - ${b}`).join('\n')}

pool:
  vmImage: 'ubuntu-latest'

variables:
  MELLOW_CLOUD_URL: '${base}'

steps:
  - bash: |
      set -euo pipefail
      RUN_JSON=$(curl -fsSL -X POST "$(MELLOW_CLOUD_URL)/v1/integrations/${row.id}/trigger" \\
        -H "Authorization: Bearer $(MELLOW_API_TOKEN)" \\
        -H "Content-Type: application/json" \\
        -d "{\\"branch\\":\\"$(Build.SourceBranchName)\\",\\"commitSha\\":\\"$(Build.SourceVersion)\\"}")
      RUN_ID=$(echo "$RUN_JSON" | node -e "console.log(JSON.parse(require('fs').readFileSync(0,'utf8')).id)")
      echo "Started Mellow run: $(MELLOW_CLOUD_URL)/runs/$RUN_ID"
      while true; do
        STATUS=$(curl -fsSL "$(MELLOW_CLOUD_URL)/v1/runs/$RUN_ID" \\
          -H "Authorization: Bearer $(MELLOW_API_TOKEN)" \\
          | node -e "console.log(JSON.parse(require('fs').readFileSync(0,'utf8')).status)")
        echo "Run status: $STATUS"
        if [ "$STATUS" = "passed" ]; then exit 0; fi
        if [ "$STATUS" != "queued" ] && [ "$STATUS" != "running" ]; then exit 1; fi
        sleep 5
      done
    displayName: 'Run Mellow Cloud browser tests'
    env:
      MELLOW_API_TOKEN: $(MELLOW_API_TOKEN)
`
    return {
      provider: 'azure_devops',
      filename: 'azure-pipelines.yml',
      language: 'yaml',
      yaml,
      notes: [
        'Add MELLOW_API_TOKEN as a secret pipeline variable in Azure DevOps (create a token under Team & Access → API Tokens).',
        'Alternatively, add an Azure DevOps Service Hook (Web Hooks) pointing to the Webhook URL with Basic Auth password set to your Webhook Secret.',
      ],
    }
  }
}
