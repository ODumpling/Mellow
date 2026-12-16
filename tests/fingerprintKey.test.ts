import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fingerprintKeyWarning, localFingerprintKey, SecretError } from '../cloud/secrets.ts'

const tmp = () => mkdtempSync(join(tmpdir(), 'mellow-fpkey-'))

test('fingerprintKeyWarning names the missing or short key', () => {
  assert.match(fingerprintKeyWarning({})!, /MELLOW_FINGERPRINT_KEY is not set/)
  assert.match(fingerprintKeyWarning({ MELLOW_FINGERPRINT_KEY: 'short' })!, /infrastructure errors/)
  assert.equal(fingerprintKeyWarning({ MELLOW_FINGERPRINT_KEY: 'x'.repeat(16) }), undefined)
})

test('localFingerprintKey generates a key once, keeps it private and reuses it', (t) => {
  const dir = tmp()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'data.fingerprint-key')

  const first = localFingerprintKey(file, {})
  assert.equal(first.source, 'generated')
  assert.match(first.key, /^[0-9a-f]{64}$/)
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.deepEqual(localFingerprintKey(file, {}), { key: first.key, source: 'file' })

  // An explicit key wins and the file is left alone; an invalid one is refused, not replaced.
  const env = { MELLOW_FINGERPRINT_KEY: 'explicit-key-0123456789' }
  assert.deepEqual(localFingerprintKey(file, env), {
    key: env.MELLOW_FINGERPRINT_KEY,
    source: 'env',
  })
  assert.throws(() => localFingerprintKey(file, { MELLOW_FINGERPRINT_KEY: 'short' }), SecretError)
  writeFileSync(file, 'short\n')
  assert.throws(() => localFingerprintKey(file, {}), /16\+ characters/)
})

/** Start `script` until it prints `ready`, then stop it; returns everything it printed. */
function runUntil(script: string, env: NodeJS.ProcessEnv, ready: RegExp) {
  const child = spawn(process.execPath, ['--import', 'tsx', script], {
    env: { ...env, PATH: process.env.PATH },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  return new Promise<string>((done, fail) => {
    const timer = setTimeout(
      () => (child.kill('SIGKILL'), fail(Error('Timed out:\n' + out))),
      60_000,
    )
    let isReady = false
    const read = (chunk: Buffer) => {
      out += chunk
      if (isReady || !ready.test(out)) return
      isReady = true
      child.kill('SIGTERM')
    }
    child.stdout.on('data', read)
    child.stderr.on('data', read)
    child.on('exit', () => {
      clearTimeout(timer)
      if (isReady) done(out)
      else fail(Error('Exited before ready:\n' + out))
    })
  })
}

test('npm run cloud gives in-process workers a persisted key; separate workers warn', async (t) => {
  const dir = tmp()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const env = {
    MELLOW_CLOUD_DATA: join(dir, 'data'),
    CLOUD_PORT: '0',
    CLOUD_WORKERS: '1',
    CLOUD_STORAGE_DIR: join(dir, 'evidence'),
    MELLOW_WORKER_TMP: join(dir, 'tmp'),
  }
  const file = join(dir, 'data.fingerprint-key')
  const ready = /Mellow cloud ready/

  const first = await runUntil('cloud/index.ts', env, ready)
  assert.match(
    first,
    /Generated the fingerprint key of in-process workers in .*data\.fingerprint-key/,
  )
  assert.doesNotMatch(first, /Warning: MELLOW_FINGERPRINT_KEY/)
  const key = readFileSync(file, 'utf8')

  const second = await runUntil('cloud/index.ts', env, ready)
  assert.match(second, /Using the fingerprint key of in-process workers/)
  assert.equal(readFileSync(file, 'utf8'), key)

  // Standalone workers never generate a key: they warn that secrets cannot resolve.
  const workers = await runUntil('cloud/workers.ts', env, /Mellow cloud workers/)
  assert.match(workers, /Warning: MELLOW_FINGERPRINT_KEY is not set/)

  // Without in-process workers there is nothing to generate a key for.
  rmSync(file)
  await runUntil('cloud/index.ts', { ...env, CLOUD_WORKERS: '0' }, ready)
  assert.ok(!existsSync(file))
})
