import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bootCloud } from '../cloud/testing.ts'
import { startWorker, type Worker } from '../cloud/worker.ts'
import { dbBackend } from '../cloud/dbbackend.ts'
import { diffInputs, type Inputs } from '../cloud/reruns.ts'
import { projectSecretVar } from '../cloud/secrets.ts'
import { timeouts } from '../server/engine.ts'
import { SCHEMA_VERSION, createStep, describeTarget, type Step } from '../src/definition.ts'
import type { AttemptComparison, CloudRun, RunPreview } from '../src/cloud.ts'

timeouts.step = 800

// One stable step list: v2 adds a step, so comparison must align steps by ID.
const openStep = createStep({ action: 'Open', target: '.', value: '' })
const basket = createStep({
  action: 'Check visible',
  target: { by: 'text', value: 'Basket 1' },
  value: '',
})
const heading = createStep({
  action: 'Check visible',
  target: { by: 'text', value: 'Shop' },
  value: '',
})
// v2 also edits the basket check, keeping its ID.
const editedBasket: Step = {
  ...basket,
  action: 'Check text',
  target: { by: 'css', value: 'p' },
  value: 'Basket 1',
}
const versions: Record<number, Step[]> = {
  1: [openStep, basket],
  2: [openStep, heading, editedBasket],
}

const SECRET_A = 'first-secret-value-123'
const SECRET_B = 'second-secret-value-456'

async function setup(t: { after(fn: () => unknown): void }) {
  process.env.MELLOW_FINGERPRINT_KEY = 'rerun-test-fingerprint-key'
  const cloud = await bootCloud()
  const secretVar = projectSecretVar(cloud.projectId, 'RERUN_PASSWORD')
  process.env[secretVar] = SECRET_A
  // /broken/ never shows the added item; /fixed/ does.
  const site = createServer((req, res) =>
    res
      .writeHead(200, { 'content-type': 'text/html' })
      .end(`<h1>Shop</h1><p>Basket ${req.url?.startsWith('/fixed/') ? 1 : 0}</p>`),
  )
  await new Promise<void>((done) => site.listen(0, '127.0.0.1', done))
  const origin = 'http://127.0.0.1:' + (site.address() as { port: number }).port
  const root = mkdtempSync(join(tmpdir(), 'mellow-reruns-test-'))
  const workers: Worker[] = []
  t.after(async () => {
    await Promise.all(workers.map((w) => w.stop()))
    await cloud.close()
    site.close()
    rmSync(root, { recursive: true, force: true })
    delete process.env[secretVar]
  })
  workers.push(startWorker({ backend: dbBackend(cloud), root, pollMs: 30 }))
  async function upload(number: number, token = cloud.token) {
    const res = await cloud.call('/v1/tests/basket/versions/' + number, {
      method: 'PUT',
      token,
      body: {
        schema: SCHEMA_VERSION,
        name: 'Basket',
        steps: versions[number],
        test: 'basket',
        number,
        summary: 'Version ' + number,
        created: Date.now(),
        revision: number,
        ...(number > 1 ? { base: number - 1 } : {}),
      },
    })
    assert.ok([200, 201].includes(res.status), JSON.stringify(res.body))
  }
  const environment = (name: string, path: string, user = 'ada') => ({
    name,
    baseUrl: origin + path,
    allowedHosts: [],
    variables: { user },
    secrets: { password: 'env:RERUN_PASSWORD' },
    testData: null,
  })
  async function createEnv(name: string, path: string) {
    const res = await cloud.call('/v1/environments', { body: environment(name, path) })
    assert.equal(res.status, 201, JSON.stringify(res.body))
    return res.body.id as string
  }
  async function start(body: object, token = cloud.token): Promise<CloudRun> {
    const res = await cloud.call('/v1/runs', { token, body })
    assert.equal(res.status, 201, JSON.stringify(res.body))
    return res.body
  }
  async function settle(id: string, token = cloud.token): Promise<CloudRun> {
    for (let i = 0; i < 300; i++) {
      const r: CloudRun = (await cloud.call('/v1/runs/' + id, { token })).body
      if (!['queued', 'running'].includes(r.status)) return r
      await new Promise((done) => setTimeout(done, 50))
    }
    throw Error('Run ' + id + ' did not finish')
  }
  return { cloud, origin, upload, environment, createEnv, start, settle, secretVar }
}

test('a default rerun pins the original version, runner and environment revision', async (t) => {
  const { cloud, origin, upload, environment, createEnv, start, settle, secretVar } = await setup(t)
  await upload(1)
  const staging = await createEnv('Staging', '/broken/')
  const fixed = await createEnv('Fixed', '/fixed/')
  const original = await settle(
    (await start({ testId: 'basket', environment: { id: staging } })).id,
  )
  assert.equal(original.status, 'failed')
  const source = original.items[0]
  const sourceAttempt = source.attempts.at(-1)!
  assert.match(sourceAttempt.runnerVersion!, /^mellow\/\S+ chromium\//)
  assert.equal(source.sourceAttemptId, null)
  assert.equal(source.changes, undefined)

  // Later: a new version is published, the environment is edited and the secret's value changes.
  await upload(2)
  const edited = await cloud.call('/v1/environments/' + staging, {
    method: 'PUT',
    body: environment('Staging', '/broken/', 'bob'),
  })
  assert.equal(edited.body.revision, 2)
  process.env[secretVar] = SECRET_B

  const rerun = { rerun: { runId: original.id } }
  const preview: RunPreview = (await cloud.call('/v1/runs/preview', { body: rerun })).body
  assert.deepEqual(preview.scope, {
    kind: 'rerun',
    runId: original.id,
    version: 'original',
    environment: 'original',
  })
  assert.deepEqual(
    preview.items.map((i) => [i.version, i.latest, i.pinned, i.requestedRunner, i.changes]),
    [[1, 2, true, sourceAttempt.runnerVersion, []]],
  )
  assert.equal(preview.environment?.revision, 1)
  assert.equal(preview.environment?.current, false)

  const again = await start(rerun)
  assert.equal(again.sourceRunId, original.id)
  assert.equal(again.environmentId, staging)
  assert.equal(again.environmentRevision, 1)
  assert.deepEqual(
    again.items.map((i) => [i.version, i.sourceItemId, i.sourceAttemptId, i.requestedRunner]),
    [[1, source.id, sourceAttempt.id, sourceAttempt.runnerVersion]],
  )
  const done = await settle(again.id)
  assert.equal(done.status, 'failed')
  // Same version, runner and revision; only the secret's value changed. Named, never shown.
  assert.deepEqual(done.items[0].changes, [
    { input: 'secret', name: 'password', change: 'changed' },
  ])

  // Fingerprints are kept on the attempts, never in API output.
  const prints = await cloud.db.query<{ fp: Record<string, string> }>(
    'SELECT secret_fingerprints AS fp FROM attempts WHERE id = ANY($1::uuid[]) ORDER BY created_at',
    [[sourceAttempt.id, done.items[0].attempts[0].id]],
  )
  assert.equal(prints.length, 2)
  assert.notEqual(prints[0].fp.password, prints[1].fp.password)
  const compared = await cloud.call(
    `/v1/compare?a=${sourceAttempt.id}&b=${done.items[0].attempts[0].id}`,
  )
  assert.equal(compared.status, 200)
  const outputs = JSON.stringify([preview, done, compared.body])
  for (const hidden of [SECRET_A, SECRET_B, prints[0].fp.password, prints[1].fp.password, 'bob'])
    assert.ok(!outputs.includes(hidden), 'API output must not contain ' + hidden)

  await t.test('latest version is an explicit option', async () => {
    const body = { rerun: { runId: original.id, version: 'latest' } }
    const p: RunPreview = (await cloud.call('/v1/runs/preview', { body })).body
    assert.deepEqual(p.items[0].changes, [{ input: 'version', from: 'v1', to: 'v2' }])
    const r = await start(body)
    assert.deepEqual(r.scope, {
      kind: 'rerun',
      runId: original.id,
      version: 'latest',
      environment: 'original',
    })
    assert.equal(r.items[0].version, 2)
    assert.equal(r.environmentRevision, 1)
    await settle(r.id)
  })

  await t.test('another environment is an explicit option; changes list names only', async () => {
    const body = { rerun: { runId: original.id }, environment: { id: fixed } }
    const p: RunPreview = (await cloud.call('/v1/runs/preview', { body })).body
    assert.deepEqual(p.items[0].changes, [
      { input: 'environment', from: 'Staging revision 1', to: 'Fixed revision 1' },
      { input: 'baseUrl', from: origin + '/broken/', to: origin + '/fixed/' },
    ])
    const r = await settle((await start(body)).id)
    assert.equal(r.status, 'passed')
    assert.equal(r.items[0].version, 1)
    assert.equal(r.scope.kind === 'rerun' && r.scope.environment, 'other')
    // The secret changed between the original and this attempt too.
    assert.deepEqual(r.items[0].changes, [
      { input: 'environment', from: 'Staging revision 1', to: 'Fixed revision 1' },
      { input: 'baseUrl', from: origin + '/broken/', to: origin + '/fixed/' },
      { input: 'secret', name: 'password', change: 'changed' },
    ])

    // The same environment at its current revision: the edited variable is named, not shown.
    const current = await cloud.call('/v1/runs/preview', {
      body: { rerun: { runId: original.id }, environment: { id: staging } },
    })
    assert.deepEqual(current.body.items[0].changes, [
      { input: 'revision', from: 'revision 1', to: 'revision 2' },
      { input: 'variable', name: 'user', change: 'changed' },
    ])
  })

  await t.test('reruns are checked again when started', async () => {
    const other = await cloud.project('Other team')
    const foreign = await cloud.call('/v1/runs', { token: other.token, body: rerun })
    assert.equal(foreign.status, 404)
    const wrongItem = await cloud.call('/v1/runs', {
      body: { rerun: { runId: original.id, itemIds: [crypto.randomUUID()] } },
    })
    assert.equal(wrongItem.status, 400)
    const two = await cloud.call('/v1/runs', {
      body: { rerun: { runId: original.id }, testId: 'basket' },
    })
    assert.equal(two.status, 400)
    const queued = await start({ testId: 'basket', environment: { id: fixed } })
    const early = await cloud.call('/v1/runs', { body: { rerun: { runId: queued.id } } })
    assert.equal(early.status, 409)
    await settle(queued.id)
  })

  await t.test('a runner upgrade since the original is listed first in the preview', async () => {
    // The original ran on an older runner; workers have reported the current one since.
    await cloud.db.query('UPDATE attempts SET runner_version = $2 WHERE id = $1', [
      sourceAttempt.id,
      'mellow/0.0.1 chromium/1.0',
    ])
    const p: RunPreview = (await cloud.call('/v1/runs/preview', { body: rerun })).body
    assert.equal(p.items[0].requestedRunner, 'mellow/0.0.1 chromium/1.0')
    assert.deepEqual(p.items[0].changes?.[0], {
      input: 'runner',
      from: 'mellow/0.0.1 chromium/1.0',
      to: sourceAttempt.runnerVersion,
    })
  })
})

test('a rerun leaves the original attempt result and evidence unchanged', async (t) => {
  const { cloud, upload, createEnv, start, settle } = await setup(t)
  await upload(1)
  const staging = await createEnv('Staging', '/broken/')
  const original = await settle(
    (await start({ testId: 'basket', environment: { id: staging } })).id,
  )
  const attempt = original.items[0].attempts[0].id
  const root = (cloud.store as unknown as { root: string }).root
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)],
    )
  async function snapshot() {
    const [row] = await cloud.db.query(
      `SELECT to_jsonb(a) AS attempt, (SELECT to_jsonb(b) FROM evidence_bundles b
 WHERE b.attempt_id = a.id) AS bundle, (SELECT jsonb_agg(to_jsonb(o) ORDER BY o.name)
 FROM evidence_objects o WHERE o.attempt_id = a.id) AS objects FROM attempts a WHERE a.id = $1`,
      [attempt],
    )
    const prefix = join(root, (row as { bundle: { prefix: string } }).bundle.prefix)
    const stored = files(prefix).map((f) => [
      f,
      createHash('sha256').update(readFileSync(f)).digest('hex'),
    ])
    const manifest = (await cloud.call(`/v1/runs/${original.id}/attempts/${attempt}/evidence`)).body
    // Links and their expiry are signed per request.
    delete manifest.linksExpire
    for (const o of manifest.objects) delete o.url
    return { row, stored, manifest }
  }
  const before = await snapshot()
  assert.ok(before.stored.length > 0, 'the failed attempt has evidence')
  const again = await settle((await start({ rerun: { runId: original.id } })).id)
  assert.equal(again.status, 'failed')
  const rerunAttempt = again.items[0].attempts[0].id
  assert.notEqual(rerunAttempt, attempt)
  const [{ n }] = await cloud.db.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM evidence_bundles WHERE attempt_id = $1',
    [rerunAttempt],
  )
  assert.equal(n, 1, 'the rerun has its own bundle')
  assert.deepEqual(await snapshot(), before)
  const kept = await cloud.call('/v1/runs/' + original.id)
  assert.equal(kept.body.status, 'failed')
  assert.equal(kept.body.items[0].attempts.length, 1)
})

test('compare aligns steps by ID and is project isolated', async (t) => {
  const { cloud, upload, createEnv, start, settle } = await setup(t)
  await upload(1)
  await upload(2)
  const staging = await createEnv('Staging', '/broken/')
  const fixed = await createEnv('Fixed', '/fixed/')
  const a = await settle(
    (await start({ testId: 'basket', version: 1, environment: { id: staging } })).id,
  )
  const b = await settle(
    (
      await start({
        rerun: { runId: a.id, version: 'latest' },
        environment: { id: fixed },
      })
    ).id,
  )
  const ida = a.items[0].attempts[0].id
  const idb = b.items[0].attempts[0].id
  const res = await cloud.call(`/v1/compare?a=${ida}&b=${idb}`)
  assert.equal(res.status, 200, JSON.stringify(res.body))
  const c: AttemptComparison = res.body
  assert.deepEqual(
    [c.a.state, c.a.version, c.b.state, c.b.version, c.b.sourceAttemptId],
    ['failed', 1, 'passed', 2, ida],
  )
  assert.deepEqual(c.a.environment?.name, 'Staging')
  assert.deepEqual(c.b.secrets, ['password'])
  assert.deepEqual(c.b.variables, ['user'])
  assert.deepEqual(
    c.steps.map((s) => [s.id, s.a?.status ?? null, s.b?.status ?? null]),
    [
      [openStep.id, 'passed', 'passed'],
      [heading.id, null, 'passed'],
      [basket.id, 'failed', 'passed'],
    ],
  )
  assert.match(c.steps[2].a!.error!, /Basket 1/)
  // A step B's version edited shows both definitions.
  assert.deepEqual(
    c.steps.map((s) => s.inB),
    [undefined, undefined, { action: 'Check text', target: describeTarget(editedBasket.target) }],
  )
  // Only the step v1 lacks is marked absent from a version.
  assert.deepEqual(
    c.steps.map((s) => s.onlyIn),
    [undefined, 'b', undefined],
  )
  assert.deepEqual(
    c.changes.map((x) => x.input),
    ['version', 'environment', 'baseUrl'],
  )

  // An attempt that ended before any step ran (e.g. an infrastructure error) has no outcomes, but
  // its version's steps are still not absent: they did not run.
  await cloud.db.query('UPDATE attempts SET result = NULL WHERE id = $1', [ida])
  const unrun: AttemptComparison = (await cloud.call(`/v1/compare?a=${ida}&b=${idb}`)).body
  assert.deepEqual(
    unrun.steps.map((s) => [s.a, s.onlyIn]),
    [
      [null, undefined],
      [null, 'b'],
      [null, undefined],
    ],
  )

  // Attempts of a test, newest first, to choose from.
  const list = await cloud.call('/v1/compare/attempts?testId=basket')
  assert.deepEqual(
    list.body.map((x: { attemptId: string }) => x.attemptId),
    [idb, ida],
  )

  const other = await cloud.project('Other team')
  for (const path of [`/v1/compare?a=${ida}&b=${idb}`, `/v1/compare?a=${ida}&b=nope`]) {
    const r = await cloud.call(path, { token: path.includes('nope') ? cloud.token : other.token })
    assert.equal(r.status, 404, path)
  }
  assert.equal(
    (await cloud.call('/v1/compare/attempts?testId=basket', { token: other.token })).status,
    404,
  )
})

test('changed inputs compare runners and secrets only when both are known', () => {
  const base: Inputs = {
    version: 1,
    runner: 'mellow/0.1.0 chromium/1',
    environment: { id: 'e', name: 'Staging', revision: 1 },
    pool: null,
    baseUrl: 'https://s.example.com/',
    allowedHosts: ['s.example.com'],
    variables: { a: '1', gone: 'x' },
    secretRefs: { password: 'env:P', token: 'env:T' },
    fingerprints: { password: 'f1', token: 't1' },
  }
  assert.deepEqual(diffInputs(base, { ...base, runner: null, fingerprints: null }), [])
  assert.deepEqual(
    diffInputs(base, {
      ...base,
      runner: 'mellow/0.2.0 chromium/2',
      allowedHosts: ['s.example.com', 'api.example.com'],
      variables: { a: '2', added: 'y' },
      secretRefs: { password: 'env:P', token: 'env:T2' },
      fingerprints: { password: 'f2', token: 't2' },
    }),
    [
      { input: 'runner', from: 'mellow/0.1.0 chromium/1', to: 'mellow/0.2.0 chromium/2' },
      {
        input: 'allowedHosts',
        from: 's.example.com',
        to: 'api.example.com, s.example.com',
      },
      { input: 'variable', name: 'a', change: 'changed' },
      { input: 'variable', name: 'added', change: 'added' },
      { input: 'variable', name: 'gone', change: 'removed' },
      { input: 'secretRef', name: 'token', change: 'changed' },
      // token's reference changed, so its fingerprint is not listed again.
      { input: 'secret', name: 'password', change: 'changed' },
    ],
  )
})
