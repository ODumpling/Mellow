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
