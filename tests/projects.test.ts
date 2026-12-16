import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { chromium } from 'playwright'
import { start } from '../server/index.ts'
import type { Test } from '../src/definition.ts'
import type { Env, Project } from '../src/model.ts'

type Server = Awaited<ReturnType<typeof start>>

function client(server: () => Server) {
  const call = async (path: string, body?: unknown, method = body ? 'POST' : 'GET') => {
    const r = await fetch(server().origin + '/api/' + path, {
      method,
      headers: { 'x-mellow': '1', ...(body ? { 'content-type': 'application/json' } : {}) },
      body: JSON.stringify(body),
    })
    return { status: r.status, body: (await r.json()) as any }
  }
  const api = async (path: string, body?: unknown, method?: string) => {
    const r = await call(path, body, method)
    assert.equal(r.status, 200, JSON.stringify(r.body))
    return r.body
  }
  return { call, api }
}

test('projects keep tests, environments, suites, runs and datasets apart', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mellow-projects-'))
  let server = await start(0, dir, { headless: true })
  t.after(async () => {
    await server.app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const { call, api } = client(() => server)
  const names = (items: { name: string }[]) => items.map((i) => i.name).sort()

  const first = await api('state')
  // A new workspace's default project holds only the demo, and is named for it.
  assert.equal(first.project.name, 'Demo project')
  assert.deepEqual(names(first.projects), ['Demo project'])
  const demoTests = names(first.tests)
  assert.ok(demoTests.length > 0)
  assert.ok(first.envs.some((e: Env) => e.id === 'demo'))
  const demoTest = first.tests.find((x: Test) => x.name === 'Demo · Add a notebook to the basket')!

  // A run started in the default project finishes there after switching away.
  const run = await api('runs', { test: demoTest.id, env: 'fixed' })

  const google: { project: Project; projects: Project[] } = await api('projects', {
    name: ' google.com ',
  })
  assert.equal(google.project.name, 'google.com')
  let state = await api('state')
  assert.equal(state.project.id, google.project.id)
  assert.deepEqual([state.tests, state.envs, state.suites, state.runs], [[], [], [], []])
  assert.equal((await call('runs/' + run.id)).status, 400, 'another project’s run is not found')

  const env: Env = await api('envs', { name: 'Google', url: 'https://www.google.com/' })
  const search: Test = await api('tests', {
    name: 'Search',
    steps: [{ action: 'Open', target: '.', value: '' }],
  })
  await api('tests/' + search.id + '/publish', { summary: 'First', version: search.version })
  await api('suites', { name: 'Smoke', tests: [search.id] })
  await api('library', { search: 'search' })
  const list = {
    id: 'sites',
    name: 'Sites',
    revision: 0,
    columns: [{ id: 'host', name: 'Host', type: 'text' }],
    rows: [{ id: 'one', label: 'One', cells: { host: { value: 'google.com' } } }],
  }
  await api('datasets/sites', list, 'PUT')
  state = await api('state')
  assert.deepEqual(names(state.tests), ['Search'])
  assert.deepEqual(names(state.envs), ['Google'])
  assert.deepEqual(names(state.suites), ['Smoke'])

  // Names are unique, ignoring case.
  assert.match((await call('projects', { name: 'GOOGLE.COM' })).body.message, /already exists/)
  const yahoo = await api('projects', { name: 'yahoo.com' })
  state = await api('state')
  assert.equal(state.project.name, 'yahoo.com')
  assert.deepEqual([state.tests, state.envs, state.suites], [[], [], []])
  assert.deepEqual(await api('datasets'), [])
  assert.equal((await api('library')).search, '')
  // Items of another project can be neither read nor changed from here.
  assert.equal((await call('tests/' + search.id + '/versions')).status, 400)
  assert.equal((await call('tests/' + search.id + '/rename', { name: 'Stolen' })).status, 400)
  assert.equal((await call('env/' + env.id, undefined, 'DELETE')).status, 400)
  assert.equal(
    (await call('tests', { ...search, name: 'Overwritten' })).status,
    400,
    'saving a draft with another project’s test ID',
  )
  assert.equal((await call('datasets/sites', list, 'PUT')).status, 409)
  assert.equal((await call('runs', { test: search.id, env: env.id })).status, 400)

  await api('projects/current', { id: google.project.id })
  state = await api('state')
  assert.deepEqual(names(state.tests), ['Search'])
  assert.equal(state.tests[0].name, 'Search')
  assert.equal((await api('library')).search, 'search')
  assert.deepEqual(
    (await api('datasets')).map((d: { id: string }) => d.id),
    ['sites'],
  )

  await api('projects/current', { id: 'default' })
  for (let i = 0; i < 100; i++) {
    const { status } = await api('runs/' + run.id + '/index')
    if (!['Queued', 'Running', 'Paused'].includes(status)) break
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  state = await api('state')
  assert.deepEqual(names(state.tests), demoTests)
  assert.deepEqual(
    state.runs.map((r: { id: string; status: string }) => [r.id, r.status]),
    [[run.id, 'Passed']],
  )

  // Rename, and delete a project with everything in it.
  await api('projects/' + yahoo.project.id + '/rename', { name: 'Yahoo' })
  await api('projects/current', { id: yahoo.project.id })
  await api('datasets/yahoo-list', { ...list, id: 'yahoo-list' }, 'PUT')
  const deleted = await api('projects/' + yahoo.project.id + '/delete', {})
  assert.equal(deleted.project.id, 'default', 'deleting the open project opens another')
  assert.deepEqual(names(deleted.projects), ['Demo project', 'google.com'])

  // A project that holds tests, versions, environments, suites, runs and data sets.
  // A run paused at a breakpoint keeps its project from being deleted until it stops.
  await api('projects/current', { id: google.project.id })
  const local: Env = await api('envs', { name: 'Local', url: server.origin + '/fixed/' })
  const paused = await api('runs', {
    test: search.id,
    env: local.id,
    breakpoints: [search.steps[0].id],
  })
  const status = async () => (await api('runs/' + paused.id + '/index')).status
  for (let i = 0; i < 100 && (await status()) !== 'Paused'; i++)
    await new Promise((resolve) => setTimeout(resolve, 150))
  assert.match(
    (await call('projects/' + google.project.id + '/delete', {})).body.message,
    /Stop this project’s runs/,
  )
  await api('runs/' + paused.id + '/stop', {})
  for (let i = 0; i < 100 && ['Queued', 'Running', 'Paused'].includes(await status()); i++)
    await new Promise((resolve) => setTimeout(resolve, 150))

  // The chosen project is remembered across restarts.
  await api('projects/current', { id: google.project.id })
  await server.app.close()
  server = await start(0, dir, { headless: true })
  state = await api('state')
  assert.equal(state.project.name, 'google.com')
  assert.deepEqual(names(state.tests), ['Search'])

  const after = await api('projects/' + google.project.id + '/delete', {})
  assert.equal(after.project.id, 'default')
  const db = new DatabaseSync(join(dir, 'workspace.sqlite'))
  t.after(() => db.close())
  const left = (sql: string) => db.prepare(sql).all(google.project.id).length
  assert.equal(left("SELECT 1 FROM items WHERE project=? AND kind<>'pref'"), 0)
  assert.equal(left('SELECT 1 FROM datasets WHERE project=?'), 0)
  assert.equal(left("SELECT 1 FROM items WHERE kind='pref' AND id='library:'||?"), 0)
  assert.equal(db.prepare('SELECT 1 FROM versions WHERE test=?').all(search.id).length, 0)

  // The demo project can go too, as long as another project remains.
  state = await api('state')
  assert.deepEqual(names(state.tests), demoTests)
  assert.ok(state.envs.some((e: Env) => e.id === 'demo'))
  assert.match((await call('projects/default/delete', {})).body.message, /Create another project/)
  const mine = await api('projects', { name: 'Mine' })
  await api('projects/current', { id: 'default' })
  const gone = await api('projects/default/delete', {})
  assert.equal(gone.project.id, mine.project.id)
  assert.deepEqual(names(gone.projects), ['Mine'])
  // It stays deleted across restarts: the demo is not added again.
  await server.app.close()
  server = await start(0, dir, { headless: true })
  state = await api('state')
  assert.deepEqual(names(state.projects), ['Mine'])
  assert.deepEqual([state.tests, state.envs], [[], []])
  assert.equal(db.prepare("SELECT 1 FROM items WHERE kind IN ('test','env')").all().length, 0)
})

test('a workspace from before projects opens as the default project', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mellow-projects-old-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const old = new DatabaseSync(join(dir, 'workspace.sqlite'))
  old.exec('CREATE TABLE items(kind TEXT,id TEXT PRIMARY KEY,data TEXT)')
  old
    .prepare('INSERT INTO items VALUES(?,?,?)')
    .run('env', 'mine', JSON.stringify({ id: 'mine', name: 'Mine', url: 'https://example.com/' }))
  old.close()
  const server = await start(0, dir)
  t.after(() => server.app.close())
  const { api } = client(() => server)
  const state = await api('state')
  assert.equal(state.project.id, 'default')
  assert.equal(state.project.name, 'Default project')
  assert.ok(state.envs.some((e: Env) => e.id === 'mine'))
  await api('projects', { name: 'Other' })
  assert.deepEqual((await api('state')).envs, [])
})

test('Settings asks before deleting a project with everything in it', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mellow-projects-ui-'))
  const server = await start(0, dir, { headless: true })
  const browser = await chromium.launch()
  t.after(async () => {
    await browser.close()
    await server.app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const { api } = client(() => server)
  const page = await browser.newPage()
  page.setDefaultTimeout(7500)
  await page.goto(server.origin)
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  // The only project cannot be deleted.
  const remove = page.getByRole('button', { name: 'Delete', exact: true })
  await page.getByText('Create another project before deleting this one.').waitFor()
  assert.equal(await remove.isDisabled(), true)

  await api('projects', { name: 'Mine' })
  await api('projects/current', { id: 'default' })
  await page.reload()
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await remove.click()
  const dialog = page.getByRole('alertdialog', { name: 'Delete “Demo project”?' })
  await dialog.getByText(/3 tests, 3 environments, 0 suites and 0 runs/).waitFor()
  // Cancel keeps everything.
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await dialog.waitFor({ state: 'detached' })
  assert.equal((await api('state')).project.id, 'default')

  await remove.click()
  await dialog.getByRole('button', { name: 'Delete project' }).click()
  await dialog.waitFor({ state: 'detached' })
  const state = await api('state')
  assert.equal(state.project.name, 'Mine')
  assert.deepEqual(
    state.projects.map((p: Project) => p.name),
    ['Mine'],
  )
})
