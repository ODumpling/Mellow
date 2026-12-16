import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { chromium } from 'playwright'
import { bootCloud } from '../cloud/testing.ts'
import { isFinal } from '../cloud/attempts.ts'
import { dbBackend } from '../cloud/dbbackend.ts'
import { remoteBackend } from '../cloud/remotebackend.ts'
import { projectSecretVar } from '../cloud/secrets.ts'
import { startWorker, type Worker } from '../cloud/worker.ts'
import { execute, timeouts } from '../server/engine.ts'
import { excerpt, redactText, redactUrl, redacted, restoreSteps } from '../server/redact.ts'
import { requestOutcome } from '../src/checks.ts'
import { SCHEMA_VERSION, createStep, type Step, type StepDraft } from '../src/definition.ts'
import type { CloudRun } from '../src/cloud.ts'
import type { Run } from '../src/model.ts'

// #27: credentials, cookies and secret values never reach saved evidence. A run seeds secrets
// (an environment secret typed into a password field, a cloud secret typed into a plain field),
// the page turns them into a cookie, an Authorization header, a query token, a URL path, a
// response body, visible text and a failed check, and every byte saved afterwards is scanned.

timeouts.step = 3000

const PASSWORD = 'Zq7-seeded-pass-4821'
const API_KEY = 'Kx9-seeded-key-3307'

test('redaction helpers strip credentials, queries and secret values', () => {
  const secrets = [PASSWORD]
  assert.equal(
    redactUrl(`https://u:p@shop.test/reset/${PASSWORD}?token=abc#x`, secrets),
    `https://shop.test/reset/${redacted}`,
  )
  const text = redactText(
    `page.goto: net::ERR_FAILED at https://u:p@shop.test/a?token=abc; Authorization: Bearer abcdefghijkl; ` +
      `Cookie: session=xyz; password=${encodeURIComponent(PASSWORD + '!')} saw "${PASSWORD}"`,
    secrets,
  )
  assert.doesNotMatch(text, /u:p|token=abc|abcdefghijkl|session=xyz|Zq7/)
  assert.match(text, /https:\/\/shop\.test\/a\?\[redacted\]/)
  assert.equal(redactText('Expected 1 · Saw 0', secrets), 'Expected 1 · Saw 0')
  // Short values would match everywhere, so they are not treated as secrets.
  assert.equal(redactText('Saw 12', ['12']), 'Saw 12')

  const body = JSON.stringify({ name: 'Ada', accessToken: 'tok-1', nested: { password: 'p' } })
  const json = excerpt(body + ' '.repeat(5000), 'application/json; charset=utf-8', [], 60)!
  assert.match(json, /"name":"Ada"/)
  assert.doesNotMatch(json, /tok-1|"p"/)
  assert.ok(json.length <= 60)
  assert.equal(excerpt('\x89PNG', 'image/png'), undefined)
  assert.equal(excerpt('x'.repeat(9000), 'text/plain', [], 9000)!.length, 4000)
})

/** The application: signs in with the typed password and key and shows the secret around. */
async function site(t: { after(fn: () => unknown): void }) {
  const received = { cookie: '', authorization: '', path: '', urls: [] as string[] }
  const server = createServer((req, res) => {
    received.urls.push(req.url ?? '')
    if (req.url?.startsWith('/api/items/')) {
      received.path = req.url
      received.authorization = req.headers.authorization ?? ''
      return res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}')
    }
    if (req.url === '/api/me') {
      received.cookie = req.headers.cookie ?? ''
      const token = /session=([^;]*)/.exec(received.cookie)?.[1] ?? ''
      return res
        .writeHead(200, {
          'content-type': 'application/json',
          'set-cookie': 'session=' + token + '; Path=/',
        })
        .end(JSON.stringify({ name: 'Ada', token, note: 'key ' + token }))
    }
    res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html>
<label>Password <input id="p" type="password"></label>
<label>API key <input id="k"></label>
<button id="go">Sign in</button> <button id="sp">Split</button>
<h2 id="done"></h2><p id="out"></p><p id="split"></p>
<script>
go.onclick = async () => {
  const secret = p.value + (k.value ? '.' + k.value : '')
  document.cookie = 'session=' + encodeURIComponent(secret)
  await fetch('/api/items/' + p.value + '?token=' + encodeURIComponent(secret), {
    headers: { authorization: 'Bearer ' + secret },
  })
  await fetch('/api/me')
  out.textContent = 'Welcome ' + p.value + ' ' + k.value
  done.textContent = 'Signed in'
}
// A secret broken by a space is still readable, but no text match finds it to mask.
sp.onclick = () => (split.textContent = p.value.slice(0, 8) + ' ' + p.value.slice(8))
</script>`)
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  return { url: 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/', received }
}

const role = (value: string) => ({ by: 'role' as const, role: 'button', value })
const steps = (key: boolean): Step[] =>
  (
    [
      { action: 'Open', target: '.', value: '' },
      { action: 'Fill', target: { by: 'label', value: 'Password' }, value: '{{password}}' },
      ...(key
        ? [{ action: 'Fill', target: { by: 'label', value: 'API key' }, value: '{{apiKey}}' }]
        : []),
      { action: 'Click', target: role('Sign in'), value: '' },
      { action: 'Check visible', target: { by: 'text', value: 'Signed in' }, value: '' },
      { action: 'Click', target: role('Split'), value: '' },
      // Fails: the paragraph shows the password, which the error must not repeat.
      { action: 'Check text', target: { by: 'css', value: '#out' }, value: 'Welcome back' },
    ] as StepDraft[]
  ).map(createStep)

const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)],
  )
const read = (f: string) => {
  const raw = readFileSync(f)
  return (f.endsWith('.gz') ? gunzipSync(raw) : raw).toString('latin1')
}

function assertClean(where: string, text: string, secrets: string[]) {
  for (const s of secrets)
    for (const form of new Set([s, encodeURIComponent(s), s.toLowerCase()]))
      assert.ok(!text.includes(form), `${where} contains a seeded secret`)
}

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

test('a local run saves no seeded secret; approved body excerpts are redacted', async (t) => {
  const app = await site(t)
  const dir = mkdtempSync(join(tmpdir(), 'mellow-redaction-local-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const run: Run = {
    id: 'r1',
    test: {
      schema: SCHEMA_VERSION,
      id: 't1',
      name: 'Sign in',
      steps: steps(false),
      version: 1,
      updated: Date.now(),
    },
    env: { id: 'e1', name: 'Local', url: app.url },
    status: 'Queued',
    created: Date.now(),
    duration: 0,
    frames: [],
    requests: [],
  }
  // Every snapshot the local store would write (server/index.ts saves the run on each change).
  const saved: string[] = []
  await execute(
    run,
    { variables: { password: PASSWORD }, bodyExcerpts: { urls: ['api/me'] } },
    dir,
    () => saved.push(JSON.stringify(run)),
  )
  // The secret really went out as a cookie, a bearer token, a path and a query value.
  assert.match(app.received.cookie, new RegExp(PASSWORD))
  assert.match(app.received.authorization, new RegExp('Bearer ' + PASSWORD))
  assert.match(app.received.path, new RegExp(`${PASSWORD}\\?token=${PASSWORD}`))
  assert.equal(run.status, 'Failed')
  const failed = run.frames.at(-1)!
  assert.match(failed.error!, /Welcome \[redacted\]/)
  assert.match(failed.actual!, /\[redacted\]/)

  for (const [i, s] of saved.entries()) assertClean('saved run ' + i, s, [PASSWORD])
  for (const f of files(dir)) assertClean(f, read(f), [PASSWORD])

  const items = run.requests.find((q) => q.url.includes('/api/items/'))!
  assert.equal(items.url, app.url + 'api/items/' + redacted)
  assert.equal(items.excerpt, undefined, 'not approved')
  const me = run.requests.find((q) => q.url.endsWith('/api/me'))!
  assert.match(me.excerpt!, /"name":"Ada"/)
  assert.match(me.excerpt!, /"token":"\[redacted\]"/)

  // Shown after signing in: masked. Split by a space: withheld.
  const signedIn = run.frames[3]
  assert.ok(signedIn.image && !signedIn.imageWithheld)
  assert.ok(run.frames[4].imageWithheld && !run.frames[4].image)
  assert.equal(run.truncated, undefined)
})

test('screenshots mask text that shows a secret', async (t) => {
  const server = createServer((_, res) =>
    res
      .writeHead(200, { 'content-type': 'text/html' })
      .end(
        `<body style="margin:0;background:#fff"><div style="font:900 90px sans-serif;color:#000">` +
          `${PASSWORD}</div><label>Password <input type="password"></label></body>`,
      ),
  )
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const dir = mkdtempSync(join(tmpdir(), 'mellow-redaction-mask-'))
  t.after(() => (server.close(), rmSync(dir, { recursive: true, force: true })))
  const run: Run = {
    id: 'r2',
    test: {
      schema: SCHEMA_VERSION,
      id: 't2',
      name: 'Mask',
      version: 1,
      updated: Date.now(),
      steps: (
        [
          { action: 'Open', target: '.', value: '' },
          { action: 'Fill', target: { by: 'label', value: 'Password' }, value: '{{password}}' },
        ] as StepDraft[]
      ).map(createStep),
    },
    env: {
      id: 'e1',
      name: 'Local',
      url: 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/',
    },
    status: 'Queued',
    created: Date.now(),
    duration: 0,
    frames: [],
    requests: [],
  }
  await execute(run, { variables: { password: PASSWORD } }, dir, () => {})
  assert.equal(run.status, 'Passed')
  const [before, after] = run.frames.map((f) => readFileSync(join(dir, f.image!)))
  // Before the password is typed it is not known as a secret; afterwards its text is masked.
  assert.ok((await darkPixels(before)) > 2000)
  assert.ok((await darkPixels(after)) < 200)
})

test('hosted and remote workers save no seeded secret in the database or evidence store', async (t) => {
  const app = await site(t)
  const cloud = await bootCloud()
  const root = mkdtempSync(join(tmpdir(), 'mellow-redaction-cloud-'))
  const workers: Worker[] = []
  const vars = [
    projectSecretVar(cloud.projectId, 'PASSWORD'),
    projectSecretVar(cloud.projectId, 'API_KEY'),
  ]
  process.env.MELLOW_FINGERPRINT_KEY = 'redaction-test-fingerprint-key'
  process.env[vars[0]] = PASSWORD
  process.env[vars[1]] = API_KEY
  t.after(async () => {
    await Promise.all(workers.map((w) => w.stop()))
    await cloud.close()
    for (const v of vars) delete process.env[v]
    rmSync(root, { recursive: true, force: true })
  })
  const put = await cloud.call('/v1/tests/signin/versions/1', {
    method: 'PUT',
    body: {
      schema: SCHEMA_VERSION,
      name: 'Sign in',
      steps: steps(true),
      test: 'signin',
      number: 1,
      summary: 'First',
      created: Date.now(),
      revision: 1,
    },
  })
  assert.ok([200, 201].includes(put.status), JSON.stringify(put.body))
  const environment = async (name: string, workerPool: string | null) => {
    const res = await cloud.call('/v1/environments', {
      body: {
        name,
        baseUrl: app.url,
        workerPool,
        secrets: { password: 'env:PASSWORD', apiKey: 'env:API_KEY' },
      },
    })
    assert.equal(res.status, 201, JSON.stringify(res.body))
    return res.body.id as string
  }
  const hostedEnv = await environment('Hosted', null)
  const onpremEnv = await environment('Office', 'onprem')
  const token = (await cloud.call('/v1/worker-tokens', { body: { pool: 'onprem' } })).body.token
  workers.push(startWorker({ backend: dbBackend(cloud), name: 'hosted', root, pollMs: 30 }))
  const remote = await remoteBackend({ url: cloud.url, token })
  workers.push(
    startWorker({
      backend: remote,
      name: 'remote',
      root,
      pollMs: 30,
      evidenceMaxBytes: remote.evidenceMaxBytes,
    }),
  )

  const runs: CloudRun[] = []
  for (const id of [hostedEnv, onpremEnv]) {
    const started = await cloud.call('/v1/runs', {
      body: { testId: 'signin', environment: { id } },
    })
    assert.equal(started.status, 201, JSON.stringify(started.body))
    let r: CloudRun = started.body
    for (let i = 0; i < 600 && !isFinal(r.status); i++) {
      await new Promise((done) => setTimeout(done, 50))
      r = (await cloud.call('/v1/runs/' + r.id)).body
    }
    assert.equal(r.status, 'failed', JSON.stringify(r))
    runs.push(r)
  }
  assert.match(app.received.authorization, new RegExp(`Bearer ${PASSWORD}\\.${API_KEY}`))

  const secrets = [PASSWORD, API_KEY]
  const tables = await cloud.db.query<{ name: string }>(
    `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public'`,
  )
  assert.ok(tables.some((t) => t.name === 'evidence_bundles'))
  for (const { name } of tables)
    assertClean(
      'table ' + name,
      JSON.stringify(await cloud.db.query(`SELECT * FROM "${name}"`)),
      secrets,
    )
  const stored = files((cloud.store as unknown as { root: string }).root)
  assert.ok(stored.some((f) => f.endsWith('.json.gz')) && stored.some((f) => f.endsWith('.jpg')))
  for (const f of stored) assertClean(f, read(f), secrets)
  // Bodies are never recorded without approval.
  for (const f of stored.filter((f) => f.endsWith('.json.gz')))
    assert.doesNotMatch(read(f), /excerpt/)

  for (const r of runs) {
    const m = (await cloud.call(`/v1/runs/${r.id}/attempts/${r.attempts[0].id}/evidence`)).body
    assertClean('evidence manifest', JSON.stringify(m), secrets)
    const frames = m.index.frames as Run['frames']
    assert.ok(frames.some((f) => f.image) && frames.some((f) => f.imageWithheld))
    assert.match(m.summary.steps.at(-1).error, /\[redacted\]/)
  }
})

/** A run of `drafts` against `url`, with every snapshot the store would save. */
async function runSteps(t: { after(fn: () => unknown): void }, url: string, drafts: StepDraft[]) {
  const dir = mkdtempSync(join(tmpdir(), 'mellow-redaction-steps-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const run: Run = {
    id: 'r3',
    test: {
      schema: SCHEMA_VERSION,
      id: 't3',
      name: 'Steps',
      steps: drafts.map(createStep),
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
  const original = structuredClone(run.test.steps)
  const saved: { snapshot: string; frames: number }[] = []
  await execute(run, {}, dir, () =>
    saved.push({ snapshot: JSON.stringify(run), frames: run.frames.length }),
  )
  return { run, original, saved, dir }
}

test('the saved test snapshot omits literal sensitive values and query values', async (t) => {
  const app = await site(t)
  const QUERY = 'Qv5-seeded-query-6610'
  const { run, original, saved } = await runSteps(t, app.url, [
    { action: 'Open', target: 'login?token=' + QUERY, value: '' },
    { action: 'Fill', target: { by: 'label', value: 'Password' }, value: PASSWORD },
    { action: 'Click', target: role('Sign in'), value: '' },
    { action: 'Check visible', target: { by: 'text', value: 'Signed in' }, value: '' },
  ])
  assert.equal(run.status, 'Passed', run.error ?? run.frames.at(-1)?.error)
  // Execution used the real values.
  assert.ok(app.received.urls.includes('/login?token=' + QUERY))
  assert.match(app.received.path, new RegExp(PASSWORD))
  // Every snapshot saved after the password was typed (step 2) is clean, the final one included.
  for (const { snapshot } of saved.filter((x) => x.frames >= 3))
    assertClean('saved run', snapshot, [PASSWORD, QUERY])
  assert.equal(run.test.steps[0].target, 'login?' + redacted)
  assert.equal(run.test.steps[1].value, redacted)
  // A rerun restores redacted steps from the definition they came from.
  assert.deepEqual(restoreSteps(run.test.steps, original), original)
})

test('a literal Fill value is withheld until its step types it into a plain field', async (t) => {
  // The password step never runs: an earlier check fails. The report outlives the test, so its
  // literal must not be saved even though the field was never classified as sensitive.
  const app = await site(t)
  const PLAIN = 'Plain-api-key-0042'
  const { run, saved } = await runSteps(t, app.url, [
    { action: 'Open', target: '.', value: '' },
    { action: 'Fill', target: { by: 'label', value: 'API key' }, value: PLAIN },
    { action: 'Check visible', target: { by: 'text', value: 'Signed in' }, value: '' },
    { action: 'Fill', target: { by: 'label', value: 'Password' }, value: PASSWORD },
  ])
  assert.equal(run.status, 'Failed')
  assert.equal(run.frames.length, 3)
  for (const { snapshot } of saved) assertClean('saved run', snapshot, [PASSWORD])
  const [, plain, , password] = run.test.steps
  assert.equal(password.value, redacted)
  // Typed into a field that is not sensitive: shown, and a rerun need not restore it.
  assert.equal(plain.value, PLAIN)
  assert.deepEqual(run.redactedSteps, [password.id])
  // Before its step ran, the plain literal was withheld too.
  assert.ok(saved.slice(0, 2).every((x) => !x.snapshot.includes(PLAIN)))
})

test('a field swapped for a password input while Fill waits keeps the literal withheld', async (t) => {
  // The text input is disabled, so fill() waits; meanwhile the page replaces it with a password
  // input under the same label, which is the element that receives the value.
  const server = createServer((_, res) =>
    res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html>
<div id="box"><label>Code <input disabled></label></div>
<script>
setTimeout(() => (box.innerHTML = '<label>Code <input type="password"></label>'), 1500)
</script>`),
  )
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => server.close())
  const { port } = server.address() as AddressInfo
  const SWAPPED = 'Swapped-secret-7731'
  const { run, saved } = await runSteps(t, `http://127.0.0.1:${port}/`, [
    { action: 'Open', target: '.', value: '' },
    { action: 'Fill', target: { by: 'label', value: 'Code' }, value: SWAPPED },
  ])
  assert.equal(run.status, 'Passed')
  for (const { snapshot } of saved) assertClean('saved run', snapshot, [SWAPPED])
  assert.equal(run.test.steps[1].value, redacted)
})

test('a plain field in a shadow root shows its literal; a field the fill removes does not stall', async (t) => {
  const server = createServer((_, res) =>
    res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html>
<div id="host"></div><label>Gone <input id="gone"></label>
<script>
host.attachShadow({ mode: 'open' }).innerHTML = '<label>Name <input></label>'
gone.oninput = () => gone.remove()
</script>`),
  )
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => server.close())
  const { port } = server.address() as AddressInfo
  const started = Date.now()
  const { run } = await runSteps(t, `http://127.0.0.1:${port}/`, [
    { action: 'Open', target: '.', value: '' },
    { action: 'Fill', target: { by: 'label', value: 'Name' }, value: 'Ada Lovelace' },
    { action: 'Fill', target: { by: 'label', value: 'Gone' }, value: 'Removed-on-input' },
  ])
  assert.equal(run.status, 'Passed')
  assert.equal(run.test.steps[1].value, 'Ada Lovelace')
  // Not confirmed, so withheld, without waiting out a default timeout.
  assert.equal(run.test.steps[2].value, redacted)
  assert.ok(Date.now() - started < 10_000, Date.now() - started + ' ms')
})

test('a query-only request target shows the path it resolves to', () => {
  const o = requestOutcome(
    { method: 'GET', target: '?page=2', value: '200' },
    [],
    'http://x.test/app/',
  )
  assert.equal(o.expected, 'GET /app/ → 200')
  assert.equal(
    requestOutcome({ target: '#top', value: '200' }, [], 'http://x.test/').expected,
    '/ → 200',
  )
})

test('screenshots mask canvases once the run has known secrets', async (t) => {
  // The canvas draws the password, which no DOM text inspection can find.
  const server = createServer((_, res) =>
    res
      .writeHead(200, { 'content-type': 'text/html' })
      .end(
        `<body style="margin:0;background:#fff"><canvas id="c" width="900" height="120"></canvas>` +
          `<label>Password <input type="password"></label><script>const g = c.getContext('2d');` +
          `g.font = '900 90px sans-serif'; g.fillText(${JSON.stringify(PASSWORD)}, 0, 100)</script></body>`,
      ),
  )
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  t.after(() => server.close())
  const { run, dir } = await runSteps(
    t,
    'http://127.0.0.1:' + (server.address() as { port: number }).port + '/',
    [
      { action: 'Open', target: '.', value: '' },
      { action: 'Fill', target: { by: 'label', value: 'Password' }, value: PASSWORD },
    ],
  )
  assert.equal(run.status, 'Passed')
  const [before, after] = run.frames.map((f) => readFileSync(join(dir, f.image!)))
  assert.ok((await darkPixels(before)) > 2000)
  assert.ok((await darkPixels(after)) < 200)
})

test('cookie header lines lose every value; only JSON and plain text excerpts are kept', () => {
  for (const line of [
    'Cookie: a=1; session=ck-secret-1; theme=ck-secret-2',
    'Set-Cookie: id=ck-secret-3; Path=/',
  ])
    assert.doesNotMatch(redactText('request failed\n' + line + '\nnext line'), /ck-secret/)
  assert.match(redactText('Set-Cookie: id=x; Path=/\nok'), /^Set-Cookie: \[redacted\]\nok$/)
  const body = `<user><token>xml-secret</token></user>`
  for (const type of [
    'application/xml',
    'text/html',
    'text/xml',
    'application/x-www-form-urlencoded',
  ])
    assert.equal(excerpt(body, type), undefined, type)
  assert.ok(excerpt('{"a":1}', 'application/problem+json; charset=utf-8'))
  assert.ok(excerpt('ok', 'text/plain;charset=utf-8'))
})

test('request checks match the real URL; only the redacted outcome is saved', async (t) => {
  const app = await site(t)
  const { run, saved } = await runSteps(t, app.url, [
    { action: 'Open', target: '.', value: '' },
    { action: 'Fill', target: { by: 'label', value: 'Password' }, value: PASSWORD },
    { action: 'Click', target: role('Sign in'), value: '' },
    { action: 'Check request', target: 'api/items/' + PASSWORD, value: '200' },
  ])
  assert.equal(run.status, 'Passed', run.frames.at(-1)?.error)
  const check = run.frames.at(-1)!
  assert.match(check.actual!, /\/api\/items\/\[redacted\] → 200/)
  assertClean('saved run', saved.at(-1)!.snapshot, [PASSWORD])
})

test('a request check saves its expected outcome without the target query', async (t) => {
  const app = await site(t)
  const QUERY = 'Rq4-plain-query-5172'
  const { run, saved } = await runSteps(t, app.url, [
    { action: 'Open', target: 'api/items/1', value: '' },
    { action: 'Check request', target: 'api/items/*?color=' + QUERY + '#' + QUERY, value: '200' },
  ])
  assert.equal(run.status, 'Passed', run.frames.at(-1)?.error)
  assert.equal(run.frames.at(-1)!.expected, 'api/items/* → 200')
  assertClean('saved run', saved.at(-1)!.snapshot, [QUERY])
})

test('a request check shows the bounded, recorded URL of the request it matched', async (t) => {
  const app = await site(t)
  const path = 'api/items/' + 'a'.repeat(800)
  const { run } = await runSteps(t, app.url, [
    { action: 'Open', target: path, value: '' },
    { action: 'Check request', target: path, value: '200' },
  ])
  assert.equal(run.status, 'Passed', run.frames.at(-1)?.error)
  const request = run.requests.find((q) => q.url.includes('/api/items/'))!
  assert.equal(request.url.length, 500)
  assert.equal(run.frames.at(-1)!.actual, 'GET ' + new URL(request.url).pathname + ' → 200')
})
