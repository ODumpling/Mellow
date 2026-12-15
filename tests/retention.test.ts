import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { applyRetention } from '../cloud/retention.ts'
import { fsStore, signer, type ObjectStore } from '../cloud/storage.ts'
import { bootCloud } from '../cloud/testing.ts'
import { memoryStore } from '../server/cloud.ts'
import { start as startLocal } from '../server/index.ts'
import { SCHEMA_VERSION, createStep } from '../src/definition.ts'
import { stepLinkHash, type CloudRun } from '../src/cloud.ts'

// Retention and purge (#28): per-project settings, the scheduled job (driven here with its clock,
// `now`, instead of waiting days), purging selected runs and deleted tests' reports.

const day = 24 * 60 * 60 * 1000
const steps = [
  createStep({ action: 'Open', target: '.', value: '' }),
  createStep({ action: 'Check visible', target: { by: 'text', value: 'Hello' }, value: '' }),
]
const version = (id: string) => ({
  schema: SCHEMA_VERSION,
  name: 'Test ' + id,
  steps,
  test: id,
  number: 1,
  summary: 'First',
  created: Date.now(),
  revision: 1,
})
const bundle = (fill: number) => {
  const bytes = Buffer.alloc(16, fill)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  return {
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
    rawBytes: 16,
    objects: [
      {
        name: 'images/' + sha256 + '.jpg',
        kind: 'image',
        steps: [steps[1].id],
        body: bytes.toString('base64'),
        raw: 16,
        sha256,
      },
    ],
  }
}

async function setup(t: { after(fn: () => unknown): void }, options: { store?: ObjectStore } = {}) {
  // The scheduled job is driven by hand with a clock; the hourly timer is off.
  const cloud = await bootCloud({ evidence: { retentionEveryMs: 0 }, ...options })
  t.after(() => cloud.close())
  const ok = async (r: Promise<{ status: number; body: any }>, status = 200): Promise<any> => {
    const res = await r
    assert.equal(res.status, status, JSON.stringify(res.body))
    return res.body
  }
  /** A project with a test, an environment on its own pool and that pool's worker token. */
  async function project(token: string, tests = ['checkout']) {
    for (const id of tests)
      await ok(
        cloud.call('/v1/tests/' + id + '/versions/1', { method: 'PUT', token, body: version(id) }),
        201,
      )
    const env = await ok(
      cloud.call('/v1/environments', {
        token,
        body: { name: 'Staging', baseUrl: 'https://shop.example.com', workerPool: 'p' },
      }),
      201,
    )
    const worker = await ok(cloud.call('/v1/worker-tokens', { token, body: { pool: 'p' } }), 201)
    const call = async (path: string, body?: unknown, method = 'POST') => {
      const res = await fetch(cloud.url + '/v1/worker' + path, {
        method,
        headers: {
          authorization: 'Bearer ' + worker.token,
          'mellow-worker': 'w',
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      assert.ok(res.ok, path + ' ' + res.status + ' ' + (await res.clone().text()))
      return res.json()
    }
    /** Start a run of `testId`; with `finish`, a worker fails it and uploads evidence. */
    async function run(testId = tests[0], finish = true): Promise<CloudRun> {
      const r: CloudRun = await ok(
        cloud.call('/v1/runs', { token, body: { testId, environment: { id: env.id } } }),
        201,
      )
      const attempt = r.attempts[0].id
      const { job } = await call('/claim', { runner: 'mellow/0 chromium/1' })
      assert.equal(job.attemptId, attempt)
      await call('/attempts/' + attempt + '/step-started')
      if (!finish) return r
      await call('/attempts/' + attempt + '/evidence', bundle(r.id.charCodeAt(0)), 'PUT')
      await call('/attempts/' + attempt + '/finish', {
        state: 'failed',
        error: 'Hello is not visible',
        result: { steps: [{ step: steps[1].id, status: 'failed' }] },
      })
      return r
    }
    return {
      token,
      env,
      run,
      worker: worker.token as string,
      finish: (attempt: string) =>
        call('/attempts/' + attempt + '/finish', { state: 'passed', result: { steps: [] } }),
    }
  }
  const evidence = (token: string, r: CloudRun) =>
    cloud.call(`/v1/runs/${r.id}/attempts/${r.attempts[0].id}/evidence`, { token })
  const stored = async (projectId: string, r: CloudRun, name: string) =>
    cloud.store.get(`projects/${projectId}/runs/${r.id}/attempts/${r.attempts[0].id}/${name}`)
  const retain = (days: number) =>
    applyRetention(
      cloud.db,
      cloud.store,
      { evidenceDays: 14, summaryDays: 90 },
      new Date(Date.now() + days * day),
    )
  return { cloud, ok, project, evidence, stored, retain }
}

/** A member of the default project with `role`, signed in. */
async function member(cloud: Awaited<ReturnType<typeof bootCloud>>, email: string, role: string) {
  const added = await cloud.call('/v1/members', { body: { email, role } })
  assert.equal(added.status, 201, JSON.stringify(added.body))
  const s = await cloud.call('/v1/sign-in', {
    token: '',
    body: { email, password: added.body.password },
  })
  return s.body.token as string
}

test('projects keep 14 days of detail and 90 of summaries unless an admin changes it', async (t) => {
  const { cloud, ok } = await setup(t)
  const viewer = await member(cloud, 'viewer@example.com', 'viewer')
  const tester = await member(cloud, 'tester@example.com', 'tester')
  const defaults = { evidenceDays: 14, summaryDays: 90 }
  assert.deepEqual(await ok(cloud.call('/v1/retention', { token: viewer })), {
    ...defaults,
    project: { evidenceDays: null, summaryDays: null },
    defaults,
  })
  const change = (token: string, body: unknown) =>
    cloud.call('/v1/retention', { token, method: 'PUT', body })
  for (const token of [viewer, tester])
    assert.equal((await change(token, { evidenceDays: 7, summaryDays: 30 })).status, 403)
  const saved = await ok(change(cloud.token, { evidenceDays: 7, summaryDays: 30 }))
  assert.deepEqual([saved.evidenceDays, saved.summaryDays], [7, 30])
  assert.equal((await ok(cloud.call('/v1/retention', { token: viewer }))).evidenceDays, 7)

  // Detail never outlives its summary; days are whole and bounded.
  for (const body of [
    { evidenceDays: 31, summaryDays: 30 },
    { evidenceDays: null, summaryDays: 10 },
    { evidenceDays: 0, summaryDays: 30 },
    { evidenceDays: 1.5, summaryDays: 30 },
    { evidenceDays: 7, summaryDays: 4000 },
    { evidenceDays: 7 },
  ])
    assert.equal((await change(cloud.token, body)).status, 400, JSON.stringify(body))
  assert.equal((await ok(cloud.call('/v1/retention'))).summaryDays, 30)

  // Null follows the default again; another project is unaffected throughout.
  const other = await cloud.project('Other')
  assert.equal((await ok(cloud.call('/v1/retention', { token: other.token }))).evidenceDays, 14)
  const reset = await ok(change(cloud.token, { evidenceDays: null, summaryDays: null }))
  assert.deepEqual([reset.evidenceDays, reset.summaryDays], [14, 90])
})

test('the scheduled job expires evidence and then summaries by each project’s settings', async (t) => {
  const { cloud, ok, project, evidence, stored, retain } = await setup(t)
  const a = await project(cloud.token)
  const other = await cloud.project('Other')
  const b = await project(other.token)
  await ok(
    cloud.call('/v1/retention', { method: 'PUT', body: { evidenceDays: 7, summaryDays: 30 } }),
  )
  const runA = await a.run()
  const runB = await b.run()
  const image = (await evidence(a.token, runA)).body.objects[0].name as string
  const imageB = (await evidence(b.token, runB)).body.objects[0].name as string
  // A run still executing is never removed, however old.
  const running = await a.run('checkout', false)

  assert.deepEqual(await retain(6), { expired: 0, runs: 0, tests: 0 })
  assert.ok(await stored(cloud.projectId, runA, image))

  // Day 8: A's detail (7 days) expires; B's (default 14) stays.
  assert.deepEqual(await retain(8), { expired: 1, runs: 0, tests: 0 })
  const expired = (await evidence(a.token, runA)).body
  assert.equal(expired.detailed, false)
  assert.ok(expired.expired)
  assert.deepEqual(expired.objects, [])
  assert.equal(expired.summary.steps[0].status, 'failed')
  assert.equal(await stored(cloud.projectId, runA, image), undefined)
  assert.equal((await evidence(b.token, runB)).body.detailed, true)

  assert.deepEqual(await retain(15), { expired: 1, runs: 0, tests: 0 })
  assert.equal(await stored(other.project.id, runB, imageB), undefined)
  assert.equal((await cloud.call('/v1/runs/' + runA.id)).status, 200)

  // Day 31: A's summaries (30 days) go, except the running one; B's (default 90) stay.
  assert.deepEqual(await retain(31), { expired: 0, runs: 1, tests: 0 })
  assert.equal((await cloud.call('/v1/runs/' + runA.id)).status, 404)
  assert.equal((await evidence(a.token, runA)).status, 404)
  assert.equal((await cloud.call('/v1/runs/' + running.id)).status, 200)
  assert.equal((await cloud.call('/v1/runs/' + runB.id, { token: other.token })).status, 200)

  await a.finish(running.attempts[0].id)
  assert.deepEqual(await retain(31), { expired: 0, runs: 1, tests: 0 })
  assert.deepEqual(await retain(91), { expired: 0, runs: 1, tests: 0 })
  assert.deepEqual(await ok(cloud.call('/v1/runs', { token: other.token })), [])
  // Tests and versions are not reports: they stay.
  assert.equal((await ok(cloud.call('/v1/tests'))).length, 1)
})

test('a deleted test leaves suites and future runs; its reports follow retention', async (t) => {
  const { cloud, ok, project, evidence, retain } = await setup(t)
  const a = await project(cloud.token, ['checkout', 'search'])
  const viewer = await member(cloud, 'viewer@example.com', 'viewer')
  const suite = await ok(
    cloud.call('/v1/suites', {
      body: { name: 'Smoke', tests: [{ test: 'checkout' }, { test: 'search' }] },
    }),
    201,
  )
  const old = await a.run('checkout')

  assert.equal(
    (await cloud.call('/v1/tests/checkout', { method: 'DELETE', token: viewer })).status,
    403,
  )
  assert.deepEqual(await ok(cloud.call('/v1/tests/checkout', { method: 'DELETE' })), {
    deleted: true,
  })
  assert.equal((await cloud.call('/v1/tests/checkout', { method: 'DELETE' })).status, 404)
  assert.deepEqual(
    (await ok(cloud.call('/v1/tests'))).map((x: { id: string }) => x.id),
    ['search'],
  )
  assert.equal((await cloud.call('/v1/tests/checkout/versions')).status, 404)
  assert.equal((await cloud.call('/v1/tests/checkout/versions/1')).status, 404)
  assert.deepEqual((await ok(cloud.call('/v1/suites/' + suite.id))).tests, [{ test: 'search' }])
  const readd = await cloud.call('/v1/suites/' + suite.id, {
    method: 'PUT',
    body: { name: 'Smoke', tests: [{ test: 'checkout' }] },
  })
  assert.deepEqual([readd.status, readd.body.message], [400, 'Unknown test or version'])

  // Never run again: not directly, not as a failure or a rerun.
  const start = (body: object) =>
    cloud.call('/v1/runs', { body: { ...body, environment: { id: a.env.id } } })
  assert.equal((await start({ testId: 'checkout' })).status, 404)
  for (const body of [{ failures: { runId: old.id } }, { rerun: { runId: old.id } }]) {
    const r = await cloud.call('/v1/runs', { body })
    assert.deepEqual(
      [r.status, r.body.message],
      [400, '“Test checkout” was deleted and cannot run again'],
    )
  }

  // Its report stays, with evidence, until retention removes it.
  const report = await ok(cloud.call('/v1/runs/' + old.id))
  assert.equal(report.items[0].name, 'Test checkout')
  assert.equal(report.items[0].steps.length, 2)
  assert.equal((await evidence(cloud.token, old)).body.detailed, true)
  assert.deepEqual(await retain(15), { expired: 1, runs: 0, tests: 0 })
  assert.equal((await ok(cloud.call('/v1/runs/' + old.id))).items[0].name, 'Test checkout')
  // Once its last report is gone, the test and its versions go too.
  assert.deepEqual(await retain(91), { expired: 0, runs: 1, tests: 1 })
  const [gone] = await cloud.db.query('SELECT 1 FROM versions WHERE test_id = $1', ['checkout'])
  assert.equal(gone, undefined)
})

test('publishing a deleted test restores it', async (t) => {
  const { cloud, ok, project } = await setup(t)
  await project(cloud.token)
  await ok(cloud.call('/v1/tests/checkout', { method: 'DELETE' }))
  // A retried upload of an existing version (a sync retry) leaves it deleted.
  await ok(
    cloud.call('/v1/tests/checkout/versions/1', { method: 'PUT', body: version('checkout') }),
  )
  assert.equal((await ok(cloud.call('/v1/tests'))).length, 0)
  const v2 = { ...version('checkout'), number: 2, base: 1, summary: 'Second', revision: 2 }
  await ok(cloud.call('/v1/tests/checkout/versions/2', { method: 'PUT', body: v2 }), 201)
  assert.equal((await ok(cloud.call('/v1/tests'))).length, 1)
})

test('admins purge selected runs at once, and only those', async (t) => {
  const { cloud, ok, project, evidence, stored } = await setup(t)
  const a = await project(cloud.token)
  const tester = await member(cloud, 'tester@example.com', 'tester')
  const other = await cloud.project('Other')
  const b = await project(other.token)
  const [secret, kept, runB] = [await a.run(), await a.run(), await b.run()]
  const image = (await evidence(a.token, secret)).body.objects[0].name as string
  const rerun = await ok(cloud.call('/v1/runs', { body: { rerun: { runId: secret.id } } }), 201)
  const purge = (runIds: string[], token = cloud.token) =>
    cloud.call('/v1/purge', { token, body: { runIds } })

  assert.equal((await purge([secret.id], tester)).status, 403)
  assert.equal((await cloud.call('/v1/purges', { token: tester })).status, 403)
  // All or nothing: another project's run, an unknown one or one still queued purge nothing.
  assert.equal((await purge([secret.id, runB.id])).status, 404)
  assert.equal((await purge([secret.id, '00000000-0000-4000-8000-000000000000'])).status, 404)
  const busy = await purge([secret.id, rerun.id])
  assert.deepEqual(
    [busy.status, busy.body.message],
    [409, 'Cancel or wait for running tests before purging their run'],
  )
  assert.equal((await cloud.call('/v1/runs/' + secret.id)).status, 200)
  assert.ok(await stored(cloud.projectId, secret, image))

  // Purged regardless of age: summary, evidence manifest and objects.
  assert.deepEqual((await ok(purge([secret.id]))).purged, { runs: 1, attempts: 1, objects: 1 })
  assert.equal((await cloud.call('/v1/runs/' + secret.id)).status, 404)
  assert.equal((await evidence(a.token, secret)).status, 404)
  assert.equal(await stored(cloud.projectId, secret, image), undefined)
  const [rows] = await cloud.db.query<{ n: number }>(
    `SELECT (SELECT count(*) FROM attempts WHERE run_id = $1)
 + (SELECT count(*) FROM evidence_bundles WHERE run_id = $1)
 + (SELECT count(*) FROM run_items WHERE run_id = $1) AS n`,
    [secret.id],
  )
  assert.equal(Number(rows.n), 0)
  // Everything else stays; the rerun keeps its own records and loses only the link.
  assert.equal((await evidence(a.token, kept)).body.detailed, true)
  assert.equal((await evidence(b.token, runB)).body.detailed, true)
  assert.equal((await ok(cloud.call('/v1/runs/' + rerun.id))).sourceRunId, null)

  const [log] = await ok(cloud.call('/v1/purges'))
  assert.deepEqual(
    [log.user, log.runIds, log.attempts, log.objects],
    ['Project owner', [secret.id], 1, 1],
  )
  assert.deepEqual(await ok(cloud.call('/v1/purges', { token: other.token })), [])
})

test('evidence uploaded while a purge deletes objects is refused and deleted', async (t) => {
  // A worker that lost its lease can still upload its interrupted attempt's evidence. Here the
  // upload lands just after the purge listed the run's objects, while it deletes them.
  const dir = mkdtempSync(join(tmpdir(), 'mellow-purge-race-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const inner = fsStore(dir, signer('purge-race-signing-key'))
  let duringDelete: (() => Promise<void>) | undefined
  const store: ObjectStore = {
    ...inner,
    async delete(keys) {
      const hook = duringDelete
      duringDelete = undefined
      await hook?.()
      return inner.delete(keys)
    },
  }
  const { cloud, ok, project, stored } = await setup(t, { store })
  const a = await project(cloud.token)
  const r = await a.run(undefined, false)
  const attempt = r.attempts[0].id
  await a.finish(attempt)
  const upload = bundle(7)
  let status = 0
  duringDelete = async () => {
    const res = await fetch(cloud.url + '/v1/worker/attempts/' + attempt + '/evidence', {
      method: 'PUT',
      headers: {
        authorization: 'Bearer ' + a.worker,
        'mellow-worker': 'w',
        'content-type': 'application/json',
      },
      body: JSON.stringify(upload),
    })
    status = res.status
  }

  const purged = await ok(cloud.call('/v1/purge', { body: { runIds: [r.id] } }))
  assert.deepEqual(purged.purged, { runs: 1, attempts: 1, objects: 0 })
  // Nothing is left in storage: the upload was refused (the run is being purged) and deleted
  // what it wrote, instead of committing a manifest the purge then dropped with the run.
  assert.equal(await stored(cloud.projectId, r, upload.objects[0].name), undefined)
  assert.equal(status, 410)
})

test('admins set retention and purge runs in the desktop app; testers delete tests', async (t) => {
  const { cloud, ok, project } = await setup(t)
  const a = await project(cloud.token, ['checkout', 'search'])
  const [secret, kept] = [await a.run('checkout'), await a.run('search')]
  const tester = await member(cloud, 'tester@example.com', 'tester')
  const dir = mkdtempSync(join(tmpdir(), 'mellow-retention-'))
  const local = await startLocal(0, dir, { credentials: memoryStore() })
  const browser = await chromium.launch()
  t.after(async () => {
    await browser.close()
    await local.app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const connect = (token: string) =>
    fetch(local.origin + '/api/cloud', {
      method: 'POST',
      headers: { 'x-mellow': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ url: cloud.url, token }),
    }).then((r) => assert.equal(r.status, 200))
  await connect(cloud.token)
  const p = await browser.newPage()
  p.setDefaultTimeout(7500)
  const errors: string[] = []
  p.on('pageerror', (e) => errors.push(e.message))
  await p.goto(local.origin + '/')
  await p.getByRole('button', { name: 'Cloud', exact: true }).click()

  await p.getByText('Detailed evidence is kept 14 days, run summaries 90 days').waitFor()
  await p.getByLabel('Detailed evidence days').fill('7')
  await p.getByLabel('Summary days').fill('30')
  await p.getByRole('button', { name: 'Save retention' }).click()
  await p.getByText('Detailed evidence is kept 7 days, run summaries 30 days').waitFor()
  assert.equal((await ok(cloud.call('/v1/retention'))).project.summaryDays, 30)

  // Purging asks once more, then removes only the selected run.
  const purge = p.getByRole('group', { name: 'Purge sensitive runs' })
  await purge.getByRole('checkbox').nth(1).check() // newest first: the older run, `secret`
  await purge.getByRole('button', { name: 'Purge selected' }).click()
  await purge.getByRole('button', { name: 'Purge 1 run permanently' }).click()
  await p.getByText('Purged 1 run (1 attempt, 1 evidence file)').waitFor()
  await p.getByLabel('Purge log').getByText('1 run purged by Project owner').waitFor()
  assert.equal((await cloud.call('/v1/runs/' + secret.id)).status, 404)
  assert.equal((await cloud.call('/v1/runs/' + kept.id)).status, 200)

  // A tester sees the policy but not the admin controls, and deletes a test in the cloud.
  await connect(tester)
  await p.reload()
  await p.getByRole('button', { name: 'Cloud', exact: true }).click()
  await p.getByText('Detailed evidence is kept 7 days, run summaries 30 days').waitFor()
  assert.equal(await p.getByRole('button', { name: 'Save retention' }).count(), 0)
  assert.equal(await p.getByRole('group', { name: 'Purge sensitive runs' }).count(), 0)
  await p.getByRole('button', { name: 'Delete in the cloud' }).first().click()
  await p.getByText('Deleted “Test checkout” in the cloud.').waitFor()
  assert.deepEqual(
    (await ok(cloud.call('/v1/tests'))).map((x: { id: string }) => x.id),
    ['search'],
  )
  assert.deepEqual(errors, [])
})

test('a shared step link marks its step in a report whose evidence expired', async (t) => {
  const { cloud, project, evidence, retain } = await setup(t)
  const r = await (await project(cloud.token)).run()
  assert.deepEqual(await retain(15), { expired: 1, runs: 0, tests: 0 })
  assert.equal((await evidence(cloud.token, r)).body.detailed, false)
  const dir = mkdtempSync(join(tmpdir(), 'mellow-retention-'))
  const local = await startLocal(0, dir, { credentials: memoryStore() })
  const browser = await chromium.launch()
  t.after(async () => {
    await browser.close()
    await local.app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const connected = await fetch(local.origin + '/api/cloud', {
    method: 'POST',
    headers: { 'x-mellow': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ url: cloud.url, token: cloud.token }),
  })
  assert.equal(connected.status, 200)
  const p = await browser.newPage()
  p.setDefaultTimeout(7500)
  const errors: string[] = []
  p.on('pageerror', (e) => errors.push(e.message))
  const link = stepLinkHash({ runId: r.id, attemptId: r.attempts[0].id, stepId: steps[0].id })
  await p.goto(local.origin + '/' + link)
  const report = p.getByLabel('Attempt report')
  await report.getByText(/Detailed evidence expired/).waitFor()
  const current = report.locator('[aria-current="step"]')
  await current.getByText(/1\. Open/).waitFor()
  assert.equal(await current.count(), 1)
  assert.deepEqual(errors, [])
})
