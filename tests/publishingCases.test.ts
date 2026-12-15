import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { chromium } from 'playwright'
import { bootCloud } from '../cloud/testing.ts'
import { memoryStore } from '../server/cloud.ts'
import { start } from '../server/index.ts'
import { SCHEMA_VERSION, type Definition, type Test } from '../src/definition.ts'
import { diffTests, sameDefinition } from '../src/publishing.ts'
import { environmentInput } from '../src/cloud.ts'
import { expandCases } from '../src/cases.ts'

function roles(): Definition {
  const target = { by: 'text' as const, value: 'Billing' }
  return {
    schema: SCHEMA_VERSION,
    name: 'Billing',
    steps: [
      { id: 'login', action: 'Fill', target: { by: 'label', value: 'User' }, value: '' },
      { id: 'date', action: 'Fill', target: { by: 'label', value: 'Date' }, value: '' },
      { id: 'ready', action: 'Check visible', target: { by: 'text', value: 'Ready' }, value: '' },
      { id: 'yes', action: 'Check visible', target, value: '' },
      { id: 'no', action: 'Check count', target, value: '0' },
    ],
    cases: {
      dataset: {
        id: 'roles',
        revision: 7,
        name: 'Roles',
        columns: [
          { id: 'account', name: 'Account', type: 'reference' },
          { id: 'day', name: 'Day', type: 'date' },
          { id: 'n', name: 'Count', type: 'integer', min: '0' },
        ],
        rows: ['Viewer', 'Admin'].map((label) => ({
          id: label,
          label,
          cells: {
            day: { value: 'Today' },
            account: { value: label + '_user' },
            n: { value: '0' },
          },
        })),
      },
      bindings: {
        date: { columnId: 'day' },
        login: { columnId: 'account' },
        no: { columnId: 'n' },
      },
      splits: [
        {
          id: 'menu',
          name: 'Menu',
          paths: [
            { id: 'visible', name: 'Visible', stepIds: ['yes'] },
            { id: 'absent', name: 'Absent', stepIds: ['no'] },
          ],
        },
      ],
      assignments: { Viewer: { menu: 'absent' }, Admin: { menu: 'visible' } },
    },
  }
}

test('case version comparisons use stable identities and ignore JSONB key order', () => {
  const a = roles(),
    b = roles()
  const c = b.cases!
  c.bindings = { date: { columnId: 'day' }, no: c.bindings.no, login: c.bindings.login }
  assert.ok(sameDefinition(a, b))
  assert.deepEqual(diffTests(a, b).cases, [])
  c.dataset.rows[0].label = 'Reader'
  c.dataset.rows[0].cells.n.value = '1'
  c.dataset.columns[2].min = '1'
  c.bindings.no.format = 'number'
  c.included = ['Viewer']
  c.splits[0].paths[0].name = 'Present'
  c.assignments.Viewer.menu = 'visible'
  assert.equal(sameDefinition(a, b), false)
  const diff = diffTests(a, b)
  assert.equal(diff.changed, 0)
  const keys = diff.cases.map((change) => change.key)
  for (const key of [
    'row/Viewer',
    'cell/Viewer/n',
    'column/n',
    'binding/no',
    'scope',
    'path/menu/visible',
    'assignment/Viewer/menu',
  ])
    assert.ok(keys.includes(key), key)
  c.dataset.columns.pop()
  assert.match(diffTests(a, b).cases.find((x) => x.key === 'binding/no')!.after!, /Missing column/)
})

test('cloud environment revisions accept named time zones and old snapshots', () => {
  const env = { name: 'Live', baseUrl: 'https://example.org' }
  assert.equal(environmentInput.parse(env).timeZone, undefined)
  assert.equal(
    environmentInput.parse({ ...env, timeZone: 'Europe/London' }).timeZone,
    'Europe/London',
  )
  for (const timeZone of ['Bad/Zone', '+02:00', ''])
    assert.equal(environmentInput.safeParse({ ...env, timeZone }).success, false)
})

test('publish, duplicate and sync immutable case versions including removal', async (t) => {
  const cloud = await bootCloud()
  t.after(() => cloud.close())
  async function workspace() {
    const dir = mkdtempSync(join(tmpdir(), 'mellow-case-publish-'))
    const { app, origin } = await start(0, dir, { credentials: memoryStore() })
    t.after(async () => {
      await app.close()
      rmSync(dir, { recursive: true, force: true })
    })
    const api = async (path: string, payload?: object, status = 200) => {
      const result = await app.inject({
        url: '/api/' + path,
        method: payload ? 'POST' : 'GET',
        headers: { 'x-mellow': '1', host: new URL(origin).host },
        payload,
      })
      assert.equal(result.statusCode, status, result.body)
      return result.json()
    }
    await api('cloud', { url: cloud.url, token: cloud.token })
    return { api, origin }
  }
  const { api: a, origin } = await workspace(),
    { api: b } = await workspace()
  const def = roles()
  const invalid = structuredClone(def)
  delete invalid.cases!.assignments.Viewer
  const draft: Test = await a('tests', invalid)
  const path = 'tests/' + draft.id + '/'
  const rejection = await a(
    path + 'publish',
    { summary: 'Incomplete', version: draft.version },
    400,
  )
  assert.match(rejection.message, /Viewer/)
  assert.deepEqual(await a(path + 'versions'), [])
  const valid = await a('tests', { ...draft, ...def })
  const first = await a(path + 'publish', { summary: 'Roles', version: valid.version })
  assert.equal(first.cloud.status, 'uploaded')
  for (const route of ['duplicate', 'copy']) {
    const copy: Test = await a(path + route, def)
    assert.notEqual(copy.id, draft.id)
    assert.equal(copy.published, undefined)
    assert.deepEqual(copy.cases!.dataset, def.cases!.dataset)
    assert.ok(copy.steps.every((s) => !def.steps.some((old) => old.id === s.id)))
    assert.deepEqual(
      expandCases(copy).map((x) => x.test.steps.map((s) => s.action)),
      [
        ['Fill', 'Fill', 'Check visible', 'Check count'],
        ['Fill', 'Fill', 'Check visible', 'Check visible'],
      ],
    )
  }
  assert.deepEqual(await a('cloud/push', { test: draft.id }), { uploaded: 0, exists: 1 })
  const pull = (number: number) => b('cloud/pull', { test: draft.id, number })
  assert.deepEqual((await pull(1)).test.cases, def.cases)
  await t.test(
    'the cloud UI previews one case and matches its rerun and comparison by ID',
    async () => {
      await a('cloud/environments', {
        name: 'Pacific',
        baseUrl: 'https://example.org',
        timeZone: 'Pacific/Kiritimati',
        variables: { Viewer_user: 'sensitive-example' },
      })
      const browser = await chromium.launch()
      try {
        const page = await browser.newPage()
        page.setDefaultTimeout(8000)
        await page.goto(origin)
        const button = (name: string) => page.getByRole('button', { name, exact: true })
        await button('Cloud').click()
        await page.getByRole('combobox', { name: /^Test/ }).first().selectOption(draft.id)
        await page.getByRole('checkbox', { name: 'Admin' }).uncheck()
        const preview = page.getByLabel('Run preview')
        await preview.getByText('Expected Absent').waitFor()
        assert.match(await preview.innerText(), /Pacific\/Kiritimati/)
        assert.doesNotMatch(await preview.innerText(), /sensitive-example|Admin/)
        await button('Start run').click()
        await page.getByText('Partial coverage · Billing · 1 of 2 included cases').waitFor()
        await button('Cancel run').click()
        await button('Report').click()
        await page.getByLabel('Attempt report').getByText('Expected Absent').waitFor()
        const choices = page.waitForResponse((r) => r.url().includes('compare/attempts?'))
        await button('Compare').click()
        assert.equal(new URL((await choices).url()).searchParams.get('caseId'), 'Viewer')
        await button('Rerun').click()
        await button('Rerun original').waitFor()
        const next = page.waitForRequest(
          (r) => r.url().endsWith('/runs/preview') && r.postDataJSON().rerun?.today,
        )
        await page.getByRole('checkbox', { name: /today/ }).check()
        assert.equal((await next).postDataJSON().rerun.version, 'original')
      } finally {
        await browser.close()
      }
    },
  )
  const ordinary = await a('tests', { ...first.test, cases: undefined })
  await a(path + 'publish', { summary: 'One execution', version: ordinary.version, base: 1 })
  assert.equal((await pull(2)).test.cases, undefined)
  const edited = await a('tests', { ...ordinary, cases: def.cases })
  assert.equal((await a(path + 'revert', { version: edited.version })).cases, undefined)
  assert.deepEqual((await b(path + 'versions/1')).cases, def.cases)
  assert.equal((await b(path + 'versions/2')).cases, undefined)
})
