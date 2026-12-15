import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { start } from '../server/index.ts'
import { timeouts } from '../server/engine.ts'
import { createStep, SCHEMA_VERSION } from '../src/definition.ts'
import type { CaseTable, Dataset } from '../src/caseTypes.ts'
import type { Run } from '../src/model.ts'

const roles = ['Admin', 'Viewer', 'Analyst', 'Finance']
const dataset: Dataset = {
  id: 'roles',
  name: 'Roles',
  revision: 0,
  columns: [
    { id: 'account', name: 'Account', type: 'reference' },
    { id: 'date', name: 'Date', type: 'date' },
    { id: 'pin', name: 'PIN', type: 'integer' },
  ],
  rows: roles.map((label) => ({
    id: label,
    label,
    cells: { account: { value: label }, date: { value: 'Tomorrow' }, pin: { value: '897456' } },
  })),
}
const css = (value: string) => ({ by: 'css' as const, value })
const login = createStep({ action: 'Fill', target: css('#user'), value: '' })
const date = createStep({ action: 'Fill', target: css('#date'), value: '' })
const pin = createStep({ action: 'Fill', target: css('#pin'), value: '' })
const ready = createStep({ action: 'Check visible', target: css('#ready'), value: '' })
const visible = createStep({ action: 'Check visible', target: css('#billing'), value: '' })
const absent = createStep({ action: 'Check count', target: css('#billing'), value: '0' })
const cases: CaseTable = {
  dataset,
  bindings: {
    [login.id]: { columnId: 'account' },
    [date.id]: { columnId: 'date' },
    [pin.id]: { columnId: 'pin' },
  },
  splits: [
    {
      id: 'menu',
      name: 'Billing',
      paths: [
        { id: 'yes', name: 'Visible', stepIds: [visible.id] },
        { id: 'no', name: 'Absent', stepIds: [absent.id] },
      ],
    },
  ],
  assignments: {
    Admin: { menu: 'yes' },
    Finance: { menu: 'yes' },
    Analyst: { menu: 'no' },
    Viewer: { menu: 'no' },
  },
}
const definition = {
  schema: SCHEMA_VERSION,
  name: 'Role menu',
  cases,
  steps: [
    createStep({ action: 'Open', target: '.', value: '' }),
    login,
    date,
    pin,
    ready,
    visible,
    absent,
  ],
}

async function workspace(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'mellow-local-cases-'))
  const { origin, app } = await start(0, dir)
  t.after(async () => {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const api = async (path: string, body?: unknown, status = 200) => {
    const response = await fetch(origin + '/api/' + path, {
      method: body ? (path.startsWith('datasets/') ? 'PUT' : 'POST') : 'GET',
      headers: { 'x-mellow': '1', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    const data = (await response.json()) as any
    assert.equal(response.status, status, JSON.stringify(data))
    return data
  }
  const until = async (id: string, paused = false) => {
    for (let i = 0; i < 300; i++) {
      const run: Run = await api('runs/' + id)
      if (
        !['Queued', 'Running', 'Paused'].includes(run.status) ||
        (paused && run.status === 'Paused')
      )
        return run
      await delay(100)
    }
    assert.fail('Run timed out')
  }
  return { api, until }
}

test('local lists reject stale writes and invalid revisions without overwriting a test', async (t) => {
  const { api } = await workspace(t)
  const saved = await api('tests', definition)
  const key = 'datasets/' + saved.id
  const first = await api(key, { ...dataset, id: saved.id })
  assert.equal(first.revision, 1)
  await api(key, { ...dataset, id: saved.id }, 409)
  const next = await api(key, { ...first, name: 'Updated' })
  assert.equal(next.revision, 2)
  await api(key, first, 409)
  await api(key, dataset, 400)
  assert.deepEqual(await api('datasets'), [next])
  assert.equal(
    (await api('state')).tests.find((x: { id: string }) => x.id === saved.id).name,
    definition.name,
  )
})

test('case groups preflight atomically, isolate sessions, retain evidence and retry one row', async (t) => {
  timeouts.step = 1000
  const { api, until } = await workspace(t)
  const site = createServer((_, res) =>
    res.writeHead(200, { 'content-type': 'text/html' }).end(`
<input id=user><input id=date><input id=pin type=password>
<script>
const fresh=!localStorage.used
localStorage.used='yes'
user.oninput=()=>{
 if(fresh && Intl.DateTimeFormat().resolvedOptions().timeZone==='Asia/Tokyo' && user.value!=='broken'){
   document.body.insertAdjacentHTML('beforeend','<b id=ready>Ready</b>')
   if(user.value!=='private-Analyst')document.body.insertAdjacentHTML('beforeend','<b id=billing>Billing</b>')
 }
}
</script>`),
  )
  await new Promise<void>((done) => site.listen(0, '127.0.0.1', done))
  t.after(() => {
    site.close()
  })
  const variables = Object.fromEntries(roles.map((r) => [r, 'private-' + r]))
  const env = await api('envs', {
    name: 'Tokyo',
    url: 'http://127.0.0.1:' + (site.address() as { port: number }).port + '/',
    timeZone: 'Asia/Tokyo',
    variables,
  })
  const saved = await api('tests', definition)
  await api('tests/' + saved.id + '/publish', {
    version: saved.version,
    summary: 'Initial role checks',
  })
  const body = { test: saved.id, env: env.id }
  assert.match((await api('runs', { ...body, env: 'demo' }, 400)).message, /Analyst/)
  await api('runs', { ...body, breakpoints: [ready.id] }, 400)
  await api('risks', { ...body, through: ready.id }, 400)
  await api('runs', { ...body, caseIds: ['missing'] }, 400)
  assert.equal((await api('state')).runs.length, 0)
  const first: Run = await api('runs', body)
  assert.equal(first.groupSize, 4)
  assert.doesNotMatch(JSON.stringify(first), /897456|private-/)
  const group: Run[] = (await api('state')).runs.filter((r: Run) => r.groupId === first.groupId)
  assert.equal(group.length, 4)
  assert.equal(new Set(group.map((r) => r.caseInfo!.at)).size, 1)
  const reports = await Promise.all(group.map((r) => until(r.id)))
  for (const r of reports) {
    assert.equal(r.test.cases, undefined)
    assert.equal(
      r.status,
      r.caseInfo!.id === 'Viewer' ? 'Failed' : 'Passed',
      JSON.stringify(r.frames),
    )
    assert.equal(r.caseInfo!.timeZone, 'Asia/Tokyo')
    assert.doesNotMatch(JSON.stringify(r), /897456|private-/)
    assert.equal(r.frames.length, 6)
  }
  const viewer = reports.find((r) => r.caseInfo!.id === 'Viewer')!
  assert.equal(viewer.frames.at(-1)?.step, absent.id)
  assert.deepEqual(viewer.caseInfo!.paths, ['Absent'])
  await api('runs', { parent: viewer.id, caseIds: ['Admin'] }, 400)
  // Redacted Fill values must come from the original published row, even after draft edits.
  await api('tests', {
    ...saved,
    cases: { ...cases, dataset: { ...dataset, rows: dataset.rows.slice(0, 1) } },
  })
  const retry = await until((await api('runs', { parent: viewer.id })).id)
  assert.equal(retry.groupSize, 1)
  assert.equal(retry.status, 'Failed')
  assert.deepEqual(retry.caseInfo, viewer.caseInfo)
  assert.match(retry.caseInfo!.inputs.Date, /^\d{4}-\d{2}-\d{2}$/)
  const refreshed = await until((await api('runs', { parent: first.id, refreshDates: true })).id)
  assert.ok(refreshed.caseInfo!.at > first.caseInfo!.at)
  assert.equal(refreshed.status, 'Passed')
  assert.equal(refreshed.caseInfo!.id, first.caseInfo!.id)
  assert.equal(
    refreshed.caseInfo!.inputs.Date,
    refreshed.test.steps.find((s) => s.id === date.id)?.value,
  )
  await api('envs', { ...env, variables: { ...variables, Viewer: 'broken' } })
  const debug = await api('runs', { ...body, caseIds: ['Viewer'], breakpoints: [ready.id] })
  assert.equal((await until(debug.id, true)).status, 'Paused')
  const waiting = await api('runs', body)
  const pending: Run[] = (await api('state')).runs.filter((r: Run) => r.groupId === waiting.groupId)
  assert.equal(pending.length, 4)
  await Promise.all(pending.map((r) => api('runs/' + r.id + '/stop', {})))
  for (const r of pending) assert.equal((await until(r.id)).status, 'Cancelled')
  await api('runs/' + debug.id + '/resume', {})
  const broken = await until(debug.id)
  assert.equal(broken.status, 'Failed')
  assert.equal(broken.frames.at(-1)?.step, ready.id)
})

test('oversized selections leave the queue empty', async (t) => {
  const { api } = await workspace(t)
  const rows = Array.from({ length: 101 }, (_, i) => ({
    id: 'r' + i,
    label: 'Case ' + i,
    cells: {},
  }))
  const saved = await api('tests', {
    ...definition,
    steps: definition.steps.slice(0, 1),
    cases: { dataset: { ...dataset, rows }, assignments: {}, bindings: {}, splits: [] },
  })
  assert.match((await api('runs', { test: saved.id, env: 'demo' }, 400)).message, /Queue full/)
  assert.deepEqual((await api('state')).runs, [])
})
