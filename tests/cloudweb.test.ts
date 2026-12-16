import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { resolve } from 'node:path'
import { startCloud } from '../cloud/server.ts'
import type { FetchLike } from '../cloud/integrations.ts'
import { SCHEMA_VERSION, createStep } from '../src/definition.ts'

type OutboundCall = {
  url: string
  method: string
  headers: Record<string, string>
  body: any
}

function makeMockFetcher(calls: OutboundCall[]): FetchLike {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const headers: Record<string, string> = {}
    if (init?.headers && typeof init.headers === 'object') {
      for (const [k, v] of Object.entries(init.headers as Record<string, string>))
        headers[k.toLowerCase()] = v
    }
    let body: any
    if (typeof init?.body === 'string') {
      try {
        body = JSON.parse(init.body)
      } catch {
        body = init.body
      }
    }
    calls.push({ url, method, headers, body })

    if (url.includes('/repos/acme/web-app') && method === 'GET') {
      return new Response(
        JSON.stringify({
          name: 'web-app',
          full_name: 'acme/web-app',
          default_branch: 'main',
          html_url: 'https://github.com/acme/web-app',
          private: true,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.includes('/_apis/git/repositories/storefront') && method === 'GET') {
      return new Response(
        JSON.stringify({
          name: 'storefront',
          defaultBranch: 'refs/heads/main',
          webUrl: 'https://dev.azure.com/acme-org/Storefront/_git/storefront',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(JSON.stringify({ ok: true, id: 123 }), {
      status: 201,
      headers: { 'content-type': 'application/json' },
    })
  }) as FetchLike
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, 40))
  }
  throw Error('Timed out waiting for condition')
}

test('Cloud Web App serving, auth sign-up, API tokens, and GitHub & Azure DevOps integrations', async (t) => {
  const outbound: OutboundCall[] = []
  const cloud = await startCloud({
    webDir: resolve('dist'),
    integrationKey: 'test-integration-encryption-key-1234',
    fetcher: makeMockFetcher(outbound),
    evidence: { retentionEveryMs: 0 },
  })
  t.after(() => cloud.close())

  async function api(
    path: string,
    init: { method?: string; body?: unknown; token?: string; headers?: Record<string, string> } = {},
  ) {
    const res = await fetch(cloud.url + path, {
      method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
      headers: {
        ...(init.token ? { authorization: 'Bearer ' + init.token } : {}),
        ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(init.headers ?? {}),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    })
    const text = await res.text()
    let body: any = text
    try {
      body = JSON.parse(text)
    } catch {}
    return { status: res.status, body, text, headers: res.headers }
  }

  // 1. Standalone Web App HTML & SPA fallback
  await t.test('serves standalone Cloud Web App HTML and SPA routes', async () => {
    for (const path of ['/', '/login', '/integrations', '/runs/00000000-0000-0000-0000-000000000000']) {
      const r = await fetch(cloud.url + path)
      assert.equal(r.status, 200, path)
      assert.match(r.headers.get('content-type') ?? '', /text\/html/)
      const html = await r.text()
      assert.match(html, /Vesper Cloud/)
    }
    const api404 = await api('/v1/does-not-exist')
    assert.equal(api404.status, 404)
    assert.equal(api404.body.message, 'Route not found')
  })

  // 2. Self-registration, personal/CI API tokens, and suite deletion
  const signedUp = await api('/v1/sign-up', {
    body: {
      name: 'Ada Lovelace',
      email: 'ada@acme.example',
      password: 'super-secret-password',
      projectName: 'Acme Cloud',
    },
  })
  assert.equal(signedUp.status, 201, signedUp.text)
  const token = signedUp.body.token as string
  assert.equal(signedUp.body.role, 'admin')
  assert.equal(signedUp.body.project.name, 'Acme Cloud')

  // Duplicate email rejected with 409
  const dup = await api('/v1/sign-up', {
    body: {
      name: 'Ada 2',
      email: 'ada@acme.example',
      password: 'super-secret-password',
      projectName: 'Other',
    },
  })
  assert.equal(dup.status, 409)

  // Admin can disable public self-registration and create user accounts directly
  await t.test('admin can disable registration and create accounts with custom passwords', async () => {
    const initialCfg = await api('/v1/auth-config')
    assert.equal(initialCfg.status, 200)
    assert.equal(initialCfg.body.allowRegistration, true)

    // Disable public registration
    const disabled = await api('/v1/admin/settings', {
      token,
      method: 'PUT',
      body: { allowRegistration: false },
    })
    assert.equal(disabled.status, 200, disabled.text)
    assert.equal(disabled.body.allowRegistration, false)

    // Public auth-config reflects disabled state and sign-up is blocked (403)
    const afterCfg = await api('/v1/auth-config')
    assert.equal(afterCfg.body.allowRegistration, false)
    const blocked = await api('/v1/sign-up', {
      body: {
        name: 'Blocked User',
        email: 'blocked@acme.example',
        password: 'blocked-password-123',
        projectName: 'Blocked',
      },
    })
    assert.equal(blocked.status, 403)

    // Admin creates a new user account with a custom initial password
    const createdAcc = await api('/v1/members', {
      token,
      body: {
        email: 'grace@acme.example',
        name: 'Grace Hopper',
        role: 'tester',
        password: 'grace-initial-password',
      },
    })
    assert.equal(createdAcc.status, 201, createdAcc.text)
    assert.equal(createdAcc.body.created, true)
    assert.equal(createdAcc.body.password, undefined)

    // Trying to set a password for an already-existing account is rejected (409)
    const overwrite = await api('/v1/members', {
      token,
      body: {
        email: 'grace@acme.example',
        role: 'tester',
        password: 'different-password-123',
      },
    })
    assert.equal(overwrite.status, 409)

    // The newly created account can sign in immediately with the chosen password
    const graceLogin = await api('/v1/sign-in', {
      body: { email: 'grace@acme.example', password: 'grace-initial-password' },
    })
    assert.equal(graceLogin.status, 200, graceLogin.text)
    assert.equal(graceLogin.body.role, 'tester')

    // Non-admin cannot change registration settings (403)
    const nonAdmin = await api('/v1/admin/settings', {
      token: graceLogin.body.token,
      method: 'PUT',
      body: { allowRegistration: true },
    })
    assert.equal(nonAdmin.status, 403)

    // Re-enable registration
    const reenabled = await api('/v1/admin/settings', {
      token,
      method: 'PUT',
      body: { allowRegistration: true },
    })
    assert.equal(reenabled.status, 200)
    assert.equal(reenabled.body.allowRegistration, true)
  })

  // Personal/CI API tokens
  const ciTok = await api('/v1/tokens', { token, body: { name: 'GitHub Actions' } })
  assert.equal(ciTok.status, 201, ciTok.text)
  assert.match(ciTok.body.token, /^mlw_/)
  assert.equal((await api('/v1/me', { token: ciTok.body.token })).status, 200)
  assert.equal((await api('/v1/tokens/' + ciTok.body.id, { token, method: 'DELETE' })).status, 200)
  assert.equal((await api('/v1/me', { token: ciTok.body.token })).status, 401)

  // Publish a test, create an environment, create & delete a temp suite, create real suite
  const pub = await api('/v1/tests/checkout/versions/1', {
    token,
    method: 'PUT',
    body: {
      schema: SCHEMA_VERSION,
      name: 'Checkout flow',
      steps: [
        createStep({ action: 'Open', target: '.', value: '' }),
        createStep({ action: 'Check visible', target: { by: 'text', value: 'Shop' }, value: '' }),
      ],
      test: 'checkout',
      number: 1,
      summary: 'Initial',
      created: Date.now(),
      revision: 1,
    },
  })
  assert.equal(pub.status, 201, pub.text)

  const envRes = await api('/v1/environments', {
    token,
    body: { name: 'Staging', baseUrl: 'https://staging.acme.example', workerPool: 'ci' },
  })
  assert.equal(envRes.status, 201, envRes.text)
  const envId = envRes.body.id as string

  const tempSuite = await api('/v1/suites', {
    token,
    body: { name: 'Temp', tests: [{ test: 'checkout' }] },
  })
  assert.equal(tempSuite.status, 201)
  assert.equal(
    (await api('/v1/suites/' + tempSuite.body.id, { token, method: 'DELETE' })).status,
    200,
  )

  const suiteRes = await api('/v1/suites', {
    token,
    body: { name: 'Smoke', tests: [{ test: 'checkout' }] },
  })
  assert.equal(suiteRes.status, 201)
  const suiteId = suiteRes.body.id as string

  const workerTok = await api('/v1/worker-tokens', { token, body: { pool: 'ci', name: 'Runner' } })
  assert.equal(workerTok.status, 201)

  // 3. GitHub Integration end-to-end
  await t.test('GitHub integration: CRUD, test connection, webhooks, and outbound status/PR comment', async () => {
    outbound.length = 0
    const created = await api('/v1/integrations', {
      token,
      body: {
        provider: 'github',
        name: 'Acme Web App',
        enabled: true,
        token: 'ghp_1234567890abcdef',
        config: {
          owner: 'acme',
          repo: 'web-app',
          suiteId,
          environmentId: envId,
          branches: ['main', 'feat/*'],
          triggerOn: ['push', 'pull_request'],
          postCommitStatus: true,
          commentOnPr: true,
          createIssueOnFailure: true,
        },
      },
    })
    assert.equal(created.status, 201, created.text)
    const gh = created.body
    assert.match(gh.webhookSecret, /^mlwh_/)
    assert.equal(gh.tokenHint, 'ghp_••••cdef')
    assert.match(gh.webhookUrl, /\/webhooks\/github\//)

    // Test connection
    const conn = await api(`/v1/integrations/${gh.id}/test`, { token, body: {} })
    assert.equal(conn.status, 200, conn.text)
    assert.equal(conn.body.ok, true)
    assert.equal(conn.body.repository.fullName, 'acme/web-app')

    // Pipeline YAML
    const pipe = await api(`/v1/integrations/${gh.id}/pipeline`, { token })
    assert.equal(pipe.status, 200)
    assert.equal(pipe.body.filename, '.github/workflows/mellow-tests.yml')
    assert.match(pipe.body.yaml, /MELLOW_API_TOKEN/)

    const signGh = (payload: unknown, secret = gh.webhookSecret as string) => {
      const raw = JSON.stringify(payload)
      const sig = 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex')
      return { raw, sig }
    }

    // Invalid signature rejected
    const bad = await fetch(cloud.url + '/webhooks/github/' + gh.id, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'ping',
        'x-hub-signature-256': 'sha256=' + '0'.repeat(64),
      },
      body: JSON.stringify({ zen: 'nope' }),
    })
    assert.equal(bad.status, 401)

    // Valid ping
    const ping = signGh({ zen: 'Keep it mellow', hook_id: 42 })
    const pingRes = await fetch(cloud.url + '/webhooks/github/' + gh.id, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'ping',
        'x-github-delivery': 'del-1',
        'x-hub-signature-256': ping.sig,
      },
      body: ping.raw,
    })
    assert.equal(pingRes.status, 200)

    // Non-matching branch is ignored
    const ignoredPush = signGh({
      ref: 'refs/heads/wip/experiment',
      after: 'aaaa1111',
      repository: { full_name: 'acme/web-app' },
    })
    const ignRes = await fetch(cloud.url + '/webhooks/github/' + gh.id, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'push',
        'x-hub-signature-256': ignoredPush.sig,
      },
      body: ignoredPush.raw,
    })
    assert.equal(ignRes.status, 200)
    assert.equal((await ignRes.json()).ignored, true)

    // Pull request webhook queues a run and posts pending status
    const prPayload = signGh({
      action: 'opened',
      number: 77,
      repository: { full_name: 'acme/web-app' },
      sender: { login: 'ada' },
      pull_request: {
        number: 77,
        title: 'Add checkout discount',
        html_url: 'https://github.com/acme/web-app/pull/77',
        head: { ref: 'feat/discount', sha: 'deadbeef12345678' },
      },
    })
    const prRes = await fetch(cloud.url + '/webhooks/github/' + gh.id, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-github-delivery': 'del-pr-77',
        'x-hub-signature-256': prPayload.sig,
      },
      body: prPayload.raw,
    })
    assert.equal(prRes.status, 200)
    const prJson = (await prRes.json()) as { ok: boolean; runId: string }
    assert.ok(prJson.runId)

    // The run carries the pull request that queued it, alone and in the run list (#52).
    const prSource = {
      integrationId: gh.id,
      provider: 'github',
      repo: 'acme/web-app',
      branch: 'feat/discount',
      commitSha: 'deadbeef12345678',
      prNumber: 77,
      actor: 'ada',
      commitMessage: 'Add checkout discount',
      commitUrl: 'https://github.com/acme/web-app/pull/77',
    }
    const prRun = await api(`/v1/runs/${prJson.runId}`, { token })
    assert.equal(prRun.status, 200, prRun.text)
    assert.deepEqual(prRun.body.source, prSource)
    const listed = await api('/v1/runs', { token })
    assert.deepEqual(listed.body.find((r: any) => r.id === prJson.runId)?.source, prSource)

    // Claim and finish the attempt as failed -> triggers outbound status, PR comment & issue!
    const claimed = await api('/v1/worker/claim', {
      token: workerTok.body.token,
      headers: { 'mellow-worker': 'w-ci' },
      body: { runner: 'mellow/1 chromium/1' },
    })
    assert.equal(claimed.status, 200)
    const attemptId = claimed.body.job.attemptId as string
    const fin = await api(`/v1/worker/attempts/${attemptId}/finish`, {
      token: workerTok.body.token,
      headers: { 'mellow-worker': 'w-ci' },
      body: { state: 'failed', error: 'Button missing', result: { steps: [] } },
    })
    assert.equal(fin.status, 200)

    // A run started by hand has no source. Cancelled so later webhook runs claim their own jobs.
    const manual = await api('/v1/runs', { token, body: { suiteId, environment: { id: envId } } })
    assert.equal(manual.status, 201, manual.text)
    assert.equal(manual.body.source, null)
    const manualListed = await api('/v1/runs', { token })
    assert.equal(manualListed.body.find((r: any) => r.id === manual.body.id)?.source, null)
    assert.equal((await api(`/v1/runs/${manual.body.id}/cancel`, { token, body: {} })).status, 200)

    await waitFor(
      () =>
        outbound.some(
          (c) => c.url.includes('/statuses/deadbeef12345678') && c.body?.state === 'failure',
        ) &&
        outbound.some((c) => c.url.includes('/issues/77/comments')) &&
        outbound.some((c) => c.url.endsWith('/repos/acme/web-app/issues') && c.method === 'POST'),
    )

    // Rotate secret: old secret fails, new secret works
    const rotated = await api(`/v1/integrations/${gh.id}/rotate-secret`, { token, body: {} })
    assert.equal(rotated.status, 200)
    assert.notEqual(rotated.body.webhookSecret, gh.webhookSecret)
    const oldSig = signGh({ zen: 'old' }, gh.webhookSecret)
    assert.equal(
      (
        await fetch(cloud.url + '/webhooks/github/' + gh.id, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-github-event': 'ping',
            'x-hub-signature-256': oldSig.sig,
          },
          body: oldSig.raw,
        })
      ).status,
      401,
    )

    // Deliveries recorded
    const deliveries = await api(`/v1/integrations/${gh.id}/deliveries`, { token })
    assert.equal(deliveries.status, 200)
    assert.ok(deliveries.body.length >= 5)
  })

  // 4. Azure DevOps Integration end-to-end
  await t.test('Azure DevOps integration: connection test, webhooks, and outbound status/PR/Test Plans', async () => {
    outbound.length = 0
    const created = await api('/v1/integrations', {
      token,
      body: {
        provider: 'azure_devops',
        name: 'Storefront ADO',
        enabled: true,
        token: 'ado_pat_secret_9999',
        config: {
          organization: 'acme-org',
          project: 'Storefront',
          repository: 'storefront',
          suiteId,
          environmentId: envId,
          branches: ['main', 'release/*'],
          triggerOn: ['git.push', 'git.pullrequest.created'],
          postCommitStatus: true,
          commentOnPr: true,
          publishTestResults: true,
          createWorkItemOnFailure: false,
        },
      },
    })
    assert.equal(created.status, 201, created.text)
    const ado = created.body
    assert.match(ado.webhookUrl, /\/webhooks\/azure-devops\//)

    // Test connection (Basic auth header)
    const conn = await api(`/v1/integrations/${ado.id}/test`, { token, body: {} })
    assert.equal(conn.status, 200)
    assert.equal(conn.body.ok, true)
    assert.match(outbound[0].headers.authorization, /^Basic /)

    // Pipeline YAML
    const pipe = await api(`/v1/integrations/${ado.id}/pipeline`, { token })
    assert.equal(pipe.status, 200)
    assert.equal(pipe.body.filename, 'azure-pipelines.yml')
    assert.match(pipe.body.yaml, /Build\.SourceVersion/)

    // Webhook with Basic auth secret
    const basicAuth = 'Basic ' + Buffer.from('mellow:' + ado.webhookSecret).toString('base64')
    const prRes = await api('/webhooks/azure-devops/' + ado.id, {
      headers: { authorization: basicAuth },
      body: {
        id: 'ado-evt-1',
        eventType: 'git.pullrequest.created',
        resource: {
          pullRequestId: 19,
          title: 'Release hotfix',
          sourceRefName: 'refs/heads/release/2.1',
          lastMergeSourceCommit: { commitId: 'cafebabe98765432' },
          repository: { name: 'storefront' },
          createdBy: { displayName: 'Ada' },
        },
      },
    })
    assert.equal(prRes.status, 200, prRes.text)
    assert.ok(prRes.body.runId)

    // Claim and finish as passed -> dispatches ADO commit status, PR thread, and Azure Test Plans run
    const claimed = await api('/v1/worker/claim', {
      token: workerTok.body.token,
      headers: { 'mellow-worker': 'w-ci' },
      body: { runner: 'mellow/1 chromium/1' },
    })
    assert.equal(claimed.status, 200)
    const attemptId = claimed.body.job.attemptId as string
    const fin = await api(`/v1/worker/attempts/${attemptId}/finish`, {
      token: workerTok.body.token,
      headers: { 'mellow-worker': 'w-ci' },
      body: { state: 'passed', result: { steps: [] } },
    })
    assert.equal(fin.status, 200)

    await waitFor(
      () =>
        outbound.some(
          (c) =>
            c.url.includes('/commits/cafebabe98765432/statuses') && c.body?.state === 'succeeded',
        ) &&
        outbound.some((c) => c.url.includes('/pullRequests/19/threads')) &&
        outbound.some((c) => c.url.includes('/_apis/test/runs')),
    )
  })
})
