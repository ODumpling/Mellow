import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startWorker } from '../cloud/worker.ts'
import { projectSecretVar } from '../cloud/secrets.ts'
import type { EvidenceUpload, FinishState, Job, WorkerBackend } from '../cloud/workerbackend.ts'
import { SCHEMA_VERSION, createStep, parseDefinition } from '../src/definition.ts'
import type { AttemptProgress } from '../src/cloud.ts'
import { timeouts } from '../server/engine.ts'

timeouts.step = 800

// The worker loop needs nothing but a WorkerBackend: no database, queue, LISTEN or object store.
test('a worker runs a job from an in-memory backend, resolving secrets itself', async (t) => {
  const server = createServer((_req, res) =>
    res.writeHead(200, { 'content-type': 'text/html' })
      .end(`<label>Greeting <input id="g"></label><label>User <input></label><p id="m"></p>
<script>g.oninput = () => (m.textContent = g.value === 'pinned-secret' ? 'Matched' : 'Other')</script>`),
  )
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const url = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/'
  const root = mkdtempSync(join(tmpdir(), 'mellow-fake-backend-'))
  const projectId = crypto.randomUUID()
  const secretVar = projectSecretVar(projectId, 'GREETING')
  process.env.MELLOW_FINGERPRINT_KEY = 'test-fingerprint-key-0123'
  process.env[secretVar] = 'pinned-secret'
  t.after(() => {
    delete process.env[secretVar]
    server.close()
    rmSync(root, { recursive: true, force: true })
  })

  const fill = (label: string, value: string) =>
    createStep({ action: 'Fill', target: { by: 'label', value: label }, value })
  const check = (label: string, value: string) =>
    createStep({ action: 'Check value', target: { by: 'label', value: label }, value })
  const definition = parseDefinition({
    schema: SCHEMA_VERSION,
    name: 'Greet',
    steps: [
      createStep({ action: 'Open', target: '.', value: '' }),
      fill('Greeting', '{{greeting}}'),
      fill('User', '{{user}}'),
      createStep({ action: 'Check text', target: { by: 'css', value: '#m' }, value: 'Matched' }),
      check('User', 'ada'),
    ],
  })
  const job: Job = {
    id: crypto.randomUUID(),
    attemptId: crypto.randomUUID(),
    runId: crypto.randomUUID(),
    itemId: crypto.randomUUID(),
    projectId,
    testId: 'greet',
    version: 1,
    environmentId: 'env-1',
    environmentRevision: 3,
    environmentKey: 'env:env-1',
    workerPool: null,
    // The stored target is unreachable: the environment revision decides where the job runs.
    target: { baseUrl: 'http://127.0.0.1:1/' },
    attempt: 1,
    dispatch: 1,
    diagnostic: true,
  }

  const calls: string[] = []
  const progress: AttemptProgress[] = []
  const fingerprints: Record<string, string>[] = []
  const uploads: EvidenceUpload[] = []
  let claimed = false
  let finished: (r: { state: FinishState; fields?: unknown }) => void
  const outcome = new Promise<{ state: FinishState; fields?: unknown }>((r) => (finished = r))
  const backend: WorkerBackend = {
    leaseMs: 30_000,
    async claim({ worker, runner }) {
      if (claimed) return undefined
      claimed = true
      calls.push('claim')
      assert.match(worker, /^fake-/)
      assert.match(runner, /^mellow\/[\d.]+ chromium\/\d+/)
      return job
    },
    heartbeat: async () => ({ held: true, cancelRequested: false }),
    async stepStarted(j) {
      assert.equal(j, job)
      calls.push('stepStarted')
      return true
    },
    progress: async (_j, p) => void progress.push(p),
    fingerprints: async (_j, f) => void fingerprints.push(f),
    async finish(_j, _w, state, fields) {
      calls.push('finish')
      finished({ state, fields })
      return true
    },
    interrupt: async () => (calls.push('interrupt'), true),
    reap: async () => 0,
    states: async () => new Map(),
    cancelRequested: async () => false,
    loadTest: async (j) =>
      j.testId === 'greet'
        ? {
            ...definition,
            test: 'greet',
            number: 1,
            summary: 'First',
            created: Date.now(),
            revision: 1,
          }
        : undefined,
    async loadRevision(j) {
      assert.equal(j.environmentRevision, 3)
      return {
        environmentId: 'env-1',
        revision: 3,
        name: 'Local',
        baseUrl: url,
        allowedHosts: ['127.0.0.1'],
        variables: { user: 'ada' },
        secretRefs: { greeting: 'env:GREETING' },
        testData: null,
        workerPool: null,
      }
    },
    async uploadEvidence(j, upload) {
      assert.equal(j, job)
      calls.push('upload')
      uploads.push(upload)
    },
  }

  const worker = startWorker({ backend, name: 'fake-1', root, pollMs: 20 })
  t.after(() => worker.stop())
  const { state, fields } = await outcome
  assert.equal(state, 'passed', JSON.stringify(fields))
  assert.deepEqual(calls, ['claim', 'stepStarted', 'upload', 'finish'])
  // Only a fingerprint of the secret reached the backend, never its value.
  assert.deepEqual(Object.keys(fingerprints[0]), ['greeting'])
  assert.ok(!JSON.stringify({ fingerprints, progress, fields, uploads }).includes('pinned-secret'))
  assert.deepEqual(
    progress.at(-1)?.steps.map((s) => s.status),
    ['passed', 'passed', 'passed', 'passed', 'passed'],
  )
  // A diagnostic run uploads the bundle the worker built from its temp directory.
  assert.equal(uploads[0].reason, 'diagnostic')
  assert.ok(uploads[0].objects.length > 0)
  assert.equal(uploads[0].index.format, 1)
  await worker.stop()
  assert.ok(!existsSync(join(root, projectId)))
  assert.deepEqual(readdirSync(root), [])
})
