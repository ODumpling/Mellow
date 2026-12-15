import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'

// Private object storage for evidence. Two drivers: a filesystem directory (default; for dev,
// tests and single-host installs) and S3-compatible storage. Nothing here is served statically:
// objects are read only through short-lived signed links, which the API hands out after a project
// access check (cloud/routes/evidence.ts). Keys are namespaced per project, run and attempt
// (`evidenceKey`), so tenants never share a prefix.

export interface ObjectStore {
  readonly driver: 'fs' | 's3'
  put(key: string, body: Buffer): Promise<void>
  /** The object's bytes, or undefined when it does not exist. */
  get(key: string): Promise<Buffer | undefined>
  delete(keys: string[]): Promise<void>
  /** A link that downloads `key` until `expiresIn` seconds from now. `origin` is the API's public
   * origin, used by drivers that serve downloads through the API (fs). */
  signedUrl(key: string, expiresIn: number, origin: string): Promise<string>
  /** Set by drivers whose links are served by the API's download route (fs). */
  readonly signer?: Signer
}

const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
/** Object names inside an attempt's bundle: request chunks per scope and content-hashed images. */
export const objectName = /^(steps\/(\d{1,4}|setup|teardown)\.json\.gz|images\/[0-9a-f]{64}\.jpg)$/
const fullKey = new RegExp(
  `^projects/${uuid}/runs/${uuid}/attempts/${uuid}/` + objectName.source.slice(1, -1) + '$',
)
export const evidencePrefix = (project: string, run: string, attempt: string) =>
  `projects/${project}/runs/${run}/attempts/${attempt}/`
export const isEvidenceKey = (key: string) => fullKey.test(key)

/** Content type and encoding of an object, from its name. Request chunks are gzipped JSON. */
export function contentMeta(key: string) {
  return key.endsWith('.json.gz')
    ? { contentType: 'application/json', contentEncoding: 'gzip' as const }
    : { contentType: 'image/jpeg' }
}

// --- Signed links for drivers served through the API -------------------------------------------

export type Signer = {
  sign(key: string, expires: number): string
  verify(key: string, expires: number, sig: string): boolean
}

/** HMAC-SHA256 over the key and expiry (unix seconds). */
export function signer(secret: string | Buffer): Signer {
  const mac = (key: string, expires: number) =>
    createHmac('sha256', secret)
      .update(key + '\n' + expires)
      .digest()
  return {
    sign: (key, expires) => mac(key, expires).toString('base64url'),
    verify(key, expires, sig) {
      const want = mac(key, expires)
      const got = Buffer.from(sig, 'base64url')
      return got.length === want.length && timingSafeEqual(got, want)
    },
  }
}

/** Path of the unauthenticated download route that checks signed links (fs driver). */
export const downloadPath = '/evidence/'

/** A private directory. Downloads go through the API's signed download route. */
export function fsStore(root: string, sign: Signer): ObjectStore & { root: string } {
  root = resolve(root)
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const path = (key: string) => {
    const p = resolve(root, key)
    if (!/^[a-z0-9][a-z0-9/._-]*$/i.test(key) || key.includes('..') || !p.startsWith(root + sep))
      throw Error('Invalid object key')
    return p
  }
  return {
    driver: 'fs',
    root,
    signer: sign,
    async put(key, body) {
      const p = path(key)
      mkdirSync(dirname(p), { recursive: true, mode: 0o700 })
      writeFileSync(p, body, { mode: 0o600 })
    },
    async get(key) {
      try {
        return readFileSync(path(key))
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
        throw e
      }
    },
    async delete(keys) {
      for (const key of keys) {
        const p = path(key)
        rmSync(p, { force: true })
        // Remove directories left empty, up to the root.
        for (let d = dirname(p); d !== root; d = dirname(d))
          try {
            rmdirSync(d)
          } catch {
            break
          }
      }
    },
    async signedUrl(key, expiresIn, origin) {
      path(key)
      const expires = Math.floor(Date.now() / 1000) + expiresIn
      return (
        origin.replace(/\/$/, '') +
        downloadPath +
        key +
        '?expires=' +
        expires +
        '&signature=' +
        sign.sign(key, expires)
      )
    },
  }
}

// --- S3-compatible driver ----------------------------------------------------------------------
// UNTESTED against a live S3 service: no S3 is available in this repository's environment. The
// signature code is checked against AWS's published SigV4 query-string example (tests/evidence).
// Every request is a presigned URL (AWS Signature Version 4, query-string auth, UNSIGNED-PAYLOAD),
// so one signing function covers put, get, delete and download links.

export type S3Options = {
  bucket: string
  region: string
  accessKeyId: string
  secretAccessKey: string
  sessionToken?: string
  /** e.g. http://127.0.0.1:9000 for MinIO. Uses path-style URLs. Default: AWS virtual-hosted. */
  endpoint?: string
}

const rfc3986 = (s: string) =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')
const hmac = (key: string | Buffer, s: string) => createHmac('sha256', key).update(s).digest()

/** Presign `method` on `url` with SigV4 query-string authentication. */
export function presignS3(
  method: string,
  url: URL,
  o: Pick<S3Options, 'region' | 'accessKeyId' | 'secretAccessKey' | 'sessionToken'>,
  expiresIn: number,
  now = new Date(),
) {
  const amzDate = now.toISOString().replace(/[-:]|\.\d{3}/g, '')
  const day = amzDate.slice(0, 8)
  const scope = `${day}/${o.region}/s3/aws4_request`
  const params: [string, string][] = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', o.accessKeyId + '/' + scope],
    ['X-Amz-Date', amzDate],
    ['X-Amz-Expires', String(expiresIn)],
    ['X-Amz-SignedHeaders', 'host'],
    ...(o.sessionToken ? [['X-Amz-Security-Token', o.sessionToken] as [string, string]] : []),
  ]
  const query = params
    .map(([k, v]) => [rfc3986(k), rfc3986(v)])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => k + '=' + v)
    .join('&')
  const path = url.pathname
    .split('/')
    .map((s) => rfc3986(decodeURIComponent(s)))
    .join('/')
  const request = [method, path, query, 'host:' + url.host + '\n', 'host', 'UNSIGNED-PAYLOAD'].join(
    '\n',
  )
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(request)].join('\n')
  let key = hmac('AWS4' + o.secretAccessKey, day)
  for (const part of [o.region, 's3', 'aws4_request']) key = hmac(key, part)
  const signature = hmac(key, toSign).toString('hex')
  return `${url.origin}${path}?${query}&X-Amz-Signature=${signature}`
}

export function s3Store(o: S3Options): ObjectStore {
  const url = (key: string) =>
    new URL(
      o.endpoint
        ? o.endpoint.replace(/\/$/, '') + '/' + o.bucket + '/' + key
        : `https://${o.bucket}.s3.${o.region}.amazonaws.com/${key}`,
    )
  async function send(method: string, key: string, body?: Buffer) {
    const res = await fetch(presignS3(method, url(key), o, 60), {
      method,
      body: body && new Uint8Array(body),
      headers: body
        ? {
            'content-type': contentMeta(key).contentType,
            ...(contentMeta(key).contentEncoding ? { 'content-encoding': 'gzip' } : {}),
          }
        : undefined,
    })
    if (method === 'GET' && res.status === 404) return undefined
    if (!res.ok) throw Error(`S3 ${method} ${key} failed: ${res.status} ${await res.text()}`)
    return Buffer.from(await res.arrayBuffer())
  }
  return {
    driver: 's3',
    put: async (key, body) => void (await send('PUT', key, body)),
    get: (key) => send('GET', key),
    async delete(keys) {
      for (const key of keys) await send('DELETE', key)
    },
    signedUrl: async (key, expiresIn) => presignS3('GET', url(key), o, expiresIn),
  }
}

/** Evidence directory of the fs driver: CLOUD_STORAGE_DIR, default .mellow-evidence. */
export const storageDir = () => resolve(process.env.CLOUD_STORAGE_DIR || '.mellow-evidence')

/**
 * The store configured by the environment: S3 when CLOUD_S3_BUCKET is set (CLOUD_S3_REGION,
 * CLOUD_S3_ENDPOINT, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN), otherwise the
 * directory `dir`. Links of the fs driver are signed with CLOUD_SIGNING_KEY, or a random key per
 * process (links then stop working on restart, which is fine for five-minute links).
 */
export function storeFromEnv(dir: string, env = process.env): ObjectStore {
  if (env.CLOUD_S3_BUCKET) {
    if (!env.AWS_ACCESS_KEY_ID || !env.AWS_SECRET_ACCESS_KEY)
      throw Error('CLOUD_S3_BUCKET needs AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY')
    return s3Store({
      bucket: env.CLOUD_S3_BUCKET,
      region: env.CLOUD_S3_REGION || 'us-east-1',
      endpoint: env.CLOUD_S3_ENDPOINT || undefined,
      accessKeyId: env.AWS_ACCESS_KEY_ID,
      secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
      sessionToken: env.AWS_SESSION_TOKEN || undefined,
    })
  }
  if (env.CLOUD_SIGNING_KEY && env.CLOUD_SIGNING_KEY.length < 16)
    throw Error('CLOUD_SIGNING_KEY must be at least 16 characters')
  return fsStore(join(dir), signer(env.CLOUD_SIGNING_KEY || randomBytes(32)))
}
