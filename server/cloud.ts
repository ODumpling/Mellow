import type { FastifyInstance, FastifyReply } from 'fastify'
import { Readable } from 'node:stream'
import { execFileSync } from 'node:child_process'
import { win32 } from 'node:path'
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { z } from 'zod'
import type { Version, VersionInfo } from '../src/publishing.ts'
import {
  signIn,
  type CloudListing,
  type CloudMe,
  type CloudStatus,
  type CloudTest,
  type Upload,
} from '../src/cloud.ts'

// Sync with the cloud API (cloud/): upload published versions, list cloud versions and pull them.
// Drafts never leave the workspace. The API token is kept by an injectable credential store:
// Electron passes one backed by the OS credential store; `npm run dev` and tests use the
// clearly labelled file and memory fallbacks below.

/** `session`: the token came from signing in, so disconnecting signs out (revokes it). */
export type Credentials = { url: string; token: string; session?: boolean }

/** A value kept outside the workspace: the cloud credentials, or secret variable values. */
export interface Keeper<T> {
  /** Shown in the UI, e.g. "macOS Keychain (Electron safeStorage)". */
  readonly label: string
  /** True only when backed by the operating system's credential store. */
  readonly secure: boolean
  load(): Promise<T | undefined>
  save(value: T): Promise<void>
  clear(): Promise<void>
}
export type CredentialStore = Keeper<Credentials>

/** An in-memory value, forgotten on restart. For tests. */
export function memoryStore<T = Credentials>(): Keeper<T> {
  let c: T | undefined
  return {
    label: 'Memory (not the OS credential store)',
    secure: false,
    load: async () => c,
    save: async (next) => void (c = next),
    clear: async () => void (c = undefined),
  }
}

/**
 * Plain-text JSON file readable only by the current user. Fallback outside Electron. File modes
 * do nothing on Windows, so there the file's ACL is replaced by one granting only the current
 * user, before the value is written to it. `what` names the file in errors.
 */
export function fileStore<T = Credentials>(path: string, what = 'credentials'): Keeper<T> {
  return {
    label: 'Plain file in the workspace (not the OS credential store)',
    secure: false,
    load: async () => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : undefined),
    async save(c) {
      if (process.platform === 'win32') {
        writeFileSync(path, '')
        try {
          restrictToCurrentUser(path)
        } catch (e) {
          rmSync(path, { force: true })
          throw Error('Could not make the ' + what + ' file private: ' + (e as Error).message)
        }
      }
      writeFileSync(path, JSON.stringify(c), { mode: 0o600 })
      chmodSync(path, 0o600)
    },
    clear: async () => rmSync(path, { force: true }),
  }
}

let currentSid: string | undefined
/** Windows: drop inherited permissions and grant full control to the current user's SID alone. */
export function restrictToCurrentUser(path: string) {
  // By full path: Git Bash and similar shells put a POSIX `whoami` first on PATH.
  const system32 = win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32')
  currentSid ??= /"(S-1-[\d-]+)"/.exec(
    execFileSync(win32.join(system32, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], {
      encoding: 'utf8',
      windowsHide: true,
    }),
  )?.[1]
  if (!currentSid) throw Error('the current user has no SID')
  execFileSync(
    win32.join(system32, 'icacls.exe'),
    [path, '/inheritance:r', '/grant:r', '*' + currentSid + ':F'],
    { stdio: 'ignore', windowsHide: true },
  )
}

export type Port = {
  postMessage(message: unknown): void
  on(event: 'message', listener: (e: { data: any }) => void): void
}
/** Message IDs, unique across every store on the port so replies reach the store that asked. */
let next = 0
/**
 * A value kept by the Electron main process, which encrypts it with safeStorage (the macOS
 * Keychain, Windows DPAPI or the Linux secret service). Used by the utility process that runs this
 * service, which cannot reach safeStorage itself. `channel` names the value in messages to the
 * main process (desktop/main.cjs): `credentials` or `secrets`. `project` names the project whose
 * value it is (server/projects.ts); the main process keeps each project's in its own directory.
 */
export function electronStore<T = Credentials>(
  port: Port,
  label: string,
  channel = 'credentials',
  project?: string,
): Keeper<T> {
  const waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()
  port.on('message', ({ data }) => {
    const reply = data?.[channel]
    const w = reply && waiting.get(reply.id)
    if (!w) return
    waiting.delete(reply.id)
    if (reply.error) w.reject(Error(reply.error))
    else w.resolve(reply.value ?? undefined)
  })
  const ask = (op: 'load' | 'save' | 'clear', value?: T) =>
    new Promise<any>((resolve, reject) => {
      const id = ++next
      waiting.set(id, { resolve, reject })
      port.postMessage({ [channel]: { id, op, value, ...(project ? { project } : {}) } })
    })
  return {
    label,
    secure: true,
    load: () => ask('load'),
    save: (c) => ask('save', c),
    clear: () => ask('clear'),
  }
}

const apiUrl = z
  .url({ protocol: /^https?$/, message: 'Enter the cloud API URL, e.g. http://127.0.0.1:4180' })
  .transform((u) => u.replace(/\/+$/, ''))
const settings = z.object({ url: apiUrl, token: z.string().trim().min(1, 'Enter an API token') })

/** Error from the cloud API, with its HTTP status (0 when unreachable). */
export class CloudError extends Error {
  constructor(
    message: string,
    readonly status = 0,
    /** The rest of the cloud's JSON reply, e.g. the projects to choose from when signing in. */
    readonly body: Record<string, unknown> = {},
  ) {
    super(message)
  }
}

/** Minimal client for the cloud API. */
export function cloudClient({ url, token }: Credentials) {
  async function call<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
    let res: Response
    try {
      res = await fetch(url + '/v1' + path, {
        method,
        headers: {
          authorization: 'Bearer ' + token,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      })
    } catch (e) {
      throw new CloudError('Cannot reach the cloud at ' + url + ': ' + (e as Error).message)
    }
    const data = await res.json().catch(() => ({}))
    if (!res.ok)
      throw new CloudError(
        data.message || 'Cloud request failed (' + res.status + ')',
        res.status,
        data,
      )
    return data as T
  }
  /** GET a binary resource under /v1, following redirects (signed evidence links). */
  async function download(path: string) {
    let res: Response
    try {
      res = await fetch(url + '/v1' + path, {
        headers: { authorization: 'Bearer ' + token },
        signal: AbortSignal.timeout(30_000),
      })
    } catch (e) {
      throw new CloudError('Cannot reach the cloud at ' + url + ': ' + (e as Error).message)
    }
    if (!res.ok) {
      const data = await res.json().catch(() => ({}))
      throw new CloudError(data.message || 'Cloud request failed (' + res.status + ')', res.status)
    }
    // fetch already undid any content-encoding (gzipped request chunks).
    return {
      type: res.headers.get('content-type') ?? 'application/octet-stream',
      body: Buffer.from(await res.arrayBuffer()),
    }
  }
  return {
    /** Any API path under /v1, e.g. for the environment pass-through routes. */
    call,
    download,
    /** Open a server-sent event stream under /v1. The caller reads and cancels the body. */
    async stream(path: string, signal: AbortSignal) {
      let res: Response
      try {
        res = await fetch(url + '/v1' + path, {
          headers: { authorization: 'Bearer ' + token, accept: 'text/event-stream' },
          signal,
        })
      } catch (e) {
        throw new CloudError('Cannot reach the cloud at ' + url + ': ' + (e as Error).message)
      }
      if (!res.ok || !res.body) {
        const data = await res.json().catch(() => ({}))
        throw new CloudError(
          data.message || 'Cloud request failed (' + res.status + ')',
          res.status,
        )
      }
      return res.body
    },
    project: () => call<{ id: string; name: string }>('/project'),
    me: () => call<CloudMe>('/me'),
    tests: () => call<CloudTest[]>('/tests'),
    version: (test: string, n: number) =>
      call<Version>('/tests/' + encodeURIComponent(test) + '/versions/' + n),
    upload: async (v: Version) => {
      const result = await call<{ status: 'uploaded' | 'exists'; version: VersionInfo }>(
        '/tests/' + encodeURIComponent(v.test) + '/versions/' + v.number,
        'PUT',
        v,
      )
      if (v.cases && (!result.version.cases || result.version.schema !== v.schema))
        throw new CloudError(
          'The cloud service did not confirm this case table. Update the service before running it.',
        )
      return result
    },
  }
}

type Versions = {
  all: (test: string) => Version[]
  held: (test: string) => number[]
  latest: (test: string) => number | undefined
  pull: (v: Version) => { test: unknown; added: boolean }
}

/** Local routes for the cloud connection, plus `upload` for the publish route. */
export function cloudSync(
  app: FastifyInstance,
  store: CredentialStore,
  versions: Versions,
  exists: (test: string) => boolean,
) {
  /** Who the saved token acts for, resolved from `/v1/me` once per token (e.g. after a restart). */
  let me: (CloudMe & { token: string }) | undefined
  /** Credential writes run one at a time, so a compare-and-clear cannot interleave with a save. */
  let writes = Promise.resolve()
  function serial<T>(write: () => Promise<T>) {
    const done = writes.then(write)
    writes = done.then(
      () => {},
      () => {},
    )
    return done
  }
  async function client() {
    const c = await store.load()
    if (!c) throw Error('Connect to the cloud first')
    return cloudClient(c)
  }
  async function status(): Promise<CloudStatus> {
    let c = await store.load()
    if (c && me?.token !== c.token) {
      me = undefined
      try {
        me = { ...(await cloudClient(c).me()), token: c.token }
      } catch (e) {
        // A revoked or invalid token is signed out; an unreachable cloud keeps the connection.
        // Only if it is still the saved token: a sign-in may have replaced it meanwhile.
        if (e instanceof CloudError && e.status === 401) {
          const rejected = c.token
          await serial(async () => {
            if ((await store.load())?.token === rejected) await store.clear()
          })
          c = await store.load()
        }
      }
    }
    return {
      url: c?.url,
      ...(c && me
        ? { project: me.project.name, user: me.user.email ?? me.user.name, role: me.role }
        : {}),
      store: store.label,
      secure: store.secure,
    }
  }

  /** Upload a version after publishing. Undefined when not connected; never throws. */
  async function upload(v: Version): Promise<Upload | undefined> {
    const c = await store.load().catch(() => undefined)
    if (!c) return undefined
    try {
      const r = await cloudClient(c).upload(v)
      return { ok: true, status: r.status }
    } catch (e) {
      return { ok: false, message: (e as Error).message }
    }
  }

  app.get('/api/cloud', status)
  /** Verify the URL and token against the API, then store them. */
  app.post('/api/cloud', async (req) => {
    const c = settings.parse(req.body)
    me = { ...(await cloudClient(c).me()), token: c.token }
    await serial(() => store.save(c))
    return status()
  })
  /** Sign in with email and password; the cloud issues a token, kept like a pasted one. A user of
   * several projects gets 409 with `projects` to choose from. */
  app.post('/api/cloud/sign-in', async (req, reply) => {
    const { url, ...body } = signIn.extend({ url: apiUrl }).parse(req.body)
    try {
      const r = await cloudClient({ url, token: '' }).call<CloudMe & { token: string }>(
        '/sign-in',
        'POST',
        body,
      )
      await serial(() => store.save({ url, token: r.token, session: true }))
      me = { user: r.user, project: r.project, role: r.role, token: r.token }
      return status()
    } catch (e) {
      if (e instanceof CloudError && e.status)
        return reply.code(e.status).send({ ...e.body, message: e.message })
      throw e
    }
  })
  /** Forget the credentials; a signed-in session is also signed out in the cloud. */
  app.delete('/api/cloud', async () => {
    const c = await store.load().catch(() => undefined)
    if (c?.session)
      await cloudClient(c)
        .call('/sign-out', 'POST', {})
        .catch(() => {})
    await serial(() => store.clear())
    me = undefined
    return status()
  })
  /** Cloud tests and versions, with which of them this workspace holds. */
  app.get('/api/cloud/tests', async () =>
    (await (await client()).tests()).map((t): CloudListing => ({
      ...t,
      local: exists(t.id) ? (versions.latest(t.id) ?? 0) : undefined,
      pulled: versions.held(t.id),
    })),
  )
  app.post('/api/cloud/pull', async (req) => {
    const { test, number } = z
      .object({ test: z.string().min(1), number: z.number().int().min(1) })
      .parse(req.body)
    return versions.pull(await (await client()).version(test, number))
  })
  /** Upload every local version of a test, e.g. after a failed upload. Already uploaded ones match. */
  app.post('/api/cloud/push', async (req) => {
    const { test } = z.object({ test: z.string().min(1) }).parse(req.body)
    const c = await client()
    const out = { uploaded: 0, exists: 0 }
    for (const v of versions.all(test).reverse()) out[(await c.upload(v)).status]++
    return out
  })
  /** Cloud environments, passed through unchanged. The API never holds secret values. */
  app.route({
    method: ['GET', 'POST', 'PUT', 'DELETE'],
    url: '/api/cloud/environments*',
    handler: async (req) =>
      (await client()).call(req.url.slice('/api/cloud'.length), req.method, req.body ?? undefined),
  })
  /** Evidence of a cloud attempt: the manifest with every object's link pointing at the route
   * below, which fetches the object through its short-lived signed link. */
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  // Object names of a bundle (cloud/storage.ts objectName).
  const objectName = /^(steps\/(\d{1,4}|setup|teardown)\.json\.gz|images\/[0-9a-f]{64}\.jpg)$/
  // Keep the cloud's status (404 for another project's attempt) instead of the generic 400.
  const relay = (reply: FastifyReply, e: unknown) => {
    if (e instanceof CloudError && e.status)
      return reply.code(e.status).send({ message: e.message })
    throw e
  }
  const evidencePath = (p: { runId: string; attemptId: string }) => {
    if (!uuid.test(p.runId) || !uuid.test(p.attemptId))
      throw new CloudError('Attempt not found', 404)
    return '/runs/' + p.runId + '/attempts/' + p.attemptId + '/evidence'
  }
  type Attempt = { Params: { runId: string; attemptId: string; '*'?: string } }
  app.get<Attempt>('/api/cloud/runs/:runId/attempts/:attemptId/evidence', async (req, reply) => {
    try {
      const path = evidencePath(req.params)
      const m = await (await client()).call<{ objects?: { name: string; url: string }[] }>(path)
      for (const o of m.objects ?? []) o.url = '/api/cloud' + path + '/' + o.name
      return m
    } catch (e) {
      return relay(reply, e)
    }
  })
  app.get<Attempt>('/api/cloud/runs/:runId/attempts/:attemptId/evidence/*', async (req, reply) => {
    try {
      const name = req.params['*'] ?? ''
      if (!objectName.test(name)) throw new CloudError('Evidence object not found', 404)
      const o = await (await client()).download(evidencePath(req.params) + '/' + name)
      return reply.header('content-type', o.type).header('cache-control', 'no-store').send(o.body)
    } catch (e) {
      return relay(reply, e)
    }
  })
  /** Retention settings, purges of selected runs and the purge log (admins; the cloud checks). */
  app.route({
    method: ['GET', 'PUT'],
    url: '/api/cloud/retention',
    handler: async (req) => (await client()).call('/retention', req.method, req.body ?? undefined),
  })
  app.post('/api/cloud/purge', async (req) => (await client()).call('/purge', 'POST', req.body))
  app.get('/api/cloud/purges', async () => (await client()).call('/purges'))
  /** Delete a test in the cloud. Its reports stay until retention removes them. */
  app.delete<{ Params: { id: string } }>('/api/cloud/tests/:id', async (req) =>
    (await client()).call('/tests/' + encodeURIComponent(req.params.id), 'DELETE'),
  )
  /** Suites, read only here. */
  app.get('/api/cloud/suites', async () => (await client()).call('/suites'))
  /** Cloud runs: list, preview, start and read, passed through unchanged. */
  app.route({
    method: ['GET', 'POST'],
    url: '/api/cloud/runs*',
    handler: async (req) =>
      (await client()).call(req.url.slice('/api/cloud'.length), req.method, req.body ?? undefined),
  })
  /** Two attempts side by side, and attempts of a test to choose from. Read only. */
  app.get('/api/cloud/compare*', async (req, reply) => {
    try {
      return await (await client()).call(req.url.slice('/api/cloud'.length))
    } catch (e) {
      return relay(reply, e)
    }
  })
  /** Live run progress: the cloud's server-sent events, streamed through as they arrive. */
  app.get<{ Params: { id: string } }>('/api/cloud/runs/:id/events', async (req, reply) => {
    const abort = new AbortController()
    // The response closes when the run ends or the app disconnects; stop reading upstream then.
    // Listen before waiting for upstream, so an app that leaves early closes it too.
    reply.raw.on('close', () => abort.abort())
    const body = await (
      await client()
    ).stream('/runs/' + encodeURIComponent(req.params.id) + '/events', abort.signal)
    if (abort.signal.aborted) {
      await body.cancel().catch(() => {})
      reply.hijack()
      return
    }
    return reply
      .header('content-type', 'text/event-stream; charset=utf-8')
      .header('cache-control', 'no-store')
      .header('x-accel-buffering', 'no')
      .send(Readable.fromWeb(body as never).on('error', () => {}))
  })
  return { upload }
}
