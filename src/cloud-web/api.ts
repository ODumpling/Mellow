import type { CloudMe } from '../cloud.ts'

const TOKEN_KEY = 'mellow.cloud.token'

export type CloudApiFn = <T = any>(path: string, data?: unknown, method?: string) => Promise<T>

export function getStoredToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY)
  } catch {
    return null
  }
}

export function setStoredToken(token: string | null) {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token)
    else localStorage.removeItem(TOKEN_KEY)
  } catch {}
}

export class CloudApiError extends Error {
  status: number
  body: any
  constructor(message: string, status: number, body?: any) {
    super(message)
    this.status = status
    this.body = body
  }
}

/** Direct fetch against the Mellow Cloud `/v1` API. */
export async function cloudRequest<T = any>(
  path: string,
  options: {
    token?: string | null
    data?: unknown
    method?: string
    onUnauthorized?: () => void
  } = {},
): Promise<T> {
  const clean = path.replace(/^\/+/, '').replace(/^v1\//, '')
  const method = options.method ?? (options.data === undefined ? 'GET' : 'POST')
  const headers: Record<string, string> = {}
  if (options.token) headers.authorization = 'Bearer ' + options.token
  if (options.data !== undefined) headers['content-type'] = 'application/json'

  const res = await fetch('/v1/' + clean, {
    method,
    headers,
    body: options.data !== undefined ? JSON.stringify(options.data) : undefined,
  })
  const text = await res.text()
  let body: any = {}
  try {
    body = text ? JSON.parse(text) : {}
  } catch {
    body = { message: text }
  }
  if (!res.ok) {
    if (res.status === 401 && options.token && options.onUnauthorized) options.onUnauthorized()
    throw new CloudApiError(body?.message || `Request failed (${res.status})`, res.status, body)
  }
  return body as T
}

/**
 * Create a bound API helper that supports both `/v1/...` paths AND the `cloud/...` paths
 * used by shared components (`CloudRuns`, `CloudEnvironments`, `CloudRetention`, `CloudReport`,
 * `CloudCompare`).
 */
export function createCloudApi(token: string, onUnauthorized: () => void): CloudApiFn {
  return async <T = any>(url: string, data?: unknown, method?: string): Promise<T> => {
    const normalized = url.replace(/^\/+/, '').replace(/^cloud\//, '')
    return cloudRequest<T>(normalized, { token, data, method, onUnauthorized })
  }
}

export function createEventsRequest(token: string) {
  return (runId: string) => ({
    url: '/v1/runs/' + runId + '/events',
    headers: { authorization: 'Bearer ' + token },
  })
}

export type Session = CloudMe & { token: string }
