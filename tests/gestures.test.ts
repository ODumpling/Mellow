import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, type Page } from 'playwright'
import { execute, perform, record } from '../server/engine.ts'
import { start } from '../server/index.ts'
import { restoreSteps, snapshot } from '../server/redact.ts'
import { bootCloud } from '../cloud/testing.ts'
import { dbBackend } from '../cloud/dbbackend.ts'
import { startWorker } from '../cloud/worker.ts'
import {
  SCHEMA_VERSION,
  createStep,
  describeStepTarget,
  maxFileBytes,
  parseDefinition,
  upgrade,
  type Attachment,
  type Step,
  type Target,
} from '../src/definition.ts'
import { describeStep } from '../src/editor.ts'
import { risks } from '../src/debugger.ts'
import type { Frame, Run } from '../src/model.ts'
import { expandCases } from '../src/cases.ts'

// #62: Hover, Upload file and Drag steps record, run (locally and on cloud workers), report and
// diff, in frames too. Uploaded files show by name and size only.

/** Contents no evidence may show. */
const MARK = 'MELLOW-UPLOAD-CONTENTS-7f3a'
const fileOf = (text: string, name = 'design.txt'): Attachment => ({
  name,
  type: 'text/plain',
  size: Buffer.byteLength(text),
  data: Buffer.from(text).toString('base64'),
})
const design = fileOf(MARK + ' card design')
const encoded = design.data

const role = (r: string, value: string, frame?: Target['frame']): Target => ({
  by: 'role',
  role: r,
  value,
  ...(frame ? { frame } : {}),
})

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

// A page with a menu opened from script (inside its trigger: its name must be taken before),
// a file input that appears on hover, a file input reached through a styled button, and a
// drag list; the same widgets inside a named frame.
const widgets = `<div id="menu"><button id="more">More</button></div>
<div id="attach"><button id="tools">Tools</button></div>
<div id="docs"><button id="files">Files</button></div><input type="file" id="doc" hidden><label for="doc" hidden>Doc file</label><p id="docOut"></p>
<label>Avatar <input type="file" id="avatar"></label><p id="avatarOut"></p>
<input type="file" id="hidden" hidden><button id="pick">Choose photo</button><p id="pickOut"></p>
<ul><li draggable="true" id="a">Apple</li><li draggable="true" id="b">Pear</li></ul>
<div id="bin" aria-label="Fruit bowl" role="region" style="min-height:60px;border:1px solid">Bowl</div><p id="bowl"></p>
<script>
more.onmouseenter=()=>{if(!document.getElementById('sub'))menu.insertAdjacentHTML('beforeend','<a id="sub" href="#" onclick="event.preventDefault();said.textContent=\\'Archived\\'">Archive</a>')}
files.onmouseenter=()=>{if(!document.getElementById('docl'))docs.insertAdjacentHTML('beforeend','<label id="docl" for="doc">Document</label>')}
tools.onmouseenter=()=>{if(!document.getElementById('extra'))tools.insertAdjacentHTML('beforeend','<span> menu</span>');if(!document.getElementById('extra'))attach.insertAdjacentHTML('beforeend','<label id="extra">Extra <input type="file" id="ex"></label>')}
const read=(input,out)=>input.onchange=async()=>{const f=input.files[0];out.textContent=f.name+' '+f.size+' '+(await f.text())}
read(avatar,avatarOut);read(hidden,pickOut);read(doc,docOut)
doc.addEventListener('change',()=>files.remove())
pick.onclick=()=>hidden.click()
let dragging
for(const li of document.querySelectorAll('li'))li.ondragstart=e=>{dragging=li;e.dataTransfer.setData('text/plain',li.id)}
bin.ondragover=e=>e.preventDefault()
bin.ondrop=e=>{e.preventDefault();bowl.textContent='Bowl: '+dragging.textContent}
</script><p id="said"></p>`

async function site(t: { after(fn: () => unknown): void }) {
  return serve(t, {
    '/': widgets + '<iframe name="shop" src="/inner" style="width:700px;height:400px"></iframe>',
    '/inner': widgets,
  })
}

test('schema 5 tests upgrade to schema 6 and the new steps validate', () => {
  const old = parseDefinition({
    schema: 5,
    name: 'Old',
    steps: [{ id: 'a', action: 'Click', target: { by: 'text', value: 'Go' }, value: '' }],
  })
  assert.equal(old.schema, SCHEMA_VERSION)
  assert.ok(SCHEMA_VERSION >= 6)
  const parse = (...steps: unknown[]) =>
    parseDefinition({
      schema: SCHEMA_VERSION,
      name: 'New',
      steps: steps.map((s, i) => ({ id: 's' + i, ...(s as object) })),
    })
  const frame = [{ by: 'name' as const, value: 'shop' }]
  const d = parse(
    { action: 'Hover', target: role('button', 'More', frame), value: '' },
    { action: 'Upload file', target: { by: 'label', value: 'Avatar' }, value: '', file: design },
    {
      action: 'Drag',
      target: { by: 'text', value: 'Apple', frame },
      value: '',
      to: role('region', 'Fruit bowl', frame),
    },
  )
  assert.deepEqual(
    d.steps.map((s) => describeStep(s)),
    [
      'Hover over button “More” in frame “shop”',
      'Upload “design.txt” (39 bytes) to field “Avatar”',
      'Drag text “Apple” in frame “shop” to region “Fruit bowl” in frame “shop”',
    ],
  )
  // Reports, diffs and cloud run lists name the file and destination, never the contents.
  assert.equal(describeStepTarget(d.steps[1]), 'field “Avatar” · “design.txt” (39 bytes)')
  assert.equal(
    describeStepTarget(d.steps[2]),
    'text “Apple” in frame “shop” to region “Fruit bowl” in frame “shop”',
  )
  // Upload and Drag may change data; Hover only moves the pointer.
  assert.deepEqual(
    risks(d.steps, 's2').map((r) => r.reasons),
    [['Upload file acts on the page'], ['Drag acts on the page']],
  )

  const upload = (file: unknown) =>
    parse({ action: 'Upload file', target: { by: 'label', value: 'Avatar' }, value: '', file })
  assert.throws(() => upload({ ...design, name: '' }), /Choose a file to upload/)
  assert.throws(() => upload({ ...design, name: 'a/b.txt' }), /without folders/)
  assert.throws(() => upload({ ...design, size: design.size + 1 }), /size does not match/)
  assert.throws(() => upload({ ...design, data: 'not base64!' }), /not valid base64/)
  const big = fileOf('x'.repeat(maxFileBytes + 1))
  assert.throws(() => upload(big), /at most 256 KB/)
  // Every file of a test together stays within 512 KB.
  const most = fileOf('y'.repeat(maxFileBytes))
  const three = Array.from({ length: 3 }, () => ({
    action: 'Upload file',
    target: { by: 'label', value: 'Avatar' },
    value: '',
    file: most,
  }))
  assert.throws(() => parse(...three), /add up to at most 512 KB/)
  assert.equal(parse(...three.slice(1)).steps.length, 2)
  assert.throws(
    () => parse({ action: 'Drag', target: { by: 'text', value: 'Apple' }, value: '' }),
    /expected object/i,
  )
  // A newer test is refused by this version, as older versions refuse schema 6.
  assert.throws(
    () => upgrade({ schema: SCHEMA_VERSION + 1, name: 'x', steps: [] }),
    /newer version of Mellow/,
  )
})

test('run snapshots keep the file name and size, never its contents; reruns restore it', () => {
  const steps = [
    createStep({
      action: 'Upload file',
      target: { by: 'label', value: 'Avatar' },
      value: '',
      file: design,
    }),
    createStep({ action: 'Hover', target: { by: 'text', value: 'More' }, value: '' }),
  ]
  const saved = snapshot({ name: 'T', steps }, [])
  const kept = saved.test.steps[0] as Extract<Step, { action: 'Upload file' }>
  assert.deepEqual(kept.file, { ...design, data: '' })
  assert.ok(!JSON.stringify(saved).includes(encoded))
  assert.deepEqual(saved.redactedSteps, [steps[0].id])
  assert.deepEqual(restoreSteps(saved.test.steps, steps, saved.redactedSteps), steps)
  // A drag destination is scrubbed of secrets like the source.
  const drag = createStep({
    action: 'Drag',
    target: { by: 'text', value: 'Apple' },
    value: '',
    to: { by: 'text', value: 'hunter2-secret' },
  })
  assert.ok(!JSON.stringify(snapshot({ steps: [drag] }, ['hunter2-secret'])).includes('hunter2'))
})

test('hover, upload and drag run in the page and inside frames', async (t) => {
  const url = await site(t)
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const p = await browser.newPage()
  await p.goto(url)
  const shop = [{ by: 'name' as const, value: 'shop' }]
  const run = async (s: Parameters<typeof createStep>[0], frame?: Frame) =>
    perform(p, createStep(s), url, frame)
  for (const frame of [undefined, shop]) {
    const root = frame ? p.frameLocator('iframe[name=shop]') : p
    await run({ action: 'Hover', target: role('button', 'More', frame), value: '' })
    await run({ action: 'Click', target: role('link', 'Archive', frame), value: '' })
    assert.equal(await root.locator('#said').innerText(), 'Archived')
    // A file input by its label, and a button whose click opens a file chooser.
    await run({
      action: 'Upload file',
      target: { by: 'label', value: 'Avatar', ...(frame && { frame }) },
      value: '',
      file: design,
    })
    await shows(root.locator('#avatarOut'), 'design.txt 39 ' + MARK + ' card design')
    await run({
      action: 'Upload file',
      target: role('button', 'Choose photo', frame),
      value: '',
      file: fileOf('photo', 'photo.png'),
    })
    await shows(root.locator('#pickOut'), 'photo.png 5 photo')
    await run({
      action: 'Drag',
      target: { by: 'text', value: 'Pear', ...(frame && { frame }) },
      value: '',
      to: role('region', 'Fruit bowl', frame),
    })
    assert.equal(await root.locator('#bowl').innerText(), 'Bowl: Pear')
  }
  // A missing destination names it; the source target is not marked for repair.
  const f: Frame = { start: 0, end: 0 }
  await assert.rejects(
    run(
      {
        action: 'Drag',
        target: { by: 'text', value: 'Apple' },
        value: '',
        to: role('region', 'Fruit basket'),
      },
      f,
    ),
    {
      message:
        'Drag destination: No element matches region “Fruit basket”. Repair the step in the editor.',
    },
  )
  assert.equal(f.matches, 1)
  // A hover target in a missing frame fails like any element step.
  await assert.rejects(
    run({
      action: 'Hover',
      target: role('button', 'More', [{ by: 'name', value: 'gone' }]),
      value: '',
    }),
    /Frame “gone” not found/,
  )
})

test('a page that shows an uploaded file back never puts its text in evidence', async (t) => {
  const url = await serve(t, {
    '/': `<style>body{font:bold 60px system-ui;color:#000}</style>
<label>Notes <input type="file" id="f"></label><pre id="out"></pre>
<script>f.onchange=async()=>out.textContent=await f.files[0].text()</script>`,
  })
  const dir = mkdtempSync(join(tmpdir(), 'mellow-gestures-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  // The first line is longer than a check result quotes.
  const first = MARK + ' ' + 'long '.repeat(45)
  const notes = fileOf(first + '\nsecond line of notes', 'notes.txt')
  const run: Run = {
    id: 'r1',
    test: {
      schema: SCHEMA_VERSION,
      id: 't1',
      name: 'Preview',
      steps: [
        createStep({ action: 'Open', target: '.', value: '' }),
        createStep({
          action: 'Upload file',
          target: { by: 'label', value: 'Notes' },
          value: '',
          file: notes,
        }),
        // A literal expectation that repeats the file text is redacted too.
        createStep({
          action: 'Check text',
          target: { by: 'css', value: '#out' },
          value: first.trim(),
        }),
        createStep({
          action: 'Check text',
          target: { by: 'css', value: '#out' },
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
  // Evidence only: the definition holds the expectation as written.
  await execute(run, {}, dir, () => saved.push(JSON.stringify({ ...run, test: undefined })))
  assert.equal(run.status, 'Failed')
  assert.match(run.frames[2].expected!, /\[redacted\]/)
  assert.match(run.frames[3].actual!, /\[redacted\]/)
  for (const s of saved) {
    assert.ok(!s.includes(MARK), 'no saved run shows the file text')
    assert.ok(!s.includes('second line of notes'))
  }
  // The screenshot masks the preview or is withheld.
  assert.ok(run.frames[3].image || run.frames[3].imageWithheld)
})

test('Upload file takes no case value, while Click/Hover/Drag bind their target text', () => {
  const open = createStep({ action: 'Open', target: '.', value: '' })
  const click = createStep({ action: 'Click', target: { by: 'text', value: '{{name}}' }, value: '' })
  const hover = createStep({ action: 'Hover', target: { by: 'text', value: 'More' }, value: '' })
  const upload = createStep({
    action: 'Upload file',
    target: { by: 'label', value: 'Attachment' },
    value: '',
    file: { name: 'a.txt', type: 'text/plain', size: 1, data: 'YQ==' },
  })
  const dataset = {
    id: 'd1',
    name: 'Items',
    revision: 1,
    columns: [{ id: 'c1', name: 'Item', type: 'text' as const }],
    rows: [{ id: 'r1', label: 'One', cells: { c1: { value: 'Linen notebook' } } }],
  }
  const expanded = expandCases({
    schema: SCHEMA_VERSION,
    name: 'T',
    steps: [open, click, hover],
    cases: {
      dataset,
      bindings: { [click.id]: { columnId: 'c1' }, [hover.id]: { columnId: 'c1' } },
      splits: [],
      assignments: {},
    },
  })
  assert.deepEqual(expanded[0].test.steps[1].target, { by: 'text', value: 'Linen notebook' })
  assert.deepEqual(expanded[0].test.steps[2].target, { by: 'text', value: 'Linen notebook' })
  assert.throws(
    () =>
      expandCases({
        schema: SCHEMA_VERSION,
        id: 't',
        name: 'T',
        version: 1,
        updated: 0,
        steps: [open, upload],
        cases: {
          dataset,
          bindings: { [upload.id]: { columnId: 'c1' } },
          splits: [],
          assignments: {},
        },
      } as never),
    /Remove the value binding from Upload file/,
  )
})

/** Waits until the element shows `text` (pages read chosen files asynchronously). */
async function shows(l: import('playwright').Locator, text: string) {
  await l.filter({ hasText: text }).waitFor({ timeout: 2000 })
  assert.equal(await l.innerText(), text)
}

/** Waits until `steps` has `n` steps. */
async function until(page: Page, steps: Step[], n: number) {
  for (let i = 0; i < 60 && steps.length < n; i++) await page.waitForTimeout(50)
}

test('the recorder captures revealing hovers, file choices and drags, in frames too', async (t) => {
  const url = await site(t)
  const steps: Step[] = [createStep({ action: 'Open', target: '.', value: '' })]
  const recorder = await record(url, steps, () => {}, true)
  try {
    const page = recorder.contexts()[0].pages()[0]
    // Hovering something that opens nothing records nothing.
    await page.getByText('Apple').first().hover()
    await page.getByRole('button', { name: 'More' }).first().hover()
    await page.getByRole('link', { name: 'Archive' }).click()
    // Hovering Tools adds to its own name and reveals a file input.
    await page.getByRole('button', { name: 'Tools' }).first().hover()
    await page
      .getByLabel('Extra')
      .first()
      .setInputFiles({ name: 'x.txt', mimeType: 'text/plain', buffer: Buffer.from('x') })
    // Hovering Files reveals one of two labels for a hidden file input; choosing removes Files.
    await page.getByRole('button', { name: 'Files' }).first().hover()
    const [doc] = await Promise.all([
      page.waitForEvent('filechooser'),
      page.getByText('Document', { exact: true }).first().click(),
    ])
    await doc.setFiles({ name: 'doc.txt', mimeType: 'text/plain', buffer: Buffer.from('doc') })
    await page
      .getByLabel('Avatar')
      .first()
      .setInputFiles({
        name: design.name,
        mimeType: 'text/plain',
        buffer: Buffer.from(design.data, 'base64'),
      })
    // The button opens the chooser from script: the upload replaces its click.
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      page.getByRole('button', { name: 'Choose photo' }).first().click(),
    ])
    await chooser.setFiles({
      name: 'photo.png',
      mimeType: 'image/png',
      buffer: Buffer.from('photo'),
    })
    await page
      .getByText('Pear')
      .first()
      .dragTo(page.getByRole('region', { name: 'Fruit bowl' }).first())
    const inner = page.frameLocator('iframe[name=shop]')
    await inner.getByText('Apple').dragTo(inner.getByText('Bowl', { exact: true }))
    await inner.getByLabel('Avatar').setInputFiles({
      name: 'inner.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('inner'),
    })
    await until(page, steps, 12)
  } finally {
    await recorder.close()
  }
  const shop = [{ by: 'name' as const, value: 'shop' }]
  assert.deepEqual(
    steps
      .slice(1)
      .map((s) => [s.action, s.target, 'to' in s ? s.to : 'file' in s ? s.file.name : '']),
    [
      ['Hover', role('button', 'More'), ''],
      ['Click', role('link', 'Archive'), ''],
      ['Hover', role('button', 'Tools'), ''],
      ['Upload file', { by: 'label', value: 'Extra' }, 'x.txt'],
      ['Hover', role('button', 'Files'), ''],
      // The input has two labels: the one clicked is the target.
      ['Upload file', { by: 'text', value: 'Document' }, 'doc.txt'],
      ['Upload file', { by: 'label', value: 'Avatar' }, 'design.txt'],
      ['Upload file', role('button', 'Choose photo'), 'photo.png'],
      ['Drag', { by: 'text', value: 'Pear' }, role('region', 'Fruit bowl')],
      // The element dropped on is the destination.
      ['Drag', { by: 'text', value: 'Apple', frame: shop }, role('region', 'Fruit bowl', shop)],
      ['Upload file', { by: 'label', value: 'Avatar', frame: shop }, 'inner.txt'],
    ],
  )
  const uploaded = steps[7] as Extract<Step, { action: 'Upload file' }>
  assert.deepEqual(uploaded.file, design)
  // The recorded steps are valid and replay in a fresh page.
  const d = parseDefinition({ schema: SCHEMA_VERSION, name: 'Recorded', steps })
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const p = await browser.newPage()
  for (const s of d.steps) await perform(p, s, url)
  assert.equal(await p.locator('#said').innerText(), 'Archived')
  await shows(p.locator('#pickOut'), 'photo.png 5 photo')
  await shows(p.locator('#docOut'), 'doc.txt 3 doc')
  assert.equal(await p.frameLocator('iframe').locator('#bowl').innerText(), 'Bowl: Apple')
  await shows(p.frameLocator('iframe').locator('#avatarOut'), 'inner.txt 5 inner')
})

test('demo studio: record, publish, run locally and in the cloud; evidence never shows file contents', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mellow-gestures-app-'))
  const { app, origin } = await start(0, dir, { headless: true })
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
  const steps: Step[] = [createStep({ action: 'Open', target: 'studio', value: '' })]
  const recorder = await record(base + 'studio', steps, () => {}, true, { base })
  try {
    const page = recorder.contexts()[0].pages()[0]
    // The Help menu opens on CSS :hover.
    await page.getByRole('button', { name: 'Help' }).hover()
    await page.getByRole('link', { name: 'Delivery' }).click()
    await page.getByLabel('Card design').setInputFiles({
      name: design.name,
      mimeType: 'text/plain',
      buffer: Buffer.from(design.data, 'base64'),
    })
    await page.getByText('Linen notebook').dragTo(page.getByText('Drop items here'))
    await until(page, steps, 5)
  } finally {
    await recorder.close()
  }
  assert.deepEqual(
    steps.map((s) => [s.action, s.target]),
    [
      ['Open', 'studio'],
      ['Hover', role('button', 'Help')],
      ['Click', role('link', 'Delivery')],
      ['Upload file', { by: 'label', value: 'Card design' }],
      ['Drag', { by: 'text', value: 'Linen notebook' }],
    ],
  )
  assert.deepEqual((steps[4] as Extract<Step, { action: 'Drag' }>).to, role('region', 'Gift box'))
  const checks = [
    createStep({
      action: 'Check text',
      target: { by: 'css', value: '#answer' },
      value: 'Delivery is free',
    }),
    createStep({
      action: 'Check text',
      target: { by: 'css', value: '#received' },
      value: 'Received design.txt · 39 bytes',
    }),
    createStep({
      action: 'Check text',
      target: { by: 'css', value: '#packed' },
      value: 'Linen notebook',
    }),
    // Added by hand: a tooltip shown from script while hovered.
    createStep({ action: 'Hover', target: role('button', 'Gift wrap'), value: '' }),
    createStep({
      action: 'Check visible',
      target: role('tooltip', 'Wrapped in recycled kraft paper'),
      value: '',
    }),
  ]
  const draft = await api('tests', {
    schema: SCHEMA_VERSION,
    name: 'Pack a gift',
    steps: [...steps, ...checks],
  })
  const { version } = await api('tests/' + draft.id + '/publish', {
    summary: 'Recorded',
    version: draft.version,
  })
  assert.equal(version.number, 1)
  const published = await api('tests/' + draft.id + '/versions/1')
  assert.equal(published.schema, SCHEMA_VERSION)
  assert.deepEqual(published.steps[3].file, design, 'the file is kept with the published version')

  const env = await api('envs', { name: 'Studio', url: base })
  const local = await finished((await api('runs', { test: draft.id, env: env.id })).id)
  assert.equal(local.status, 'Passed', JSON.stringify(local.frames))
  assert.ok(
    local.frames.every((f: Frame) => f.image),
    'every step has a screenshot',
  )
  assert.deepEqual(
    local.test.steps[3].file,
    { ...design, data: '' },
    'the report keeps name and size',
  )
  const shown = JSON.stringify(local)
  assert.ok(!shown.includes(encoded) && !shown.includes(MARK), 'no file contents in the run')
  const { runs } = await api('state')
  assert.ok(runs.length > 0)
  assert.ok(!JSON.stringify(runs).includes(encoded), 'none in the runs listed')

  // A rerun restores the file from the published version.
  const again = await finished((await api('runs', { parent: local.id })).id)
  assert.equal(again.status, 'Passed', JSON.stringify(again.frames))

  // The changed shop renamed the gift box: the drag fails naming its destination.
  const broken = await finished((await api('runs', { test: draft.id, env: 'changed' })).id)
  assert.equal(broken.status, 'Failed')
  assert.equal(
    broken.frames[4].error,
    'Drag destination: No element matches region “Gift box”. Repair the step in the editor.',
  )

  // A schema 5 desktop can still upload: its version upgrades on the way in.
  const old = await cloud.call('/v1/tests/older/versions/1', {
    method: 'PUT',
    body: { ...published, test: 'older', schema: 5, steps: published.steps.slice(0, 1) },
  })
  assert.ok([200, 201].includes(old.status), JSON.stringify(old.body))
  assert.equal(old.body.version.schema, 5, 'acknowledged in the schema the client sent')
  // In the cloud: a worker runs the published version, with the same file bytes.
  const put = await cloud.call('/v1/tests/' + draft.id + '/versions/1', {
    method: 'PUT',
    body: published,
  })
  assert.ok([200, 201].includes(put.status), JSON.stringify(put.body))
  const started = await cloud.call('/v1/runs', {
    body: { testId: draft.id, target: { baseUrl: base } },
  })
  assert.equal(started.status, 201, JSON.stringify(started.body))
  const root = mkdtempSync(join(tmpdir(), 'mellow-gestures-worker-'))
  const worker = startWorker({ backend: dbBackend(cloud), root, pollMs: 30 })
  let run: any
  try {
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
  const item = run.items[0]
  assert.equal(item.steps[3].target, 'field “Card design” · “design.txt” (39 bytes)')
  const evidence = await cloud.call(
    '/v1/runs/' + run.id + '/attempts/' + item.attempts.at(-1).id + '/evidence',
  )
  assert.equal(evidence.status, 200, JSON.stringify(evidence.body))
  const cloudShown = JSON.stringify([run, evidence.body])
  assert.ok(cloudShown.includes('design.txt'))
  assert.ok(
    !cloudShown.includes(encoded) && !cloudShown.includes(MARK),
    'no file contents in the cloud',
  )
})
