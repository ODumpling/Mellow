import { createServer, request as httpRequest } from 'node:http'
import { connect, type AddressInfo, type Socket } from 'node:net'
import type { BrowserContext, Route } from 'playwright'

// Destination guard for workers: a run may only reach its environment's allowed hosts.

/** True when `host` matches a pattern: exact, or `*.example.com` for any subdomain of it. */
export function hostMatches(host: string, patterns: string[]) {
  const h = host.toLowerCase().replace(/\.$/, '')
  return patterns.some((p) => (p.startsWith('*.') ? h.endsWith(p.slice(1)) : h === p))
}

/** Whether a URL may be loaded. data:, blob: and about: never leave the browser. */
export function urlAllowed(url: string, patterns: string[]) {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return false
  }
  if (['data:', 'blob:', 'about:'].includes(u.protocol)) return true
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(u.protocol)) return false
  return hostMatches(u.hostname.replace(/^\[|\]$/g, ''), patterns)
}

/**
 * Abort every request, navigation and WebSocket from `context` whose host is not allowed, and
 * report it to `onBlocked`. Install before opening pages. Create the context with
 * `serviceWorkers: 'block'`: Playwright cannot route requests a service worker serves. The guard
 * lasts for the context's lifetime; use a fresh context per run.
 */
export async function guardHosts(
  context: BrowserContext,
  allowedHosts: string[],
  onBlocked?: (url: string) => void,
): Promise<void> {
  const patterns = allowedHosts.map((h) => h.toLowerCase())
  const handler = (route: Route) => {
    const url = route.request().url()
    if (urlAllowed(url, patterns)) return route.fallback()
    onBlocked?.(url)
    return route.abort('blockedbyclient')
  }
  const blockedSocket = (url: URL) => !urlAllowed(url.href, patterns)
  await context.route('**/*', handler)
  await context.routeWebSocket(blockedSocket, (ws) => {
    onBlocked?.(ws.url())
    return ws.close({ code: 1008, reason: 'Host not allowed' })
  })
}

/**
 * A forward proxy on 127.0.0.1 that refuses every connection to a host outside the list. Routing
 * (`guardHosts`) does not see redirect hops, so an allowed host could redirect the browser anywhere;
 * the proxy sees every connection the context opens: CONNECT tunnels (https, wss) and absolute-form
 * HTTP requests, WebSocket upgrades included. Use one per attempt, pass `server` as the context's
 * `proxy`, and `close()` it with the attempt. Playwright sends loopback through a context proxy too
 * (`<-loopback>`), unless PLAYWRIGHT_DISABLE_FORCED_CHROMIUM_PROXIED_LOOPBACK is set.
 */
export async function egressProxy(allowedHosts: string[]) {
  const patterns = allowedHosts.map((h) => h.toLowerCase())
  const sockets = new Set<Socket>()
  const track = (s: Socket) => {
    sockets.add(s)
    s.on('error', () => s.destroy()).on('close', () => sockets.delete(s))
    return s
  }
  const allowedTarget = (authority: string) => {
    try {
      const u = new URL('http://' + authority)
      return hostMatches(u.hostname.replace(/^\[|\]$/g, ''), patterns) ? u : undefined
    } catch {
      return undefined
    }
  }
  const absolute = (url: string | undefined) =>
    url && /^(https?|wss?):\/\//i.test(url) && urlAllowed(url, patterns) ? new URL(url) : undefined
  const refuse = (socket: Socket) =>
    socket.end('HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\nconnection: close\r\n\r\n')
  const hopHeaders = /^(proxy-connection|proxy-authorization|connection|keep-alive)$/i
  const portOf = (u: URL) => Number(u.port) || (/^(https|wss):$/.test(u.protocol) ? 443 : 80)

  // A refused or failed plain-HTTP request drops the connection instead of answering: Chromium
  // would render a proxy-made 403 or 502 as a completed page, and the step would pass.
  const server = createServer((req, res) => {
    const u = absolute(req.url)
    if (!u) return void req.socket.destroy()
    const headers = Object.fromEntries(
      Object.entries(req.headers).filter(([name]) => !hopHeaders.test(name)),
    )
    const upstream = httpRequest(
      {
        host: u.hostname.replace(/^\[|\]$/g, ''),
        port: portOf(u),
        method: req.method,
        path: u.pathname + u.search,
        headers,
        agent: false,
      },
      (up) => {
        res.writeHead(up.statusCode ?? 502, up.rawHeaders)
        up.pipe(res)
      },
    )
    upstream.on('error', () => req.socket.destroy())
    res.on('close', () => upstream.destroy())
    req.pipe(upstream)
  })
  server.on('connection', track)
  // https and wss: a tunnel to the named host, opened only when that host is allowed.
  server.on('connect', (req, socket: Socket, head) => {
    const u = req.url ? allowedTarget(req.url) : undefined
    if (!u) return refuse(socket)
    const upstream = track(connect(portOf(u), u.hostname.replace(/^\[|\]$/g, '')))
    upstream.on('connect', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) upstream.write(head)
      upstream.pipe(socket).on('error', () => {})
      socket.pipe(upstream)
    })
    upstream.on('close', () => socket.destroy())
    socket.on('close', () => upstream.destroy())
  })
  // ws:// sent to the proxy in absolute form.
  server.on('upgrade', (req, socket: Socket, head) => {
    const u = absolute(req.url)
    if (!u) return refuse(socket)
    const upstream = track(connect(portOf(u), u.hostname.replace(/^\[|\]$/g, '')))
    upstream.on('connect', () => {
      const lines = [req.method + ' ' + u.pathname + u.search + ' HTTP/1.1']
      for (let i = 0; i < req.rawHeaders.length; i += 2)
        if (!/^proxy-/i.test(req.rawHeaders[i]))
          lines.push(req.rawHeaders[i] + ': ' + req.rawHeaders[i + 1])
      upstream.write(lines.join('\r\n') + '\r\n\r\n')
      if (head.length) upstream.write(head)
      upstream.pipe(socket)
      socket.pipe(upstream)
    })
    upstream.on('close', () => socket.destroy())
    socket.on('close', () => upstream.destroy())
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  return {
    server: 'http://127.0.0.1:' + (server.address() as AddressInfo).port,
    async close() {
      for (const s of sockets) s.destroy()
      await new Promise<void>((done) => server.close(() => done()))
    },
  }
}
