import { useEffect, useState } from 'react'
import { Download, MonitorX } from 'lucide-react'
import { runnerBrowser, versionMismatch, type BrowserInfo } from './browser'

// The local browser (server/browser.ts): a download offer when none is found, and a highlighted
// line when a cloud attempt ran another browser version than local runs use.

type Api = <T = any>(url: string, data?: unknown, method?: string) => Promise<T>

// One request per page load, shared by every component that shows the local browser; a newer
// answer (e.g. after a download) reaches all of them.
let shared: Promise<BrowserInfo> | undefined
const listeners = new Set<(b: BrowserInfo) => void>()
const publish = (b: BrowserInfo) => {
  shared = Promise.resolve(b)
  listeners.forEach((l) => l(b))
}
function useLocalBrowser(api: Api) {
  const [info, setInfo] = useState<BrowserInfo>()
  useEffect(() => {
    listeners.add(setInfo)
    ;(shared ??= api<BrowserInfo>('browser')).then(setInfo, () => (shared = undefined))
    return () => void listeners.delete(setInfo)
  }, [])
  return [info, publish] as const
}

export const browserName = (b: { name?: string; version?: string }) =>
  [b.name, b.version].filter(Boolean).join(' ')

/** Shown when no compatible browser was found: offers Playwright's managed Chromium. */
export function BrowserNotice({ api }: { api: Api }) {
  const [info, set] = useLocalBrowser(api)
  useEffect(() => {
    if (!info?.installing) return
    const t = setTimeout(() => api<BrowserInfo>('browser').then(set, () => {}), 2000)
    return () => clearTimeout(t)
  }, [info])
  if (!info || info.source !== 'none') return null
  return (
    <div className="row env warn" role="status">
      <MonitorX aria-hidden />
      <div className="grow">
        No compatible Chrome or Chromium found
        <label>
          {info.installing
            ? 'Downloading Chromium (about 150 MB)…'
            : 'Runs need a browser. Mellow can download its own Chromium (about 150 MB).'}
        </label>
        {info.error && !info.installing && <label className="stop">{info.error}</label>}
      </div>
      <button
        className="primary"
        disabled={info.installing}
        onClick={() => api<BrowserInfo>('browser/install', {}).then(set, () => {})}
      >
        <Download /> Download Chromium
      </button>
    </div>
  )
}

/** The local browser, e.g. "Google Chrome 159.0.8154.59", once known. */
export function LocalBrowser({ api, fallback }: { api: Api; fallback: string }) {
  const [info] = useLocalBrowser(api)
  return <>{info?.version ? browserName(info) : fallback}</>
}

/** Highlights a cloud runner's browser version that differs from the local one. */
export function BrowserMismatch({ api, runner }: { api: Api; runner: string | null }) {
  const [info] = useLocalBrowser(api)
  const cloud = runnerBrowser(runner)
  const kind = versionMismatch(info?.version, cloud)
  if (!kind || !info) return null
  return (
    <label className={'mismatch ' + kind} role="note">
      Browser versions differ: cloud Chromium {cloud} · local {browserName(info)}
    </label>
  )
}
