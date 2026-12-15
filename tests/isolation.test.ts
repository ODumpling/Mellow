import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { routesOf } from '../cloud/app.ts'
import { bootCloud } from '../cloud/testing.ts'
import { SCHEMA_VERSION, createStep } from '../src/definition.ts'
import type { CloudRun } from '../src/cloud.ts'

// Project and tenant isolation (#26). Project A holds one of everything: a test and its version, a
// suite, an environment on worker pool `pool-x`, a worker token, a member, a failed run with
// evidence, a running attempt and a queued one. Project B (a second tenant, with its own `pool-x`)
// then tries every route of the cloud API against A's IDs. Every route the app registers must
// have a check below (`checks`), so a route cannot be added without isolation coverage.
//
// The intruders: B's owner, and a user who is a member of both projects using their token for B
// (a token acts for one project only). Routes addressing an A resource must answer 404 (never
// confirming the ID); listing routes must show none of A; writes must change only B. No response
// to an intruder may contain any of A's IDs.

type Res = { status: number; body: any; text: string }
type Who = { token: string; name: string }

const step = (value: string) =>
  createStep({ action: 'Check visible', target: { by: 'text', value }, value: '' })
const version = (test: string, name: string) => ({
  schema: SCHEMA_VERSION,
  name,
  steps: [createStep({ action: 'Open', target: '.', value: '' }), step('Hello')],
  test,
  number: 1,
  summary: 'First',
  created: Date.now(),
  revision: 1,
})
const image = (bytes: Buffer) => {
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  return {
    name: 'images/' + sha256 + '.jpg',
    kind: 'image',
    steps: ['s1'],
    body: bytes.toString('base64'),
    raw: bytes.length,
    sha256,
  }
}
const bundle = {
  reason: 'failed',
  index: {
    format: 1,
    evidence: {},
    omitted: {},
    test: { steps: [] },
    frames: [],
    setup: 0,
    teardown: 0,
  },
  omitted: { images: 0, requestChunks: 0, requests: 0 },
  rawBytes: 10,
  objects: [image(Buffer.alloc(10, 1))],
}

test('projects and tenants are isolated on every route', async (t) => {
  const cloud = await bootCloud()
  t.after(() => cloud.close())

  /** IDs of project A; none may appear in a response to an intruder. */
  const secretIds = new Set<string>()
  let intruders: string[] = []
  async function call(
    path: string,
    init: { method?: string; body?: unknown; token?: string; worker?: string } = {},
  ): Promise<Res> {
    const res = await fetch(cloud.url + path, {
      method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
      redirect: 'manual',
      headers: {
        ...(init.token ? { authorization: 'Bearer ' + init.token } : {}),
        ...(init.worker ? { 'mellow-worker': init.worker } : {}),
        ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    })
    const text = await res.text()
    let body: unknown = text
    try {
      body = JSON.parse(text)
    } catch {}
    if (init.token && intruders.includes(init.token))
      for (const id of secretIds)
        assert.ok(!text.includes(id), `${init.method ?? 'GET'} ${path} shows A's ${id}: ${text}`)
    return { status: res.status, body, text }
  }
  const ok = (r: Res, status = 200) => {
    assert.equal(r.status, status, r.text)
    return r.body
  }

  // --- Project A ---------------------------------------------------------------------------------
  const A = cloud.token
  const projectA = cloud.projectId
  ok(
    await call('/v1/tests/checkout/versions/1', {
      method: 'PUT',
      token: A,
      body: version('checkout', 'Checkout'),
    }),
    201,
  )
  const env = ok(
    await call('/v1/environments', {
      token: A,
      body: { name: 'Staging', baseUrl: 'https://a.example.com', workerPool: 'pool-x' },
    }),
    201,
  )
  const suite = ok(
    await call('/v1/suites', { token: A, body: { name: 'Smoke', tests: [{ test: 'checkout' }] } }),
    201,
  )
  const workerA = ok(await call('/v1/worker-tokens', { token: A, body: { pool: 'pool-x' } }), 201)
  const poolY = ok(await call('/v1/worker-tokens', { token: A, body: { pool: 'pool-y' } }), 201)
  const tester = ok(
    await call('/v1/members', { token: A, body: { email: 'tester@a.example', role: 'tester' } }),
    201,
  )
  const both = ok(
    await call('/v1/members', { token: A, body: { email: 'both@example.com', role: 'viewer' } }),
    201,
  )
  const adminA = ok(await call('/v1/me', { token: A })).user
  const startA = async () =>
    ok(
      await call('/v1/runs', {
        token: A,
        body: { testId: 'checkout', environment: { id: env.id } },
      }),
      201,
    ) as CloudRun
  const worker = (token: string, name = 'w-a') => ({ token, worker: name })
  const at = (id: string, what: string) => '/v1/worker/attempts/' + id + '/' + what
  const claim = async (token: string) =>
    ok(
      await call('/v1/worker/claim', { ...worker(token), body: { runner: 'mellow/0 chromium/1' } }),
    ).job as { attemptId: string } | null

  // Run 1 failed with evidence; run 2 is running on A's worker; run 3 is queued.
  const run1 = await startA()
  const attempt1 = run1.attempts[0].id
  assert.equal((await claim(workerA.token))?.attemptId, attempt1)
  ok(await call(at(attempt1, 'step-started'), { ...worker(workerA.token), method: 'POST' }))
  ok(
    await call(at(attempt1, 'evidence'), { ...worker(workerA.token), method: 'PUT', body: bundle }),
    201,
  )
  ok(
    await call(at(attempt1, 'finish'), {
      ...worker(workerA.token),
      body: { state: 'failed', error: 'Not on the page', result: { steps: [] } },
    }),
  )
  const run2 = await startA()
  const attempt2 = run2.attempts[0].id
  assert.equal((await claim(workerA.token))?.attemptId, attempt2)
  ok(await call(at(attempt2, 'step-started'), { ...worker(workerA.token), method: 'POST' }))
  const run3 = await startA()
  // A keeps reports for its own days and purged a cancelled run.
  ok(
    await call('/v1/retention', {
      token: A,
      method: 'PUT',
      body: { evidenceDays: 7, summaryDays: 30 },
    }),
  )
  const purgedA = await startA()
  ok(await call('/v1/runs/' + purgedA.id + '/cancel', { token: A, body: {} }))
  ok(await call('/v1/purge', { token: A, body: { runIds: [purgedA.id] } }))
  secretIds.add(purgedA.id)
  const tokenA = ok(await call('/v1/tokens', { token: A, body: { name: 'A CI token' } }), 201)
  const ghA = ok(
    await call('/v1/integrations', {
      token: A,
      body: {
        provider: 'github',
        name: 'A GitHub',
        enabled: true,
        config: { owner: 'acme-a', repo: 'web-a', suiteId: suite.id, environmentId: env.id },
      },
    }),
    201,
  )
  const adoA = ok(
    await call('/v1/integrations', {
      token: A,
      body: {
        provider: 'azure_devops',
        name: 'A ADO',
        enabled: true,
        config: {
          organization: 'org-a',
          project: 'proj-a',
          repository: 'repo-a',
          suiteId: suite.id,
          environmentId: env.id,
        },
      },
    }),
    201,
  )
  const manifest = ok(await call(`/v1/runs/${run1.id}/attempts/${attempt1}/evidence`, { token: A }))
  const object = manifest.objects[0] as { name: string; url: string }
  for (const id of [
    projectA,
    env.id,
    suite.id,
    workerA.id,
    poolY.id,
    tester.member.userId,
    tokenA.id,
    ghA.id,
    adoA.id,
  ])
    secretIds.add(id)
  for (const id of [adminA.id, run1.id, run2.id, run3.id, attempt1, attempt2]) secretIds.add(id)
  secretIds.add(run3.attempts[0].id)

  // --- Project B: its owner, a member of both, its own test, run and pool-x worker -------------
  const b = await cloud.project('Tenant B')
  const owner: Who = { token: b.token, name: 'B owner' }
  const added = ok(
    await call('/v1/members', {
      token: owner.token,
      body: { email: 'both@example.com', role: 'admin' },
    }),
  )
  assert.equal(added.member.userId, both.member.userId)
  const bothB = ok(
    await call('/v1/sign-in', {
      body: { email: 'both@example.com', password: both.password, project: b.project.id },
    }),
  )
  const member: Who = { token: bothB.token, name: 'member of A and B' }
  ok(
    await call('/v1/tests/own/versions/1', {
      method: 'PUT',
      token: owner.token,
      body: version('own', 'Own'),
    }),
    201,
  )
  const runB = ok(
    await call('/v1/runs', {
      token: owner.token,
      body: { testId: 'own', target: { baseUrl: 'https://b.example.com' } },
    }),
    201,
  ) as CloudRun
  const attemptB = runB.attempts[0].id
  const workerB = ok(
    await call('/v1/worker-tokens', { token: owner.token, body: { pool: 'pool-x' } }),
    201,
  )
  const bOnly = ok(
    await call('/v1/members', {
      token: owner.token,
      body: { email: 'b-only@example.com', role: 'viewer' },
    }),
    201,
  )
  intruders = [owner.token, member.token, workerB.token]

  const notFound = (r: Res) => assert.equal(r.status, 404, r.text)
  const target = { baseUrl: 'https://b.example.com' }
  /** Bodies that start a run from something of A's; each must be not found. */
  const fromA = [
    { testId: 'checkout', target },
    { suiteId: suite.id, target },
    { testId: 'own', environment: { id: env.id } },
    { testId: 'own', environment: { id: env.id, revision: 1 } },
    { failures: { runId: run1.id } },
    { rerun: { runId: run1.id } },
    { rerun: { runId: run1.id, itemIds: [run1.items[0].id] }, target },
  ]
  /** Worker routes on A's running attempt, with B's pool-x token and A's pool-y token. */
  const onAttempt = (method: string, what: string, body?: unknown) => async () => {
    for (const token of [workerB.token, poolY.token])
      notFound(await call(at(attempt2, what), { ...worker(token), method, body }))
  }

  /** One check per route. `write` checks change B and run after every read check. */
  const checks: Record<string, { write?: true; run: (who: Who) => Promise<void> }> = {
    'GET /health': { run: async () => void ok(await call('/health')) },
    'GET /v1/auth-config': {
      run: async () => {
        const cfg = ok(await call('/v1/auth-config'))
        assert.equal(typeof cfg.allowRegistration, 'boolean')
      },
    },
    'GET /v1/admin/settings': {
      run: async (w) => {
        const cfg = ok(await call('/v1/admin/settings', w))
        assert.equal(typeof cfg.allowRegistration, 'boolean')
      },
    },
    'PUT /v1/admin/settings': {
      write: true,
      run: async (w) => {
        ok(await call('/v1/admin/settings', { ...w, method: 'PUT', body: { allowRegistration: true } }))
      },
    },
    'POST /v1/sign-in': {
      // A user of B only cannot sign in to A, and is not told about it.
      run: async () => {
        const r = await call('/v1/sign-in', {
          body: { email: 'b-only@example.com', password: bOnly.password, project: projectA },
        })
        assert.equal(r.status, 409, r.text)
        assert.ok(!r.text.includes(projectA))
      },
    },
    'POST /v1/sign-up': {
      write: true,
      // Self-registration creates a brand new isolated project, never seeing A.
      run: async () => {
        const r = ok(
          await call('/v1/sign-up', {
            body: {
              name: 'New User',
              email: 'signup@c.example',
              password: 'secure-password-123',
              projectName: 'Tenant C',
            },
          }),
          201,
        )
        assert.notEqual(r.project.id, projectA)
        assert.deepEqual(ok(await call('/v1/tests', { token: r.token })), [])
      },
    },
    'GET /v1/tokens': {
      run: async (w) => {
        const list = ok(await call('/v1/tokens', w)) as { id: string }[]
        assert.ok(!list.some((x) => x.id === tokenA.id))
      },
    },
    'POST /v1/tokens': {
      write: true,
      run: async (w) => {
        const created = ok(await call('/v1/tokens', { ...w, body: { name: 'B token' } }), 201)
        assert.equal(ok(await call('/v1/project', { token: created.token })).id, b.project.id)
      },
    },
    'DELETE /v1/tokens/:id': {
      run: async (w) => notFound(await call('/v1/tokens/' + tokenA.id, { ...w, method: 'DELETE' })),
    },
    'DELETE /v1/suites/:id': {
      run: async (w) => notFound(await call('/v1/suites/' + suite.id, { ...w, method: 'DELETE' })),
    },
    'GET /v1/integrations': {
      run: async (w) => assert.deepEqual(ok(await call('/v1/integrations', w)), []),
    },
    'GET /v1/integrations/:id': {
      run: async (w) => notFound(await call('/v1/integrations/' + ghA.id, w)),
    },
    'POST /v1/integrations': {
      write: true,
      run: async (w) => {
        // Cannot point a B integration at A's suite or environment.
        notFound(
          await call('/v1/integrations', {
            ...w,
            body: {
              provider: 'github',
              name: 'Bad target',
              config: { owner: 'b', repo: 'b', suiteId: suite.id },
            },
          }),
        )
        notFound(
          await call('/v1/integrations', {
            ...w,
            body: {
              provider: 'github',
              name: 'Bad env',
              config: { owner: 'b', repo: 'b', environmentId: env.id },
            },
          }),
        )
        ok(
          await call('/v1/integrations', {
            ...w,
            body: {
              provider: 'github',
              name: 'B GitHub',
              config: { owner: 'acme-b', repo: 'web-b' },
            },
          }),
          201,
        )
      },
    },
    'PUT /v1/integrations/:id': {
      run: async (w) =>
        notFound(
          await call('/v1/integrations/' + ghA.id, {
            ...w,
            method: 'PUT',
            body: {
              provider: 'github',
              name: 'Hijack',
              config: { owner: 'b', repo: 'b' },
            },
          }),
        ),
    },
    'DELETE /v1/integrations/:id': {
      run: async (w) =>
        notFound(await call('/v1/integrations/' + ghA.id, { ...w, method: 'DELETE' })),
    },
    'POST /v1/integrations/:id/rotate-secret': {
      run: async (w) =>
        notFound(await call('/v1/integrations/' + ghA.id + '/rotate-secret', { ...w, body: {} })),
    },
    'POST /v1/integrations/:id/test': {
      run: async (w) =>
        notFound(await call('/v1/integrations/' + ghA.id + '/test', { ...w, body: {} })),
    },
    'POST /v1/integrations/:id/trigger': {
      run: async (w) =>
        notFound(await call('/v1/integrations/' + ghA.id + '/trigger', { ...w, body: {} })),
    },
    'GET /v1/integrations/:id/deliveries': {
      run: async (w) => notFound(await call('/v1/integrations/' + ghA.id + '/deliveries', w)),
    },
    'GET /v1/integrations/:id/pipeline': {
      run: async (w) => notFound(await call('/v1/integrations/' + ghA.id + '/pipeline', w)),
    },
    'POST /webhooks/github/:id': {
      run: async () => {
        // Unauthenticated webhook without A's secret is rejected with 401.
        const r = await call('/webhooks/github/' + ghA.id, { body: { zen: 'hi' } })
        assert.equal(r.status, 401, r.text)
      },
    },
    'POST /webhooks/azure-devops/:id': {
      run: async () => {
        const r = await call('/webhooks/azure-devops/' + adoA.id, {
          body: { eventType: 'git.push' },
        })
        assert.equal(r.status, 401, r.text)
      },
    },
    'GET /v1/project': {
      run: async (w) => assert.equal(ok(await call('/v1/project', w)).id, b.project.id),
    },
    'GET /v1/me': {
      run: async (w) => assert.equal(ok(await call('/v1/me', w)).project.id, b.project.id),
    },
    'POST /v1/me/password': {
      write: true,
      // Changes the caller's own password only, whatever else the body names.
      run: async () => {
        const signIn = await call('/v1/sign-in', {
          body: { email: 'b-only@example.com', password: bOnly.password },
        })
        ok(
          await call('/v1/me/password', {
            token: ok(signIn).token,
            body: {
              current: bOnly.password,
              password: 'a-new-password-1',
              userId: tester.member.userId,
            },
          }),
        )
        bOnly.password = 'a-new-password-1'
        ok(
          await call('/v1/sign-in', {
            body: { email: 'tester@a.example', password: tester.password },
          }),
        )
      },
    },
    'POST /v1/sign-out': {
      write: true,
      run: async () => {
        const s = ok(
          await call('/v1/sign-in', {
            body: { email: 'b-only@example.com', password: bOnly.password },
          }),
        )
        ok(await call('/v1/sign-out', { token: s.token, method: 'POST' }))
        ok(await call('/v1/project', { token: A }))
      },
    },
    'GET /v1/members': { run: async (w) => void ok(await call('/v1/members', w)) },
    'POST /v1/members': {
      write: true,
      // Roles are per project: adding A's tester to B as admin leaves them a tester in A.
      run: async (w) => {
        secretIds.delete(tester.member.userId) // now a member of B too
        ok(await call('/v1/members', { ...w, body: { email: 'tester@a.example', role: 'admin' } }))
      },
    },
    'PUT /v1/members/:userId': {
      run: async (w) =>
        notFound(
          await call('/v1/members/' + tester.member.userId, {
            ...w,
            method: 'PUT',
            body: { role: 'viewer' },
          }),
        ),
    },
    'DELETE /v1/members/:userId': {
      run: async (w) =>
        notFound(await call('/v1/members/' + tester.member.userId, { ...w, method: 'DELETE' })),
    },
    'GET /v1/tests': {
      run: async (w) =>
        assert.deepEqual(
          ok(await call('/v1/tests', w)).map((x: { id: string }) => x.id),
          ['own'],
        ),
    },
    'DELETE /v1/tests/:id': {
      run: async (w) => notFound(await call('/v1/tests/checkout', { ...w, method: 'DELETE' })),
    },
    'GET /v1/tests/:id/versions': {
      run: async (w) => notFound(await call('/v1/tests/checkout/versions', w)),
    },
    'GET /v1/tests/:id/versions/:n': {
      run: async (w) => notFound(await call('/v1/tests/checkout/versions/1', w)),
    },
    'PUT /v1/tests/:id/versions/:n': {
      write: true,
      // Test IDs are per project: B publishing "checkout" creates B's own test.
      run: async (w) => {
        const r = await call('/v1/tests/checkout/versions/1', {
          ...w,
          method: 'PUT',
          body: version('checkout', 'B checkout'),
        })
        assert.ok([200, 201].includes(r.status), r.text)
      },
    },
    'GET /v1/suites': { run: async (w) => assert.deepEqual(ok(await call('/v1/suites', w)), []) },
    'GET /v1/suites/:id': { run: async (w) => notFound(await call('/v1/suites/' + suite.id, w)) },
    'POST /v1/suites': {
      // A suite of B cannot include A's test: refused exactly like a test that does not exist.
      run: async (w) => {
        const theirs = await call('/v1/suites', {
          ...w,
          body: { name: 'Theirs', tests: [{ test: 'checkout' }] },
        })
        const none = await call('/v1/suites', {
          ...w,
          body: { name: 'None', tests: [{ test: 'no-such-test' }] },
        })
        assert.notEqual(theirs.status, 201, theirs.text)
        assert.deepEqual([theirs.status, theirs.body], [none.status, none.body])
      },
    },
    'PUT /v1/suites/:id': {
      run: async (w) =>
        notFound(
          await call('/v1/suites/' + suite.id, {
            ...w,
            method: 'PUT',
            body: { name: 'Mine', tests: [] },
          }),
        ),
    },
    'GET /v1/environments': {
      run: async (w) => assert.deepEqual(ok(await call('/v1/environments', w)), []),
    },
    'POST /v1/environments': {
      write: true,
      run: async (w) => {
        const r = await call('/v1/environments', {
          ...w,
          body: {
            name: 'Staging',
            baseUrl: 'https://b.example.com',
            workerPool: 'pool-x',
          },
        })
        assert.equal(r.status, 201, r.text)
      },
    },
    'GET /v1/environments/:id': {
      run: async (w) => notFound(await call('/v1/environments/' + env.id, w)),
    },
    'PUT /v1/environments/:id': {
      run: async (w) =>
        notFound(
          await call('/v1/environments/' + env.id, {
            ...w,
            method: 'PUT',
            body: { name: 'Taken', baseUrl: 'https://b.example.com' },
          }),
        ),
    },
    'DELETE /v1/environments/:id': {
      run: async (w) =>
        notFound(await call('/v1/environments/' + env.id, { ...w, method: 'DELETE' })),
    },
    'GET /v1/environments/:id/revisions': {
      run: async (w) => notFound(await call('/v1/environments/' + env.id + '/revisions', w)),
    },
    'GET /v1/environments/:id/resolved': {
      run: async (w) => {
        notFound(await call('/v1/environments/' + env.id + '/resolved', w))
        notFound(await call('/v1/environments/' + env.id + '/resolved?revision=1', w))
      },
    },
    'POST /v1/runs/preview': {
      run: async (w) => {
        for (const body of fromA) notFound(await call('/v1/runs/preview', { ...w, body }))
      },
    },
    'POST /v1/runs': {
      run: async (w) => {
        for (const body of fromA) notFound(await call('/v1/runs', { ...w, body }))
      },
    },
    'GET /v1/runs': {
      run: async (w) =>
        assert.deepEqual(
          ok(await call('/v1/runs', w)).map((r: { id: string }) => r.id),
          [runB.id],
        ),
    },
    'GET /v1/runs/:id': { run: async (w) => notFound(await call('/v1/runs/' + run1.id, w)) },
    'POST /v1/runs/:id/cancel': {
      run: async (w) => {
        notFound(await call('/v1/runs/' + run3.id + '/cancel', { ...w, body: {} }))
        // Items of A cannot be cancelled through a run of B either.
        const r = await call('/v1/runs/' + runB.id + '/cancel', {
          ...w,
          body: { itemIds: [run3.items[0].id] },
        })
        assert.equal(r.status, 400, r.text)
      },
    },
    'GET /v1/runs/:id/events': {
      run: async (w) => notFound(await call('/v1/runs/' + run2.id + '/events', w)),
    },
    'GET /v1/runs/:runId/attempts/:attemptId/evidence': {
      run: async (w) => {
        notFound(await call(`/v1/runs/${run1.id}/attempts/${attempt1}/evidence`, w))
        notFound(await call(`/v1/runs/${runB.id}/attempts/${attempt1}/evidence`, w))
      },
    },
    'GET /v1/runs/:runId/attempts/:attemptId/evidence/*': {
      run: async (w) =>
        notFound(await call(`/v1/runs/${run1.id}/attempts/${attempt1}/evidence/${object.name}`, w)),
    },
    'GET /v1/compare': {
      run: async (w) => {
        notFound(await call(`/v1/compare?a=${attempt1}&b=${attempt2}`, w))
        notFound(await call(`/v1/compare?a=${attemptB}&b=${attempt1}`, w))
      },
    },
    'GET /v1/compare/attempts': {
      run: async (w) => notFound(await call('/v1/compare/attempts?testId=checkout', w)),
    },
    'GET /v1/worker-tokens': {
      run: async (w) => {
        const ids = ok(await call('/v1/worker-tokens', w)).map((x: { id: string }) => x.id)
        assert.ok(ids.includes(workerB.id))
      },
    },
    'POST /v1/worker-tokens': {
      write: true,
      run: async (w) =>
        void ok(await call('/v1/worker-tokens', { ...w, body: { pool: 'pool-x' } }), 201),
    },
    'DELETE /v1/worker-tokens/:id': {
      run: async (w) =>
        notFound(await call('/v1/worker-tokens/' + workerA.id, { ...w, method: 'DELETE' })),
    },
    'GET /v1/retention': {
      run: async (w) => {
        const r = ok(await call('/v1/retention', w))
        assert.deepEqual([r.evidenceDays, r.summaryDays], [14, 90])
      },
    },
    'PUT /v1/retention': {
      write: true,
      run: async (w) =>
        void ok(
          await call('/v1/retention', {
            ...w,
            method: 'PUT',
            body: { evidenceDays: 1, summaryDays: 1 },
          }),
        ),
    },
    'POST /v1/purge': {
      // All or nothing: with one of A's runs, B's own run is not purged either.
      run: async (w) => {
        notFound(await call('/v1/purge', { ...w, body: { runIds: [run1.id] } }))
        notFound(await call('/v1/purge', { ...w, body: { runIds: [runB.id, run1.id] } }))
        ok(await call('/v1/runs/' + runB.id, w))
      },
    },
    'GET /v1/purges': {
      run: async (w) => assert.deepEqual(ok(await call('/v1/purges', w)), []),
    },
    // Signed evidence links name one object of one attempt in one project.
    'GET /evidence/*': {
      run: async () => {
        assert.equal((await fetch(object.url)).status, 200)
        const swap = (from: string, to: string) => object.url.replace(from, to)
        for (const url of [
          swap(projectA, b.project.id),
          swap(`runs/${run1.id}/attempts/${attempt1}`, `runs/${runB.id}/attempts/${attemptB}`),
          swap(attempt1, attempt2),
          object.url.replace(/signature=[^&]+/, 'signature=' + 'A'.repeat(43)),
          object.url.split('?')[0],
        ])
          assert.equal((await fetch(url)).status, 403, url)
      },
    },
    // The worker API: B's pool-x token and A's pool-y token reach nothing of A's pool-x.
    'GET /v1/worker': {
      run: async () => {
        for (const path of ['/v1/worker', '/v1/worker/']) {
          assert.equal(ok(await call(path, worker(workerB.token))).project, b.project.id)
          assert.equal(ok(await call(path, worker(poolY.token))).pool, 'pool-y')
        }
      },
    },
    'POST /v1/worker/claim': {
      run: async () => {
        assert.equal(await claim(workerB.token), null)
        assert.equal(await claim(poolY.token), null)
      },
    },
    'POST /v1/worker/attempts/:id/heartbeat': { run: onAttempt('POST', 'heartbeat') },
    'POST /v1/worker/attempts/:id/step-started': { run: onAttempt('POST', 'step-started') },
    'POST /v1/worker/attempts/:id/progress': {
      run: onAttempt('POST', 'progress', { steps: [{ step: 's1', status: 'failed' }] }),
    },
    'POST /v1/worker/attempts/:id/fingerprints': {
      run: onAttempt('POST', 'fingerprints', { password: 'f'.repeat(64) }),
    },
    'POST /v1/worker/attempts/:id/finish': {
      run: onAttempt('POST', 'finish', { state: 'passed', result: { steps: [] } }),
    },
    'POST /v1/worker/attempts/:id/interrupt': { run: onAttempt('POST', 'interrupt', {}) },
    'GET /v1/worker/attempts/:id/cancel': { run: onAttempt('GET', 'cancel') },
    'GET /v1/worker/attempts/:id/test': { run: onAttempt('GET', 'test') },
    'GET /v1/worker/attempts/:id/revision': { run: onAttempt('GET', 'revision') },
    'PUT /v1/worker/attempts/:id/evidence': { run: onAttempt('PUT', 'evidence', bundle) },
    'POST /v1/worker/states': {
      run: async () => {
        for (const token of [workerB.token, poolY.token])
          assert.deepEqual(
            ok(
              await call('/v1/worker/states', {
                ...worker(token),
                body: { attemptIds: [attempt1, attempt2] },
              }),
            ),
            { states: {} },
          )
      },
    },
  }

  await t.test('every route has an isolation check', () => {
    const routes = routesOf(cloud.app)
    assert.ok(routes.length > 40, routes.join('\n'))
    assert.deepEqual(
      routes.filter((r) => !(r in checks)),
      [],
      'Add a cross-project check for each new route to tests/isolation.test.ts',
    )
    assert.deepEqual(
      Object.keys(checks).filter((c) => !routes.includes(c)),
      [],
      'Checks for routes that no longer exist',
    )
  })

  const reads = Object.entries(checks).filter(([, c]) => !c.write)
  const writes = Object.entries(checks).filter(([, c]) => c.write)
  for (const who of [owner, member])
    await t.test('another project sees and changes nothing of A: ' + who.name, async (s) => {
      for (const [route, c] of reads) await s.test(route, () => c.run(who))
    })
  await t.test('writes of another project stay in that project', async (s) => {
    for (const [route, c] of writes) await s.test(route, () => c.run(owner))
  })

  await t.test('tokens only work on their own API', async () => {
    assert.equal((await call('/v1/worker/', worker(A))).status, 401)
    assert.equal((await call('/v1/project', { token: workerA.token })).status, 401)
    assert.equal((await call('/v1/runs', { token: workerB.token })).status, 401)
  })

  await t.test('project A is unchanged and its worker still holds its attempt', async () => {
    assert.equal(ok(await call('/v1/environments/' + env.id, { token: A })).revision, 1)
    assert.equal(ok(await call('/v1/suites/' + suite.id, { token: A })).name, 'Smoke')
    assert.equal(ok(await call('/v1/tests/checkout/versions/1', { token: A })).name, 'Checkout')
    assert.equal(ok(await call('/v1/retention', { token: A })).evidenceDays, 7)
    assert.equal(ok(await call('/v1/runs/' + run1.id, { token: A })).id, run1.id)
    assert.equal(ok(await call('/v1/purges', { token: A }))[0].runIds[0], purgedA.id)
    const members = ok(await call('/v1/members', { token: A }))
    assert.equal(
      members.find((m: { userId: string }) => m.userId === tester.member.userId).role,
      'tester',
    )
    assert.ok(
      ok(await call('/v1/worker-tokens', { token: A })).every(
        (x: { revoked: unknown }) => x.revoked === null,
      ),
    )
    const states = (id: string) =>
      call('/v1/runs/' + id, { token: A }).then((r) =>
        ok(r).attempts.map((a: { state: string }) => a.state),
      )
    assert.deepEqual([await states(run2.id), await states(run3.id)], [['running'], ['queued']])
    assert.deepEqual(
      ok(await call(at(attempt2, 'heartbeat'), { ...worker(workerA.token), method: 'POST' })),
      {
        held: true,
        cancelRequested: false,
      },
    )
    assert.equal(
      ok(await call(`/v1/runs/${run2.id}/attempts/${attempt2}/evidence`, { token: A })).detailed,
      false,
    )
    // The queued job was there to claim all along, for A's pool-x workers only.
    ok(
      await call(at(attempt2, 'finish'), {
        ...worker(workerA.token),
        body: { state: 'passed', result: { steps: [] } },
      }),
    )
    assert.equal((await claim(workerA.token))?.attemptId, run3.attempts[0].id)
  })
})
