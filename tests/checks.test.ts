import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { perform, timeouts } from '../server/engine.ts'
import { start } from '../server/index.ts'
import { requestOutcome, statusMatches, urlPattern } from '../src/checks.ts'
import {
  SCHEMA_VERSION,
  createStep,
  parseDefinition,
  stepDraft,
  type Step,
  type StepDraft,
} from '../src/definition.ts'
import type { Frame, RequestInfo } from '../src/model.ts'

test('value, count and request checks survive the upgrade from schema 3', () => {
  const steps: StepDraft[] = [
    { action: 'Open', target: '.', value: '' },
    { action: 'Check value', target: { by: 'label', value: 'Email' }, value: '{{email}}' },
    { action: 'Check count', target: { by: 'css', value: '#basket li' }, value: '1' },
    { action: 'Check request', target: '/basket/*', value: '200', method: 'POST' },
    { action: 'Check request', target: '/api/*', value: '2xx' },
  ]
  const d = parseDefinition({
    schema: 3,
    name: 'Checks',
    steps: steps.map(createStep),
  })
  assert.equal(d.schema, SCHEMA_VERSION)
  assert.deepEqual(
    d.steps.map(({ id: _, ...s }) => s),
    steps,
  )
  const bad = (s: unknown) => () =>
    parseDefinition({ schema: 3, name: 'Bad', steps: [{ id: 'a', ...(s as object) }] })
  assert.throws(
    bad({ action: 'Check count', target: { by: 'css', value: 'li' }, value: 'one' }),
    /Step 1: Enter the expected number of elements/,
  )
  assert.throws(
    bad({ action: 'Check request', target: '/basket', value: '20' }),
    /Step 1: Enter a status such as 200 or 2xx/,
  )
  assert.throws(
    bad({ action: 'Check request', target: '/basket', value: '200', method: 'FETCH' }),
    /Step 1:/,
  )
  // The recorder's step drafts accept the new kinds too.
  assert.ok(stepDraft.safeParse(steps[2]).success)
})

test('request outcome matches method, URL pattern and status', () => {
  const base = 'http://shop.test/demo/'
  const row = (method: string, url: string, status?: number, extra = {}): RequestInfo => ({
    method,
    url,
    status,
    start: 0,
    origin: 0,
    ...extra,
  })
  assert.ok(urlPattern('/basket/*', base).test('http://shop.test/basket/demo/'))
  assert.ok(urlPattern('basket', base).test('http://shop.test/demo/basket'))
  assert.ok(!urlPattern('/basket/*', base).test('http://other.test/basket/demo/'))
  assert.ok(urlPattern('https://api.test/v1/*/items', base).test('https://api.test/v1/7/items'))
  assert.ok(statusMatches('2xx', 204) && !statusMatches('2xx', 500) && statusMatches('500', 500))
  const check = { method: 'POST' as const, target: '/basket/*', value: '200' }
  assert.deepEqual(requestOutcome(check, [], base), {
    passed: false,
    settled: false,
    expected: 'POST /basket/* → 200',
    actual: 'no matching request',
  })
  const failed = [
    row('GET', 'http://shop.test/basket/demo/', 200),
    row('POST', 'http://shop.test/basket/demo/', 500),
  ]
  assert.deepEqual(requestOutcome(check, failed, base), {
    passed: false,
    settled: true,
    expected: 'POST /basket/* → 200',
    actual: 'POST /basket/demo/ → 500',
  })
  const pending = [...failed, row('POST', 'http://shop.test/basket/demo/')]
  assert.equal(requestOutcome(check, pending, base).actual, 'POST /basket/demo/ → pending')
  assert.equal(requestOutcome(check, pending, base).settled, false)
  const ok = [...pending, row('POST', 'http://shop.test/basket/demo/', 200)]
  assert.equal(requestOutcome(check, ok, base).passed, true)
  assert.equal(requestOutcome(check, ok, base).actual, 'POST /basket/demo/ → 200')
  // Without a method, any method matches. Browser failures are reported as such.
  const any = { target: 'http://cdn.test/*', value: '2xx' }
  const offline = [row('GET', 'http://cdn.test/a.js', 0, { failure: 'net::ERR_FAILED' })]
  assert.equal(
    requestOutcome(any, offline, base).actual,
    'GET http://cdn.test/a.js → failed (net::ERR_FAILED)',
  )
})

const page = `<!doctype html><meta charset="utf-8"><title>Checks</title>
<input aria-label="Email" value="ada@example.com">
<input aria-label="Password" type="password" value="hunter2-secret">
<select aria-label="Plan"><option>Solo</option><option selected>Team</option></select>
<ul><li>A</li><li>B</li><li>C</li></ul>
<p id="note" hidden>Hidden note</p><p id="total">Total £12.00</p>
<button onclick="setTimeout(() => document.querySelector('ul').insertAdjacentHTML('beforeend', '<li>D</li>'), 300)">Add item</button>`

test('element and URL checks report expected and actual values', async (t) => {
  const server = createServer((_, res) => res.setHeader('content-type', 'text/html').end(page))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/'
  const browser = await chromium.launch()
  t.after(async () => {
    await browser.close()
    server.close()
  })
  const p = await browser.newPage()
  await p.goto(url)
  const check = async (s: StepDraft, vars?: Record<string, string>) => {
    const frame: Frame = { start: 0, end: 0 }
    const started = Date.now()
    const error = await perform(p, createStep(s), url, frame, vars).then(
      () => undefined,
      (e: Error) => e.message,
    )
    assert.ok(Date.now() - started < timeouts.step + 1000, 'bounded wait')
    return { error, frame }
  }
  const field = (value: string) => ({ by: 'label' as const, value })

  await t.test('value', async () => {
    const ok = await check({
      action: 'Check value',
      target: field('Email'),
      value: 'ada@example.com',
    })
    assert.equal(ok.error, undefined)
    assert.deepEqual(
      [ok.frame.expected, ok.frame.actual],
      ['“ada@example.com”', '“ada@example.com”'],
    )
    const wrong = await check({ action: 'Check value', target: field('Email'), value: 'bob' })
    assert.equal(wrong.error, 'Expected “bob” · Saw “ada@example.com”')
    assert.deepEqual([wrong.frame.expected, wrong.frame.actual], ['“bob”', '“ada@example.com”'])
    // Selects compare their selected option labels.
    const plan = await check({ action: 'Check value', target: field('Plan'), value: 'Team' })
    assert.equal(plan.error, undefined)
    // Sensitive fields and variable values never appear in the report.
    const secret = await check({ action: 'Check value', target: field('Password'), value: 'x' })
    assert.equal(secret.error, 'Expected “x” · Saw a different value')
    const variable = await check(
      { action: 'Check value', target: field('Password'), value: '{{password}}' },
      { password: 'hunter2-secret' },
    )
    assert.equal(variable.error, undefined)
    assert.ok(!JSON.stringify([secret, variable]).includes('hunter2'))
  })

  await t.test('count is exempt from the exactly-one rule and waits for the count', async () => {
    const li = { by: 'css' as const, value: 'li' }
    const three = await check({ action: 'Check count', target: li, value: '3' })
    assert.equal(three.error, undefined)
    assert.deepEqual(
      [three.frame.expected, three.frame.actual, three.frame.matches],
      ['3', '3', undefined],
    )
    const wrong = await check({ action: 'Check count', target: li, value: '2' })
    assert.equal(wrong.error, 'Expected 2 · Saw 3')
    assert.equal(wrong.frame.matches, undefined, 'no ambiguity warning for count steps')
    const none = await check({
      action: 'Check count',
      target: { by: 'css', value: '.none' },
      value: '0',
    })
    assert.equal(none.error, undefined)
    // The fourth item appears 300 ms after the click: the check waits for it.
    await p.getByText('Add item').click()
    assert.equal((await check({ action: 'Check count', target: li, value: '4' })).error, undefined)
  })

  await t.test('visible, text and URL', async () => {
    const hidden = await check({
      action: 'Check visible',
      target: { by: 'css', value: '#note' },
      value: '',
    })
    assert.equal(hidden.error, 'Expected visible · Saw hidden')
    const text = await check({
      action: 'Check text',
      target: { by: 'css', value: '#total' },
      value: '£12',
    })
    assert.equal(text.error, undefined)
    assert.deepEqual([text.frame.expected, text.frame.actual], ['“£12”', '“Total £12.00”'])
    const missing = await check({
      action: 'Check text',
      target: { by: 'css', value: '#gone' },
      value: 'x',
    })
    assert.match(missing.error!, /No element matches #gone/)
    assert.deepEqual([missing.frame.expected, missing.frame.actual], ['“x”', 'no element'])
    const there = await check({ action: 'Check URL', target: '.', value: '' })
    assert.deepEqual([there.error, there.frame.expected, there.frame.actual], [undefined, '/', '/'])
    const elsewhere = await check({ action: 'Check URL', target: 'done', value: '' })
    assert.equal(elsewhere.error, 'Expected /done · Saw /')
  })
})

test('checks in the service, report and picker', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mellow-checks-'))
  const { app, origin, picker } = await start(0, dir, { headless: true })
  const browser = await chromium.launch()
  t.after(async () => {
    await browser.close()
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const api = async (path: string, body?: unknown) => {
    const r = await fetch(origin + '/api/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'x-mellow': '1', ...(body ? { 'content-type': 'application/json' } : {}) },
      body: JSON.stringify(body),
    })
    const json = (await r.json()) as any
    assert.equal(r.status, 200, JSON.stringify(json))
    return json
  }
  const finished = async (run: string) => {
    for (let i = 0; i < 100; i++) {
      const r = await api('runs/' + run)
      if (!['Queued', 'Running', 'Paused'].includes(r.status)) return r
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
    throw Error('Run did not finish')
  }
  const named = async (name: string) =>
    (await api('state')).tests.find((x: { name: string }) => x.name === name)
  const p = await browser.newPage()
  p.setDefaultTimeout(7500)

  await t.test('basket demo count check fails with Expected 1 · Saw 0', async () => {
    const basket = await named('Demo · Add a notebook to the basket')
    assert.equal(basket.steps[2].action, 'Check count')
    const failed = await finished((await api('runs', { env: 'demo', test: basket.id })).id)
    assert.equal(failed.status, 'Failed')
    const check = failed.frames[2]
    assert.deepEqual([check.expected, check.actual, check.error], ['1', '0', 'Expected 1 · Saw 0'])
    // The report opens at the failed check and shows the outcome there and in the step list.
    await p.goto(origin)
    await p.getByRole('button', { name: 'Runs' }).click()
    await p.locator('.tr').filter({ hasText: 'Add a notebook' }).click()
    const outcome = p.locator('.viewer .check')
    await outcome.getByText('Expected 1 · Saw 0').waitFor()
    assert.equal(
      await outcome
        .locator('b')
        .allInnerTexts()
        .then((b) => b.join()),
      '1,0',
    )
    await p.locator('.line.current .outcome').getByText('Expected 1 · Saw 0').waitFor()
    const passed = await finished((await api('runs', { env: 'fixed', test: basket.id })).id)
    assert.equal(passed.status, 'Passed')
    assert.deepEqual([passed.frames[2].expected, passed.frames[2].actual], ['1', '1'])
  })

  await t.test('request check waits for the outcome and reports its status', async () => {
    const steps: Step[] = [
      createStep({ action: 'Open', target: '.', value: '' }),
      createStep({
        action: 'Click',
        target: { by: 'role', role: 'button', value: 'Add to basket' },
        value: '',
      }),
      createStep({ action: 'Check request', target: '/basket/*', value: '200', method: 'POST' }),
    ]
    const saved = await api('tests', { schema: SCHEMA_VERSION, name: 'Basket request', steps })
    // Staging answers the basket POST with a 500 after 1.5 s, while the check waits.
    const failed = await finished((await api('runs', { env: 'demo', test: saved.id })).id)
    assert.equal(failed.status, 'Failed')
    assert.equal(
      failed.frames[2].error,
      'Expected POST /basket/* → 200 · Saw POST /basket/demo/ → 500',
    )
    assert.ok(failed.frames[2].end - failed.frames[2].start < timeouts.step + 500)
    const passed = await finished((await api('runs', { env: 'fixed', test: saved.id })).id)
    assert.equal(passed.status, 'Passed')
    assert.equal(passed.frames[2].actual, 'POST /basket/fixed/ → 200')
    // Check request steps are read-only for the debugger's data-change warning.
    const { risks } = await import('../src/debugger.ts')
    assert.deepEqual(
      risks(saved.steps, saved.steps[2].id).map((r) => r.index),
      [1],
    )
  })

  await t.test('pick an element and add a count check', async () => {
    const saved = await api('tests', {
      schema: SCHEMA_VERSION,
      name: 'Pick a check',
      steps: [
        createStep({ action: 'Open', target: '.', value: '' }),
        createStep({
          action: 'Click',
          target: { by: 'role', role: 'button', value: 'Add to basket' },
          value: '',
        }),
      ],
    })
    await p.goto(origin)
    await p.getByLabel('Environment', { exact: true }).selectOption('fixed')
    await p.locator('.tr').filter({ hasText: 'Pick a check' }).locator('button.name').click()
    await p.getByRole('button', { name: 'Pick element to check' }).click()
    const panel = p.getByRole('region', { name: 'Add a check' })
    await panel.getByText('Click the element to check').waitFor()
    // Every step was replayed on the fixed shop, so the basket holds one line.
    const shop = picker()!
    await shop.locator('#basket li').waitFor()
    await shop.locator('#basket li').click()
    await panel.getByText('1 match', { exact: true }).first().waitFor()
    // Text checks are prefilled with the element's text.
    await panel.getByLabel('Check text').check()
    assert.equal(await panel.getByLabel('Expected').inputValue(), 'Linen notebook · £18.00')
    await panel.getByLabel('Check count').check()
    assert.equal(await panel.getByLabel('Expected').inputValue(), '1')
    assert.equal((await named('Pick a check')).steps.length, 2, 'not saved yet')
    await panel.getByRole('button', { name: 'Add check' }).click()
    await panel.waitFor({ state: 'detached' })
    assert.equal(picker(), undefined)
    const stored = await named('Pick a check')
    assert.equal(stored.steps.length, 3)
    assert.deepEqual(
      { action: stored.steps[2].action, value: stored.steps[2].value },
      { action: 'Check count', value: '1' },
    )
    assert.equal(
      (await finished((await api('runs', { env: 'fixed', test: saved.id })).id)).status,
      'Passed',
    )
    const demo = await finished((await api('runs', { env: 'demo', test: saved.id })).id)
    assert.equal(demo.frames[2].error, 'Expected 1 · Saw 0')
  })
})
