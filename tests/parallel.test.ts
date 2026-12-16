import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium } from 'playwright'
import { start } from '../server/index.ts'
import { bootCloud } from '../cloud/testing.ts'
import { dbBackend } from '../cloud/dbbackend.ts'
import { startWorkers } from '../cloud/worker.ts'
import { SCHEMA_VERSION, createStep } from '../src/definition.ts'
import type { CloudRun, RunPreview } from '../src/cloud.ts'

/** Local HTTP server with a concurrency barrier, a manual hold gate, and a timed slow route. */
async function createTargetServer() {
  let inFlight = 0
  let maxInFlight = 0
  const barriers = new Map<string, { target: number; release: (() => void)[] }>()
  let held: (() => void)[] = []

  const server = createServer((req, res) => {
    const url = req.url || '/'
    const done = (body: string) => {
      inFlight--
      res.writeHead(200, { 'content-type': 'text/html' }).end(body)
    }
    inFlight++
    if (inFlight > maxInFlight) maxInFlight = inFlight

    if (url.startsWith('/barrier/')) {
      const target = Number(url.slice('/barrier/'.length))
      const entry = barriers.get(url) ?? { target, release: [] }
      barriers.set(url, entry)
      entry.release.push(() => done('<h1>Barrier ' + target + '</h1>'))
      if (entry.release.length >= entry.target) {
        const list = entry.release.splice(0)
        barriers.delete(url)
        for (const fn of list) fn()
      }
      return
    }
    if (url === '/hold') {
      held.push(() => done('<h1>Held</h1>'))
      return
    }
    if (url === '/slow') {
      setTimeout(() => done('<h1>Slow</h1>'), 250)
      return
    }
    done('<h1>Fast</h1>')
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}/`,
    resetStats() {
      maxInFlight = 0
    },
    maxInFlight: () => maxInFlight,
    heldCount: () => held.length,
    releaseHeld() {
      for (const fn of held.splice(0)) fn()
    },
    close() {
      for (const b of barriers.values()) for (const fn of b.release) fn()
      barriers.clear()
      for (const fn of held.splice(0)) fn()
      server.close()
    },
  }
}

test('desktop parallel runner: setting increase/decrease, dynamic drain, persistence and UI', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mellow-parallel-desktop-'))
  const target = await createTargetServer()
  let instance = await start(0, dir, { headless: true })
  const browser = await chromium.launch()
  t.after(async () => {
    await browser.close()
    await instance.app.close()
    target.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const call = async (
    path: string,
    body?: unknown,
    method = body !== undefined ? 'POST' : 'GET',
  ) => {
    const res = await fetch(instance.origin + '/api/' + path, {
      method,
      headers: {
        'x-mellow': '1',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    return { status: res.status, body: (await res.json()) as any }
  }
  const api = async (path: string, body?: unknown, method?: string) => {
    const res = await call(path, body, method)
    assert.equal(res.status, 200, JSON.stringify(res.body))
    return res.body
  }
  const waitRun = async (id: string) => {
    for (let i = 0; i < 160; i++) {
      const r = await api('runs/' + id + '/index')
      if (!['Queued', 'Running', 'Paused'].includes(r.status)) return r.status as string
      await new Promise((r) => setTimeout(r, 75))
    }
    throw Error('Run ' + id + ' timed out')
  }

  // Default concurrency is 1.
  assert.deepEqual(await api('settings'), { concurrency: 1 })
  assert.deepEqual((await api('state')).settings, { concurrency: 1 })

  // Validation rejects out-of-range concurrency.
  for (const invalid of [0, -1, 17, 1.5]) {
    const r = await call('settings', { concurrency: invalid })
    assert.equal(r.status, 400)
  }

  const env = await api('envs', { name: 'Target', url: target.url })
  const makeTest = (name: string, path: string, heading: string) =>
    api('tests', {
      name,
      steps: [
        createStep({ action: 'Open', target: path, value: '' }),
        createStep({ action: 'Check visible', target: { by: 'text', value: heading }, value: '' }),
      ],
    })

  // Increase concurrency to 3 and verify 3 tests hit the barrier simultaneously.
  assert.deepEqual(await api('settings', { concurrency: 3 }), { concurrency: 3 })
  target.resetStats()
  const barrierTest = await makeTest('Barrier 3', 'barrier/3', 'Barrier 3')
  const parallelRuns = await Promise.all([
    api('runs', { test: barrierTest.id, env: env.id }),
    api('runs', { test: barrierTest.id, env: env.id }),
    api('runs', { test: barrierTest.id, env: env.id }),
  ])
  assert.deepEqual(await Promise.all(parallelRuns.map((r) => waitRun(r.id))), [
    'Passed',
    'Passed',
    'Passed',
  ])
  assert.equal(target.maxInFlight(), 3)

  // Decrease concurrency back to 1 and verify runs execute serially.
  assert.deepEqual(await api('settings', { concurrency: 1 }), { concurrency: 1 })
  target.resetStats()
  const slowTest = await makeTest('Slow', 'slow', 'Slow')
  const serialRuns = await Promise.all([
    api('runs', { test: slowTest.id, env: env.id }),
    api('runs', { test: slowTest.id, env: env.id }),
  ])
  assert.deepEqual(await Promise.all(serialRuns.map((r) => waitRun(r.id))), ['Passed', 'Passed'])
  assert.equal(target.maxInFlight(), 1)

  // Increasing concurrency while a run is queued immediately drains and starts it.
  const holdTest = await makeTest('Hold', 'hold', 'Held')
  const fastTest = await makeTest('Fast', 'fast', 'Fast')
  const first = await api('runs', { test: holdTest.id, env: env.id })
  const second = await api('runs', { test: fastTest.id, env: env.id })
  for (let i = 0; i < 80 && target.heldCount() < 1; i++) await new Promise((r) => setTimeout(r, 50))
  assert.equal(target.heldCount(), 1)
  assert.equal((await api('runs/' + second.id + '/index')).status, 'Queued')
  await api('settings', { concurrency: 2 })
  assert.equal(await waitRun(second.id), 'Passed')
  target.releaseHeld()
  assert.equal(await waitRun(first.id), 'Passed')

  // Setting persists across workspace restart.
  await instance.app.close()
  instance = await start(0, dir, { headless: true })
  assert.deepEqual(await api('settings'), { concurrency: 2 })

  // Desktop Settings UI increases and decreases parallel runs and persists across reload.
  const page = await browser.newPage()
  page.setDefaultTimeout(7500)
  await page.goto(instance.origin)
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('tab', { name: 'System' }).click()
  const stepper = page.getByRole('group', { name: 'Parallel runs' })
  await stepper.getByText('2', { exact: true }).waitFor()
  await page.getByRole('button', { name: 'Increase parallel runs' }).click()
  await stepper.getByText('3', { exact: true }).waitFor()
  await page.getByRole('button', { name: 'Decrease parallel runs' }).click()
  await stepper.getByText('2', { exact: true }).waitFor()
  await page.getByRole('button', { name: 'Decrease parallel runs' }).click()
  await stepper.getByText('1', { exact: true }).waitFor()
  assert.equal(
    await page.getByRole('button', { name: 'Decrease parallel runs' }).isDisabled(),
    true,
  )
  await page.reload()
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('tab', { name: 'System' }).click()
  await stepper.getByText('1', { exact: true }).waitFor()
})

test('cloud parallel runs: per-run concurrency runs suite items in parallel across workers', async (t) => {
  const cloud = await bootCloud()
  const target = await createTargetServer()
  const root = mkdtempSync(join(tmpdir(), 'mellow-parallel-cloud-'))
  const workers = startWorkers(3, { backend: dbBackend(cloud), root, pollMs: 30 })
  t.after(async () => {
    await Promise.all(workers.map((w) => w.stop()))
    await cloud.close()
    target.close()
    rmSync(root, { recursive: true, force: true })
  })

  async function upload(id: string, path: string, heading: string) {
    const res = await cloud.call('/v1/tests/' + id + '/versions/1', {
      method: 'PUT',
      body: {
        schema: SCHEMA_VERSION,
        name: id,
        steps: [
          createStep({ action: 'Open', target: path, value: '' }),
          createStep({
            action: 'Check visible',
            target: { by: 'text', value: heading },
            value: '',
          }),
        ],
        test: id,
        number: 1,
        summary: 'Initial',
        created: Date.now(),
        revision: 1,
      },
    })
    assert.ok([200, 201].includes(res.status), JSON.stringify(res.body))
  }

  await upload('b1', 'barrier/3', 'Barrier 3')
  await upload('b2', 'barrier/3', 'Barrier 3')
  await upload('b3', 'barrier/3', 'Barrier 3')
  await upload('s1', 'slow', 'Slow')
  await upload('s2', 'slow', 'Slow')

  const barrierSuite = (
    await cloud.call('/v1/suites', {
      body: { name: 'Barrier Suite', tests: [{ test: 'b1' }, { test: 'b2' }, { test: 'b3' }] },
    })
  ).body
  const slowSuite = (
    await cloud.call('/v1/suites', {
      body: { name: 'Slow Suite', tests: [{ test: 's1' }, { test: 's2' }] },
    })
  ).body

  // Preview reflects requested concurrency and rejects invalid values.
  const preview3 = (
    await cloud.call('/v1/runs/preview', {
      body: { suiteId: barrierSuite.id, target: { baseUrl: target.url }, concurrency: 3 },
    })
  ).body as RunPreview
  assert.equal(preview3.queue.concurrency, 3)

  const invalid = await cloud.call('/v1/runs', {
    body: { suiteId: barrierSuite.id, target: { baseUrl: target.url }, concurrency: 17 },
  })
  assert.equal(invalid.status, 400)

  const settle = async (id: string): Promise<CloudRun> => {
    for (let i = 0; i < 200; i++) {
      const r = (await cloud.call('/v1/runs/' + id)).body as CloudRun
      if (!['queued', 'running'].includes(r.status)) return r
      await new Promise((done) => setTimeout(done, 50))
    }
    throw Error('Cloud run ' + id + ' timed out')
  }

  // Suite with concurrency: 3 runs all 3 items in parallel across the 3 workers.
  target.resetStats()
  const parallelRes = await cloud.call('/v1/runs', {
    body: { suiteId: barrierSuite.id, target: { baseUrl: target.url }, concurrency: 3 },
  })
  assert.equal(parallelRes.status, 201, JSON.stringify(parallelRes.body))
  const parallelDone = await settle(parallelRes.body.id)
  assert.equal(parallelDone.status, 'passed')
  assert.equal(target.maxInFlight(), 3)

  // Suite with concurrency: 1 runs items strictly serially even though 3 workers are available.
  target.resetStats()
  const serialRes = await cloud.call('/v1/runs', {
    body: { suiteId: slowSuite.id, target: { baseUrl: target.url }, concurrency: 1 },
  })
  assert.equal(serialRes.status, 201, JSON.stringify(serialRes.body))
  const serialDone = await settle(serialRes.body.id)
  assert.equal(serialDone.status, 'passed')
  assert.equal(target.maxInFlight(), 1)
})
