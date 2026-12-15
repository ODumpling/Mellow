import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { start } from '../server/index.ts'
import { timeouts } from '../server/engine.ts'
import { memorySecretStore, secretVault, secretsFile, type SecretStore } from '../server/secrets.ts'
import { SCHEMA_VERSION, createStep, type StepDraft } from '../src/definition.ts'
import { migrationCandidates, recordedSecrets, secretLike } from '../src/secrets.ts'
import type { Env, Run } from '../src/model.ts'

// #64: secret environment variables keep their values out of the workspace. The value is typed
// into a plain field (not a password input), so only its being a secret variable makes it a known
// secret: the page echoes it into visible text, a request path, a query and a failed check.

timeouts.step = 3000

const SECRET = 'Wq4-secret-var-9316'

const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)],
  )

function assertClean(where: string, text: string) {
  for (const form of new Set([SECRET, encodeURIComponent(SECRET), SECRET.toLowerCase()]))
    assert.ok(!text.includes(form), where + ' contains the secret value')
}

/** A sign-in page that accepts only the secret, and then shows it. */
async function site(t: TestContext) {
  const server = createServer((req, res) => {
    if (req.url?.startsWith('/api/')) return void res.writeHead(204).end()
    res.writeHead(200, { 'content-type': 'text/html' }).end(`
<label>Account code <input id=code></label>
<button>Sign in</button>
<p id=out></p>
<script>
document.querySelector('button').onclick = async () => {
  const code = document.querySelector('#code').value
  await fetch('/api/login/' + encodeURIComponent(code) + '?token=' + encodeURIComponent(code))
  if (code === ${JSON.stringify(SECRET)}) document.body.insertAdjacentHTML('beforeend', '<b id=ok>Signed in</b>')
  document.querySelector('#out').textContent = 'Welcome ' + code
}
</script>`)
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  return 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/'
}

async function workspace(t: TestContext, secrets?: SecretStore) {
  const dir = mkdtempSync(join(tmpdir(), 'mellow-secret-vars-'))
  let server = await start(0, dir, { headless: true, secrets })
  t.after(async () => {
    await server.app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const api = async (path: string, body?: unknown, status = 200, method?: string) => {
    const response = await fetch(server.origin + '/api/' + path, {
      method: method ?? (body ? 'POST' : 'GET'),
      headers: { 'x-mellow': '1', ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    })
    const data = (await response.json()) as any
    assert.equal(response.status, status, JSON.stringify(data))
    return data
  }
  const until = async (id: string) => {
    for (let i = 0; i < 300; i++) {
      const run: Run = await api('runs/' + id)
      if (!['Queued', 'Running'].includes(run.status)) return run
      await delay(100)
    }
    assert.fail('Run timed out')
  }
  /** Stop the service so every workspace file is complete on disk, then start it again. */
  const restart = async () => {
    await server.app.close()
    server = await start(0, dir, { headless: true, secrets })
  }
  return { dir, api, until, restart, close: () => server.app.close() }
}

const signIn = (check: StepDraft): StepDraft[] => [
  { action: 'Open', target: '.', value: '' },
  { action: 'Fill', target: { by: 'label', value: 'Account code' }, value: '{{password}}' },
  { action: 'Click', target: { by: 'role', role: 'button', value: 'Sign in' }, value: '' },
  check,
]

test('secret-like variable names are offered for migration', () => {
  for (const name of [
    'password',
    'Password',
    'user_password',
    'newPassword',
    'pwd',
    'token',
    'accessToken',
    'api_key',
    'apiKey',
    'clientSecret',
    'card',
    'cardNumber',
    'card_number',
    'cvv',
    'pin',
    'otp',
  ])
    assert.ok(secretLike(name), name)
  for (const name of ['username', 'email', 'base_url', 'shipping', 'spinner', 'author', 'cardinal'])
    assert.ok(!secretLike(name), name)
  const envs: { id: string; variables?: Record<string, string> }[] = [
    { id: 'demo', variables: { password: 'x' } },
    { id: 'staging', variables: { username: 'ada', password: 'x', apiToken: 'y' } },
    { id: 'prod' },
  ]
  assert.deepEqual(migrationCandidates(envs, ['staging:apiToken'], ['demo']), [
    { env: 'staging', name: 'password' },
  ])
  // Recorded sensitive fields ({{name}} references) become secret variables; literals do not.
  const recorded = ['{{password}}', '\\{{not_a_variable}}', '{{username}}', '{{otp}}', 'ada']
  assert.deepEqual(recordedSecrets({ variables: { username: 'ada' } }, recorded), [
    'password',
    'otp',
  ])
  assert.deepEqual(recordedSecrets({ secrets: ['password'] }, ['{{password}}']), [])
})

test('the secret store keeps values by environment; a failed save changes nothing', async () => {
  let fail = false
  const inner = memorySecretStore()
  const vault = secretVault({
    ...inner,
    save: async (v) => {
      if (fail) throw Error('unavailable')
      return inner.save(v)
    },
  })
  await vault.update('a', { password: 'one', token: 'two' })
  await vault.update('b', { password: 'three' })
  await vault.update('a', { token: null }, ['password', 'token'])
  assert.deepEqual(await vault.values('a'), { password: 'one' })
  fail = true
  await assert.rejects(vault.update('a', { password: 'four' }), /unavailable/)
  assert.deepEqual(await vault.values('a'), { password: 'one' })
  fail = false
  // Names no longer listed as secrets lose their values.
  await vault.update('a', {}, [])
  await vault.remove('b')
  assert.equal(await inner.load(), undefined)
})

test('a secret variable stays out of the workspace, resolves in runs and is redacted', async (t) => {
  const url = await site(t)
  // As in Electron: the values live outside the workspace directory.
  const { dir, api, until, restart } = await workspace(t, memorySecretStore())
  const env: Env = await api('envs', {
    name: 'Staging',
    url,
    variables: { username: 'ada' },
    secrets: ['password'],
    secretValues: { password: SECRET },
  })
  assert.deepEqual(env.secrets, ['password'])
  assert.deepEqual(env.secretsSet, ['password'])
  assert.deepEqual(env.variables, { username: 'ada' })
  assertClean('the saved environment', JSON.stringify(env))
  // A secret is either plain or secret, and only secrets take secret values.
  await api('envs', { ...env, variables: { password: 'x' } }, 400)
  await api('envs', { ...env, secretValues: { username: 'x' } }, 400)

  const passing = await api('tests', {
    schema: SCHEMA_VERSION,
    name: 'Sign in',
    steps: signIn({ action: 'Check visible', target: { by: 'css', value: '#ok' }, value: '' }).map(
      createStep,
    ),
  })
  const passed = await until((await api('runs', { test: passing.id, env: env.id })).id)
  assert.equal(passed.status, 'Passed', JSON.stringify(passed.frames.map((f) => f.error)))

  const failing = await api('tests', {
    schema: SCHEMA_VERSION,
    name: 'Welcome',
    steps: signIn({
      action: 'Check text',
      target: { by: 'css', value: '#out' },
      value: 'Welcome back',
    }).map(createStep),
  })
  const failed = await until((await api('runs', { test: failing.id, env: env.id })).id)
  assert.equal(failed.status, 'Failed')
  assert.match(failed.frames.at(-1)!.actual!, /Welcome \[redacted\]/)
  assert.ok(failed.requests.some((r) => r.url.endsWith('/api/login/[redacted]')))
  for (const run of [passed, failed]) assertClean('run ' + run.test.name, JSON.stringify(run))
  assertClean('the state', JSON.stringify(await api('state')))

  // Replacing keeps one value; the editor is told only that it is set.
  const replaced: Env = await api('envs', { ...env, secretValues: { password: SECRET + '-2' } })
  assert.deepEqual(replaced.secretsSet, ['password'])
  await api('envs', { ...env, secretValues: { password: SECRET } })

  await restart()
  for (const f of files(dir)) assertClean(f, readFileSync(f).toString('latin1'))
  // Values survive a restart in the store, and Clear removes them.
  const [kept] = (await api('state')).envs.filter((e: Env) => e.id === env.id)
  assert.deepEqual(kept.secretsSet, ['password'])
  const cleared: Env = await api('envs', { ...kept, secretValues: { password: null } })
  assert.deepEqual([cleared.secrets, cleared.secretsSet], [['password'], []])
  const missing = await until((await api('runs', { test: passing.id, env: env.id })).id)
  assert.equal(missing.status, 'Failed')
  assert.match(JSON.stringify(missing), /Variable “password” is not set/)
})

test('plain variables named like secrets migrate out of the workspace on request', async (t) => {
  const url = await site(t)
  // `npm run dev`: the labelled file fallback, private to the current user.
  const { dir, api, until, restart } = await workspace(t)
  const env: Env = await api('envs', {
    name: 'Staging',
    url,
    variables: { username: 'ada', password: SECRET, cardNumber: '4111111111111111' },
  })
  await restart()
  const state = await api('state')
  assert.match(state.secretStore.label, /not the OS credential store/)
  assert.deepEqual(state.migrations, [
    { env: env.id, name: 'password' },
    { env: env.id, name: 'cardNumber' },
  ])
  const after = await api('envs/migrate', {
    migrate: [{ env: env.id, name: 'password' }],
    keep: [{ env: env.id, name: 'cardNumber' }],
  })
  assert.deepEqual(after.migrations, [])
  const [moved] = (await api('state')).envs.filter((e: Env) => e.id === env.id)
  assert.deepEqual(moved.variables, { username: 'ada', cardNumber: '4111111111111111' })
  assert.deepEqual([moved.secrets, moved.secretsSet], [['password'], ['password']])

  const saved = await api('tests', {
    schema: SCHEMA_VERSION,
    name: 'Sign in',
    steps: signIn({ action: 'Check visible', target: { by: 'css', value: '#ok' }, value: '' }).map(
      createStep,
    ),
  })
  assert.equal(
    (await until((await api('runs', { test: saved.id, env: env.id })).id)).status,
    'Passed',
  )

  await restart()
  const store = join(dir, secretsFile)
  // The former plain value is gone from the database file, free pages included.
  for (const f of files(dir)) if (f !== store) assertClean(f, readFileSync(f).toString('latin1'))
  assert.match(readFileSync(store, 'utf8'), new RegExp(SECRET))
  if (process.platform === 'win32') {
    const acl = execFileSync(join(process.env.SystemRoot!, 'System32', 'icacls.exe'), [store], {
      encoding: 'utf8',
    })
    assert.equal(acl.match(/:\(/g)?.length, 1, acl)
  } else assert.equal(statSync(store).mode & 0o777, 0o600)
  // Deleting the environment deletes its secrets; the file goes with the last one.
  await api('env/' + env.id, undefined, 200, 'DELETE')
  assert.throws(() => statSync(store), /ENOENT/)
})
