import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { timeouts } from '../server/engine.ts'
import { bootCloud } from '../cloud/testing.ts'
import { dbBackend } from '../cloud/dbbackend.ts'
import { startWorker } from '../cloud/worker.ts'
import { SCHEMA_VERSION, type Definition } from '../src/definition.ts'
import { expandCases } from '../src/cases.ts'
import type { CloudRun } from '../src/cloud.ts'

function roles(): Definition {
  const target = { by: 'label' as const, value: 'Name' }
  return {
    schema: SCHEMA_VERSION,
    name: 'Billing',
    steps: [
      { id: 'open', action: 'Open', target: '.', value: '' },
      { id: 'account', action: 'Fill', target, value: '' },
      { id: 'active', action: 'Check value', target, value: '' },
      { id: 'date', action: 'Fill', target: { by: 'label', value: 'Booking' }, value: '' },
      { id: 'ready', action: 'Check visible', target: { by: 'text', value: 'Ready' }, value: '' },
      {
        id: 'visible',
        action: 'Check visible',
        target: { by: 'text', value: 'Billing' },
        value: '',
      },
      { id: 'absent', action: 'Check count', target: { by: 'text', value: 'Billing' }, value: '0' },
    ],
    cases: {
      dataset: {
        id: 'roles',
        revision: 1,
        name: 'Roles',
        columns: [
          { id: 'name', type: 'reference', name: 'User' },
          { id: 'day', type: 'date', name: 'Date' },
        ],
        rows: ['admin', 'viewer', 'analyst', 'finance'].map((id) => ({
          id,
          label: id,
          cells: { name: { value: id }, day: { value: 'Today' } },
        })),
      },
      bindings: {
        account: { columnId: 'name' },
        active: { columnId: 'name' },
        date: { columnId: 'day' },
      },
      splits: [
        {
          id: 'billing',
          name: 'Billing',
          paths: [
            { id: 'yes', name: 'Visible', stepIds: ['visible'] },
            { id: 'no', name: 'Absent', stepIds: ['absent'] },
          ],
        },
      ],
      assignments: {
        admin: { billing: 'yes' },
        viewer: { billing: 'no' },
        analyst: { billing: 'no' },
        finance: { billing: 'yes' },
      },
    },
  }
}
const variables = {
  admin: 'example-one',
  viewer: 'example-two',
  analyst: 'example-three',
  finance: 'example-four',
}
const publish = (definition: Definition, number = 1) => ({
  method: 'PUT',
  body: {
    ...definition,
    test: 'roles',
    number,
    revision: number,
    created: Date.now(),
    summary: 'Roles',
  },
})
const version = '/v1/tests/roles/versions/'
const baseUrl = 'https://example.org'
test('ordinary schema 3 uploads remain runnable and environment revisions pin the case time zone', async (t) => {
  const cloud = await bootCloud()
  t.after(() => cloud.close())
  const { call } = cloud
  const legacy = publish(roles())
  delete legacy.body.cases
  const ordinary = { ...legacy.body, schema: 3, steps: legacy.body.steps.slice(0, 1) }
  assert.equal((await call(version + 1, { method: 'PUT', body: ordinary })).status, 201)
  assert.equal((await call(version + 2, publish(roles(), 2))).status, 201)
  const plain = await call('/v1/runs/preview', {
    body: { testId: 'roles', version: 1, target: { baseUrl } },
  })
  assert.equal(plain.body.items.length, 1)
  assert.equal('caseInfo' in plain.body.items[0], false)
  const settings = { name: 'QA', baseUrl, secrets: { viewer: 'env:VIEWER_USER' } }
  const env = await call('/v1/environments', { body: settings })
  const id = env.body.id
  const updated = await call('/v1/environments/' + id, {
    method: 'PUT',
    body: { ...settings, timeZone: 'Australia/Sydney' },
  })
  assert.equal(updated.body.revision, 2)
  const preview = async (revision?: number) =>
    (
      await call('/v1/runs/preview', {
        body: { testId: 'roles', caseIds: ['viewer'], environment: { id, revision } },
      })
    ).body
  assert.equal((await preview(1)).items[0].caseInfo.timeZone, 'UTC')
  const current = await preview()
  assert.equal(current.items[0].caseInfo.timeZone, 'Australia/Sydney')
  assert.equal(current.items[0].caseInfo.inputs.User, '{{viewer}}')
})

test('cloud validates before queueing and freezes selected cases through retries, cancellation and reruns', async (t) => {
  const cloud = await bootCloud()
  t.after(() => cloud.close())
  const { call, queue } = cloud
  const definition = roles()
  const invalid = roles()
  delete invalid.cases!.assignments.admin
  assert.equal((await call(version + 1, publish(invalid))).status, 400)
  assert.equal((await call(version + 1, publish(definition))).status, 201)
  const missing = await call('/v1/runs', {
    body: { testId: 'roles', target: { baseUrl, variables: { admin: variables.admin } } },
  })
  assert.equal(missing.status, 400)
  assert.match(JSON.stringify(missing.body), /viewer/)
  assert.deepEqual((await call('/v1/runs')).body, [])
  const target = {
    baseUrl,
    timeZone: 'Pacific/Kiritimati',
    variables: { viewer: variables.viewer, admin: variables.admin },
  }
  const scope = { testId: 'roles', caseIds: ['admin', 'viewer'], target }
  assert.equal(
    (
      await call('/v1/runs/preview', {
        body: { ...scope, target: { ...target, timeZone: 'Invalid/Zone' } },
      })
    ).status,
    400,
  )
  assert.equal(
    (await call('/v1/runs', { body: { ...scope, caseIds: ['viewer', 'viewer'] } })).status,
    400,
  )
  const preview = await call('/v1/runs/preview', { body: scope })
  assert.equal(preview.status, 200, JSON.stringify(preview.body))
  assert.equal(preview.body.items.length, 2)
  const run: CloudRun = (await call('/v1/runs', { body: scope })).body
  assert.equal(run.total, 2)
  const [admin, viewer] = run.items
  assert.equal(viewer.caseInfo!.at, admin.caseInfo!.at)
  assert.deepEqual(viewer.caseInfo!.paths, ['Absent'])
  assert.equal(viewer.caseInfo!.timeZone, target.timeZone)
  assert.ok(!JSON.stringify(run).includes(variables.viewer))
  const local = expandCases(definition, {
    ids: ['viewer'],
    at: viewer.caseInfo!.at,
    timeZone: target.timeZone,
  })[0]
  assert.deepEqual(viewer.caseInfo, JSON.parse(JSON.stringify(local.caseInfo)))
  await call('/v1/runs/' + run.id + '/cancel', { body: { itemIds: [admin.id] } })
  const first = await queue.claim('worker', 'runner')
  assert.equal(first?.caseInfo?.id, 'viewer')
  await queue.interrupt(first!, 'worker')
  const retry = await queue.claim('worker', 'runner')
  assert.equal(retry?.itemId, viewer.id)
  assert.deepEqual(retry?.caseInfo, viewer.caseInfo)
  assert.deepEqual((await dbBackend(cloud).loadTest(retry!))?.steps, local.test.steps)
  await queue.finish(retry!, 'worker', 'failed')
  const failed: CloudRun = (await call('/v1/runs', { body: { failures: { runId: run.id } } })).body
  assert.equal(failed.total, 1)
  assert.deepEqual(failed.items[0].caseInfo, viewer.caseInfo)
  assert.equal(failed.items[0].sourceAttemptId, retry!.attemptId)
  const evidence = await call('/v1/runs/' + run.id + '/attempts/' + retry!.attemptId + '/evidence')
  assert.deepEqual(evidence.body.caseInfo, viewer.caseInfo)
  const rerun = { runId: run.id, itemIds: [viewer.id] }
  const today = await call('/v1/runs', {
    body: {
      rerun: { ...rerun, today: true },
      target: { ...target, timeZone: 'Pacific/Pago_Pago' },
    },
  })
  assert.equal(today.status, 201)
  assert.notEqual(today.body.items[0].caseInfo.inputs.Date, viewer.caseInfo!.inputs.Date)
  const compare = (id: string) => call('/v1/compare?a=' + retry!.attemptId + '&b=' + id)
  const result = await compare(today.body.items[0].attempts[0].id)
  assert.ok(result.body.changes.some((c: { input: string }) => c.input === 'caseInput'))
  assert.deepEqual(result.body.a.caseInfo, viewer.caseInfo)
  assert.equal((await compare(admin.attempts[0].id)).status, 400)
  const choices = await call('/v1/compare/attempts?testId=roles&caseId=viewer')
  assert.equal(choices.body.length, 4)
  const next = roles()
  next.cases!.dataset.rows.reverse()
  next.cases!.dataset.rows.find((r) => r.id === 'viewer')!.label = 'Reader'
  assert.equal((await call(version + 2, publish(next, 2))).status, 201)
  const latest = () =>
    call('/v1/runs/preview', { body: { rerun: { ...rerun, version: 'latest' } } })
  assert.equal((await latest()).body.items[0].caseInfo.label, 'Reader')
  const all = await call('/v1/runs/preview', {
    body: { rerun: { runId: run.id, version: 'latest' } },
  })
  assert.deepEqual(
    all.body.items.map((item: { caseInfo: { id: string } }) => item.caseInfo.id),
    ['admin', 'viewer'],
  )
  next.cases!.dataset.rows = next.cases!.dataset.rows.filter((r) => r.id !== 'viewer')
  delete next.cases!.assignments.viewer
  assert.equal((await call(version + 3, publish(next, 3))).status, 201)
  assert.match(JSON.stringify((await latest()).body), /viewer no longer exists/)
  assert.deepEqual(
    (await call('/v1/runs', { body: { rerun } })).body.items[0].caseInfo,
    viewer.caseInfo,
  )
})

test('a published suite runs four isolated cases and reports only unexpected visibility', async (t) => {
  timeouts.step = 1000
  const cloud = await bootCloud()
  const server = createServer((_, res) =>
    res.writeHead(200, { 'content-type': 'text/html' }).end(`
 <label>Name<input oninput="if(this.value==='example-three')document.querySelector('p').remove()"></label>
 <label>Booking<input></label>
 <p>Billing</p><strong>Ready</strong>
 <script>if(localStorage.used || Intl.DateTimeFormat().resolvedOptions().timeZone!=='Europe/London') document.body.innerHTML='wrong context';localStorage.used='1'</script>`),
  )
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const root = mkdtempSync(join(tmpdir(), 'mellow-cloud-cases-'))
  const worker = startWorker({ backend: dbBackend(cloud), root, pollMs: 30 })
  t.after(async () => {
    await worker.stop()
    await cloud.close()
    server.close()
    rmSync(root, { recursive: true, force: true })
  })
  const { call } = cloud
  const env = await call('/v1/environments', {
    body: {
      name: 'QA',
      baseUrl: 'http://127.0.0.1:' + (server.address() as { port: number }).port,
      timeZone: 'Europe/London',
      variables,
    },
  })
  assert.equal(env.body.timeZone, 'Europe/London')
  await call(version + 1, publish(roles()))
  const suite = await call('/v1/suites', {
    body: { name: 'Access', tests: [{ test: 'roles', version: 1 }] },
  })
  const body = { suiteId: suite.body.id, environment: { id: env.body.id } }
  const preview = await call('/v1/runs/preview', { body })
  assert.equal(preview.body.items.length, 4)
  let run: CloudRun = (await call('/v1/runs', { body })).body
  for (let i = 0; i < 300 && ['queued', 'running'].includes(run.status); i++) {
    await new Promise((resolve) => setTimeout(resolve, 60))
    run = (await call('/v1/runs/' + run.id)).body
  }
  assert.equal(run.total, 4)
  const attempt = run.items[1].attempts[0]
  const evidence = await call('/v1/runs/' + run.id + '/attempts/' + attempt.id + '/evidence')
  assert.equal(evidence.body.caseInfo.id, 'viewer')
  assert.ok(!JSON.stringify([run, evidence.body]).includes(variables.viewer))
  assert.deepEqual(
    run.items.map((i) => [i.caseInfo?.id, i.status]),
    [
      ['admin', 'passed'],
      ['viewer', 'failed'],
      ['analyst', 'passed'],
      ['finance', 'passed'],
    ],
  )
})
