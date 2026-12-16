import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { execute, framePath, perform, record, showTarget, timeouts } from '../server/engine.ts'
import { start } from '../server/index.ts'
import { bootCloud } from '../cloud/testing.ts'
import { dbBackend } from '../cloud/dbbackend.ts'
import { startWorker } from '../cloud/worker.ts'
import {
  SCHEMA_VERSION,
  createStep,
  describeTarget,
  parseDefinition,
  type Step,
  type Target,
} from '../src/definition.ts'
import type { Frame, Run } from '../src/model.ts'

// #61: steps record, run, repair and report inside same-origin and cross-origin child frames.

const CARD = '4242424242424242'

/** Serves `pages` by path on a fresh port. */
async function serve(t: { after(fn: () => unknown): void }, pages: Record<string, string>) {
  const server = createServer((req, res) => {
    const body = pages[new URL(req.url ?? '/', 'http://x').pathname]
    if (body === undefined) return void res.writeHead(404).end()
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html>' + body)
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  return 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/'
}

/** A shop page with a named card frame (with a nested terms frame), a cross-origin chat frame
 * found by title and an unnamed frame found by src. */
async function site(t: { after(fn: () => unknown): void }) {
  const chat = await serve(t, {
    '/chat': `<label>Message <input id="m"></label><button onclick="said.textContent='Sent '+m.value">Send</button><p id="said"></p>`,
  })
  const url = await serve(t, {
    '/': `<button>Outside</button>
<iframe name="pay" src="/card"></iframe>
<iframe title="Help chat" src="${chat}chat?session=1"></iframe>
<iframe src="/promo?ref=home"></iframe>`,
    '/card': `<label>Name on card <input id="holder"></label>
<label>Card number <input id="card" autocomplete="cc-number"></label>
<button onclick="paid.textContent='Paid by '+holder.value">Pay</button><p id="paid"></p>
<iframe name="terms" src="/terms"></iframe>`,
    '/terms': `<label><input type="checkbox"> I agree</label>`,
    '/promo': `<button onclick="this.textContent='Applied'">Apply code</button>`,
  })
  return url
}

const role = (r: string, value: string, frame?: Target['frame']): Target => ({
  by: 'role',
  role: r,
  value,
  ...(frame ? { frame } : {}),
})

test('schema 4 tests upgrade to schema 5 and frame paths validate', () => {
  const d = parseDefinition({
    schema: 4,
    name: 'Old',
    steps: [{ id: 'a', action: 'Click', target: { by: 'text', value: 'Go' }, value: '' }],
  })
  assert.equal(d.schema, SCHEMA_VERSION)
  assert.deepEqual(d.steps[0].target, { by: 'text', value: 'Go' })
  const framed = (frame: unknown) =>
    parseDefinition({
      schema: SCHEMA_VERSION,
      name: 'Framed',
      steps: [{ id: 'a', action: 'Click', target: { by: 'text', value: 'Go', frame }, value: '' }],
    })
  const path = [
    { by: 'name', value: 'checkout' },
    { by: 'index', value: '1' },
  ]
  assert.deepEqual((framed(path).steps[0].target as Target).frame, path)
  assert.throws(() => framed([{ by: 'index', value: 'first' }]), /Enter a frame index/)
  assert.throws(() => framed([{ by: 'id', value: 'x' }]))
  assert.throws(() => framed([]))
  // Reports and the editor name the frame a step runs in.
  assert.equal(
    describeTarget(role('button', 'Pay', [{ by: 'name', value: 'pay' }])),
    'button “Pay” in frame “pay”',
  )
  assert.equal(
    describeTarget({
      by: 'text',
      value: 'Go',
      frame: [
        { by: 'src', value: '/promo' },
        { by: 'index', value: '0' },
      ],
    }),
    'text “Go” in frame src “/promo” › #1',
  )
})

test('record and run steps inside child frames', async (t) => {
  const url = await site(t)
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const steps: Step[] = [createStep({ action: 'Open', target: '.', value: '' })]
  const recorder = await record(url, steps, () => {}, true)
  try {
    const page = recorder.contexts()[0].pages()[0]
    await page.getByRole('button', { name: 'Outside' }).click()
    const card = page.frameLocator('iframe[name=pay]')
    await card.locator('#holder').fill('Ada')
    await card.locator('#holder').press('Tab')
    await card.locator('#card').fill(CARD)
    await card.locator('#card').press('Tab')
    await card.getByRole('button', { name: 'Pay' }).click()
    await card.frameLocator('iframe').getByText('I agree').click()
    const chat = page.frameLocator('iframe[title="Help chat"]')
    await chat.locator('#m').fill('Hello')
    await chat.locator('#m').press('Tab')
    await chat.getByRole('button', { name: 'Send' }).click()
    await page.frameLocator('iframe >> nth=2').getByRole('button').click()
    // Steps from frames arrive once their frame path is known.
    for (let i = 0; i < 50 && steps.length < 9; i++) await page.waitForTimeout(50)
  } finally {
    await recorder.close()
  }
  const pay = { by: 'name' as const, value: 'pay' }
  assert.deepEqual(
    steps.slice(1).map((s) => [s.action, s.target, s.value]),
    [
      ['Click', role('button', 'Outside'), ''],
      ['Fill', role('textbox', 'Name on card', [pay]), 'Ada'],
      // Sensitive fields inside frames are still recorded as variable references.
      ['Fill', role('textbox', 'Card number', [pay]), '{{card}}'],
      ['Click', role('button', 'Pay', [pay]), ''],
      ['Click', role('checkbox', 'I agree', [pay, { by: 'name', value: 'terms' }]), ''],
      // Cross-origin frame without a name: its title. The src keeps no query.
      ['Fill', role('textbox', 'Message', [{ by: 'title', value: 'Help chat' }]), 'Hello'],
      ['Click', role('button', 'Send', [{ by: 'title', value: 'Help chat' }]), ''],
      ['Click', role('button', 'Apply code', [{ by: 'src', value: '/promo' }]), ''],
    ],
  )
  assert.ok(!JSON.stringify(steps).includes(CARD))

  // The recorded steps replay in a fresh page, each in its frame.
  const p = await browser.newPage()
  const secrets = new Set<string>()
  for (const s of steps) await perform(p, s, url, undefined, { card: CARD }, undefined, secrets)
  assert.ok(secrets.has(CARD), 'a value typed into a sensitive field inside a frame is a secret')
  const card = p.frameLocator('iframe[name=pay]')
  assert.equal(await card.locator('#paid').innerText(), 'Paid by Ada')
  assert.ok(await card.frameLocator('iframe').getByRole('checkbox').isChecked())
  assert.equal(await p.frameLocator('iframe >> nth=1').locator('#said').innerText(), 'Sent Hello')
  // Checks read inside frames too, including Check value's in-frame wait.
  for (const s of [
    { action: 'Check value', target: role('textbox', 'Name on card', [pay]), value: 'Ada' },
    { action: 'Check text', target: { by: 'css', value: '#paid', frame: [pay] }, value: 'Ada' },
    { action: 'Check count', target: { by: 'css', value: 'input', frame: [pay] }, value: '2' },
    {
      action: 'Click',
      target: {
        by: 'text',
        value: 'I agree',
        frame: [
          { by: 'index', value: '0' },
          { by: 'index', value: '0' },
        ],
      },
      value: '',
    },
  ] as const)
    await perform(p, createStep(s as never), url)

  // A removed or renamed frame fails quickly with a clear message and offers repair.
  const missing = createStep({
    action: 'Click',
    target: role('button', 'Pay', [{ by: 'name', value: 'payment' }]),
    value: '',
  })
  const frame: Frame = { start: 0, end: 0 }
  const started = Date.now()
  await assert.rejects(perform(p, missing, url, frame), {
    message: 'Frame “payment” not found. Repair the step in the editor.',
  })
  assert.ok(Date.now() - started < timeouts.step + 1000)
  assert.equal(frame.matches, 0)
  // Count checks fail on a missing frame too, and mark the target for repair.
  const counted: Frame = { start: 0, end: 0 }
  await assert.rejects(
    perform(
      p,
      createStep({
        action: 'Check count',
        target: { by: 'css', value: 'input', frame: [pay, { by: 'name', value: 'gone' }] },
        value: '0',
      }),
      url,
      counted,
    ),
    { message: 'Frame “pay” › “gone” not found. Repair the step in the editor.' },
  )
  assert.equal(counted.matches, 0)
  await assert.rejects(
    perform(
      p,
      createStep({
        action: 'Click',
        target: role('button', 'Pay', [{ by: 'src', value: '/' }]),
        value: '',
      }),
      url,
    ),
    /Frame src “\/” matches 3 frames/,
  )
})

test('frame paths keep exact attributes, skip embedded sources and load lazy frames', async (t) => {
  const url = await serve(t, {
    '/': `<iframe name=" spaced " title="Two
lines" src="/a"></iframe>
<iframe src="data:text/html,<input type=password value=hunter2-secret><button>Go</button>"></iframe>
<div style="height:20000px"></div>
<iframe name="later" loading="lazy" src="/b"></iframe>`,
    '/a': `<button onclick="this.textContent='Done'">Go</button>`,
    '/b': `<button onclick="this.textContent='Done'">Late</button>`,
  })
  const steps: Step[] = [createStep({ action: 'Open', target: '.', value: '' })]
  const recorder = await record(url, steps, () => {}, true)
  try {
    const page = recorder.contexts()[0].pages()[0]
    await page.frameLocator('iframe >> nth=0').getByRole('button').click()
    await page.frameLocator('iframe >> nth=1').getByRole('button').click()
    await page.locator('iframe').nth(2).scrollIntoViewIfNeeded()
    await page.frameLocator('iframe >> nth=2').getByRole('button').click()
    for (let i = 0; i < 50 && steps.length < 4; i++) await page.waitForTimeout(50)
  } finally {
    await recorder.close()
  }
  assert.deepEqual(
    steps.slice(1).map((s) => (s.target as Target).frame),
    [
      // A name with surrounding spaces would not match as saved: the multi-line title is used.
      [{ by: 'title', value: 'Two\nlines' }],
      // A data: source holds the frame's content, so it is never saved: its position is.
      [{ by: 'index', value: '1' }],
      [{ by: 'name', value: 'later' }],
    ],
  )
  assert.ok(!JSON.stringify(steps).includes('hunter2'))
  // Replay finds the multi-line title and loads the lazy frame below the fold.
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const p = await browser.newPage()
  await perform(p, steps[0], url)
  for (const s of [steps[1], steps[3]]) await perform(p, s, url)
  assert.equal(await p.frameLocator('iframe[name=later]').getByRole('button').innerText(), 'Done')
  // Show in browser loads a lazy frame to highlight its target.
  const fresh = await browser.newPage()
  await fresh.goto(url)
  assert.equal(await showTarget(fresh, steps[3].target as Target, 'Step 3'), 1)
})

test('a src pattern is saved only when it matches its own frame and carries no credentials', async (t) => {
  const other = await serve(t, { '/x': 'X', '/c': 'C' })
  const host = other.slice('http://'.length, -1)
  const pages: Record<string, string> = {}
  const url = await serve(t, pages)
  pages['/'] = `<iframe src="HTTP://${host}/x"></iframe><iframe src="http://${host}/x"></iframe>
<iframe src="//user@${host}/c"></iframe><iframe src="\\/user@${host}/c"></iframe>
<iframe src="/path ?id=1"></iframe><iframe src="/path2"></iframe>
<iframe src="//${url.slice('http://'.length)}same"></iframe>`
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const p = await browser.newPage()
  await p.goto(url)
  const paths = await Promise.all(
    p
      .mainFrame()
      .childFrames()
      .map((f) => framePath(f)),
  )
  assert.deepEqual(paths, [
    // Normalised, this frame's src would only match its sibling.
    [{ by: 'index', value: '0' }],
    [{ by: 'src', value: 'http://' + host + '/x' }],
    // Sources with credentials, in any spelling the browser accepts, are never saved.
    [{ by: 'index', value: '2' }],
    [{ by: 'index', value: '3' }],
    // Saved trimmed, /path would match its sibling too.
    [{ by: 'index', value: '4' }],
    [{ by: 'src', value: '/path2' }],
    // A scheme-relative source on the page's own host keeps only its path.
    [{ by: 'src', value: '/same' }],
  ])
})

/** Dark pixels in a JPEG, decoded by Chromium. */
async function darkPixels(jpeg: Buffer) {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    return await page.evaluate(
      async (src) => {
        const img = new Image()
        img.src = src
        await img.decode()
        const c = document.createElement('canvas')
        Object.assign(c, { width: img.width, height: img.height })
        const g = c.getContext('2d')!
        g.drawImage(img, 0, 0)
        const d = g.getImageData(0, 0, c.width, c.height).data
        let n = 0
        for (let i = 0; i < d.length; i += 4) if (d[i] + d[i + 1] + d[i + 2] < 180) n++
        return n
      },
      'data:image/jpeg;base64,' + jpeg.toString('base64'),
    )
  } finally {
    await browser.close()
  }
}

test('redaction and screenshot masking apply inside frames', async (t) => {
  const url = await serve(t, {
    '/': `<style>body{margin:0;background:#fff}iframe{border:0;width:1000px;height:600px}</style><iframe name="pay" src="/card"></iframe>`,
    // After paying, the frame shows the card number in large black text.
    '/card': `<style>body{margin:0;background:#fff;font:bold 90px system-ui;color:#000}input{width:10px;height:10px;border:0}</style>
<input id="card" aria-label="Card number" autocomplete="cc-number"><button onclick="out.textContent=card.value" style="border:0;background:#fff;color:#fff;font-size:10px">Pay</button><p id="out"></p>`,
  })
  const dir = mkdtempSync(join(tmpdir(), 'mellow-frames-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const pay = [{ by: 'name' as const, value: 'pay' }]
  const run: Run = {
    id: 'r1',
    test: {
      schema: SCHEMA_VERSION,
      id: 't1',
      name: 'Pay in a frame',
      steps: [
        createStep({ action: 'Open', target: '.', value: '' }),
        createStep({
          action: 'Fill',
          target: { by: 'label', value: 'Card number', frame: pay },
          value: CARD,
        }),
        createStep({ action: 'Click', target: role('button', 'Pay', pay), value: '' }),
        createStep({
          action: 'Check text',
          target: { by: 'css', value: '#out', frame: pay },
          value: 'nothing',
        }),
      ],
      version: 1,
      updated: Date.now(),
    },
    env: { id: 'e1', name: 'Local', url },
    status: 'Queued',
    created: Date.now(),
    duration: 0,
    frames: [],
    requests: [],
  }
  const saved: string[] = []
  await execute(run, {}, dir, () => saved.push(JSON.stringify(run)))
  assert.equal(run.status, 'Failed')
  assert.match(run.frames.at(-1)!.error!, /\[redacted\]/)
  for (const s of saved) assert.ok(!s.includes(CARD), 'no saved run contains the card number')
  // The literal typed into the sensitive field inside the frame stays withheld in the snapshot.
  assert.equal(run.test.steps[1].value, '[redacted]')
  const shot = run.frames.at(-1)!.image!
  assert.ok(shot, 'the failed step has a screenshot')
  // The card number shown in the frame is masked: no large black text is left.
  const dark = await darkPixels(readFileSync(join(dir, shot)))
  assert.ok(dark < 200, dark + ' dark pixels')
  assert.ok(readdirSync(dir).length >= 1)
})

test('demo checkout: record in its frame, publish, run locally and in the cloud, repair', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mellow-frames-app-'))
  const { app, origin, picker, inspector } = await start(0, dir, { headless: true })
  const cloud = await bootCloud()
  t.after(async () => {
    await app.close()
    await cloud.close()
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
    assert.fail('Run did not finish')
  }
  const base = origin + '/demo/'
  const steps: Step[] = [createStep({ action: 'Open', target: 'checkout', value: '' })]
  const recorder = await record(base + 'checkout', steps, () => {}, true, { base })
  try {
    const page = recorder.contexts()[0].pages()[0]
    const card = page.frameLocator('iframe[name=payment]')
    await card.getByLabel('Name on card').fill('Ada')
    await card.getByLabel('Name on card').press('Tab')
    await card.getByLabel('Card number').fill(CARD)
    await card.getByLabel('Card number').press('Tab')
    await card.getByRole('button', { name: 'Pay £18.00' }).click()
    await card.getByText('Paid · thank you, Ada').waitFor()
    for (let i = 0; i < 50 && steps.length < 4; i++) await page.waitForTimeout(50)
  } finally {
    await recorder.close()
  }
  const payment = [{ by: 'name' as const, value: 'payment' }]
  assert.deepEqual(
    steps.map((s) => [s.action, s.target, s.value]),
    [
      ['Open', 'checkout', ''],
      ['Fill', role('textbox', 'Name on card', payment), 'Ada'],
      ['Fill', role('textbox', 'Card number', payment), '{{card}}'],
      ['Click', role('button', 'Pay £18.00', payment), ''],
    ],
  )
  const paid = createStep({
    action: 'Check text',
    target: { by: 'css', value: '#paid', frame: payment },
    value: 'Paid · thank you, Ada',
  })
  const draft = await api('tests', {
    schema: SCHEMA_VERSION,
    name: 'Pay at checkout',
    steps: [...steps, paid],
  })
  const { version } = await api('tests/' + draft.id + '/publish', {
    summary: 'Recorded',
    version: draft.version,
  })
  assert.equal(version.number, 1)
  const published = await api('tests/' + draft.id + '/versions/1')
  assert.equal(published.schema, SCHEMA_VERSION)
  assert.deepEqual(published.steps[1].target, role('textbox', 'Name on card', payment))

  // Locally, on an environment that sets the card number.
  const env = await api('envs', { name: 'Checkout', url: base, variables: { card: CARD } })
  const local = await finished((await api('runs', { test: draft.id, env: env.id })).id)
  assert.equal(local.status, 'Passed', JSON.stringify(local.frames))
  assert.equal(local.published, 1)
  assert.ok(
    local.frames.every((f: Frame) => f.image),
    'every step has a screenshot',
  )
  assert.ok(!JSON.stringify(local).includes(CARD))

  // The changed shop renamed the frame: the first step inside it fails and offers repair.
  const broken = await finished((await api('runs', { test: draft.id, env: 'changed' })).id)
  assert.equal(broken.status, 'Failed')
  assert.equal(broken.frames[1].error, 'Frame “payment” not found. Repair the step in the editor.')
  assert.equal(broken.frames[1].matches, 0)

  // Repair picks the field inside the renamed frame; candidates carry its new frame path.
  await api('picker', { env: 'changed', steps: published.steps, step: published.steps[1].id })
  const pick = picker()!
  await pick.frameLocator('iframe').getByLabel('Name on card').click()
  let state: any
  for (let i = 0; i < 60 && state?.status !== 'picked'; i++) {
    await new Promise((resolve) => setTimeout(resolve, 100))
    state = (await api('state')).picker
  }
  assert.deepEqual(state.candidates[0], {
    ...role('textbox', 'Name on card', [{ by: 'name', value: 'card-form' }]),
    matches: 1,
  })
  // Picking does not act on the page, and the frame highlights the preview.
  const highlighted = () =>
    pick.frames()[1].evaluate(() => (window as any).mellowPicker.highlighted().length)
  for (let i = 0; i < 30 && (await highlighted()) !== 1; i++)
    await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(await highlighted(), 1)
  await api('picker/close', {})

  // Show in browser highlights a step's target inside its frame.
  const shown = await api('inspect/open', { env: env.id, steps: published.steps, step: paid.id })
  assert.equal(shown.matches, 1)
  const frameBoxes = await inspector()!
    .frames()[1]
    .evaluate(() => (window as any).mellowHighlight.highlighted().length)
  assert.equal(frameBoxes, 1)
  // A target in a missing frame shows no match instead of waiting.
  const missing = await api('inspect', {
    step: {
      ...paid,
      target: { ...(paid.target as Target), frame: [{ by: 'name', value: 'gone' }] },
    },
    index: 4,
  })
  assert.equal(missing.matches, 0)
  await api('inspect/close', {})

  // In the cloud: the published version runs on a worker against the same shop. A schema 4
  // desktop can still upload: its versions upgrade on the way in.
  const old = await cloud.call('/v1/tests/older/versions/1', {
    method: 'PUT',
    body: { ...published, test: 'older', schema: 4, steps: published.steps.slice(0, 1) },
  })
  assert.ok([200, 201].includes(old.status), JSON.stringify(old.body))
  assert.equal(old.body.version.schema, 4, 'acknowledged in the schema the client sent')
  const put = await cloud.call('/v1/tests/' + draft.id + '/versions/1', {
    method: 'PUT',
    body: published,
  })
  assert.ok([200, 201].includes(put.status), JSON.stringify(put.body))
  const started = await cloud.call('/v1/runs', {
    body: { testId: draft.id, target: { baseUrl: base, variables: { card: CARD } } },
  })
  assert.equal(started.status, 201, JSON.stringify(started.body))
  const root = mkdtempSync(join(tmpdir(), 'mellow-frames-worker-'))
  const worker = startWorker({ backend: dbBackend(cloud), root, pollMs: 30 })
  try {
    let run: any
    for (let i = 0; i < 300; i++) {
      run = (await cloud.call('/v1/runs/' + started.body.id)).body
      if (!['queued', 'running'].includes(run.status)) break
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    assert.equal(run.status, 'passed', JSON.stringify(run))
  } finally {
    await worker.stop()
    rmSync(root, { recursive: true, force: true })
  }
})
