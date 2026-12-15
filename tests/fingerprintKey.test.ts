import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  fingerprintKey,
  fingerprintKeyWarning,
  localFingerprintKey,
  SecretError,
} from '../cloud/secrets.ts'
import { startWorkers } from '../cloud/worker.ts'
import type { WorkerBackend } from '../cloud/workerbackend.ts'

// #53: without MELLOW_FINGERPRINT_KEY every run against an environment with a secret ended as an
// infrastructure error, with no warning beforehand.

const scratch = (t: { after(fn: () => void): void }) => {
  const dir = mkdtempSync(join(tmpdir(), 'mellow-fpkey-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('the local fingerprint key is generated once and kept outside the database', (t) => {
  const dir = scratch(t)
  const file = join(dir, 'nested', '.mellow-cloud.fingerprint-key')
  const first = localFingerprintKey(file)
  assert.equal(first.created, true)
  assert.match(first.key, /^[0-9a-f]{64}$/)
  assert.equal(readFileSync(file, 'utf8').trim(), first.key)
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o077, 0)
  // A restart reads the same key, so fingerprints stay comparable.
  const again = localFingerprintKey(file)
  assert.deepEqual(again, { key: first.key, created: false })
  assert.equal(fingerprintKey({ MELLOW_FINGERPRINT_KEY: again.key }), first.key)
})

test('a local key file with a short key is refused, not replaced', (t) => {
  const file = join(scratch(t), 'short.fingerprint-key')
  writeFileSync(file, 'too-short\n')
  assert.throws(
    () => localFingerprintKey(file),
    (e: Error) => e instanceof SecretError && /shorter than 16/.test(e.message),
  )
  assert.equal(readFileSync(file, 'utf8'), 'too-short\n')
})

test('fingerprintKeyWarning explains a missing or short key and accepts a usable one', () => {
  const missing = fingerprintKeyWarning({})
  assert.match(missing!, /MELLOW_FINGERPRINT_KEY is not set/)
  assert.match(missing!, /infrastructure errors/)
  assert.match(missing!, /same on every worker/)
  assert.match(fingerprintKeyWarning({ MELLOW_FINGERPRINT_KEY: 'short' })!, /shorter than 16/)
  assert.equal(fingerprintKeyWarning({ MELLOW_FINGERPRINT_KEY: 'x'.repeat(16) }), undefined)
})

test('workers warn at start when they cannot fingerprint secrets', async (t) => {
  const saved = process.env.MELLOW_FINGERPRINT_KEY
  const warn = console.warn
  const error = console.error
  const warnings: string[] = []
  console.warn = (...a: unknown[]) => void warnings.push(a.join(' '))
  console.error = () => {}
  t.after(() => {
    console.warn = warn
    console.error = error
    if (saved === undefined) delete process.env.MELLOW_FINGERPRINT_KEY
    else process.env.MELLOW_FINGERPRINT_KEY = saved
  })
  // A backend that never gets as far as launching a browser.
  const backend = {
    leaseMs: 30_000,
    states: async () => new Map(),
    reap: async () => {
      throw Error('offline')
    },
  } as unknown as WorkerBackend
  const root = scratch(t)
  const start = (count: number) => startWorkers(count, { backend, root, pollMs: 10 })

  delete process.env.MELLOW_FINGERPRINT_KEY
  await Promise.all(start(0).map((w) => w.stop()))
  assert.deepEqual(warnings, [], 'no workers, no warning')
  await Promise.all(start(2).map((w) => w.stop()))
  assert.equal(warnings.length, 1, 'one warning per process, not per worker')
  assert.match(warnings[0], /^Warning: MELLOW_FINGERPRINT_KEY is not set/)

  warnings.length = 0
  process.env.MELLOW_FINGERPRINT_KEY = 'worker-test-fingerprint-key'
  await Promise.all(start(1).map((w) => w.stop()))
  assert.deepEqual(warnings, [])
})
