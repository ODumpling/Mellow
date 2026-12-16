import { useEffect, useState } from 'react'
import { Download, MonitorX } from 'lucide-react'
import { runnerBrowser, versionMismatch, type BrowserInfo, type BrowserPreference } from './browser'

// The local browser (server/browser.ts): a download offer when none is found, the browser and
// profile choice in Settings, and a highlighted line when a cloud attempt ran another browser
// version than local runs use.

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

export const browserName = (b: { name?: string; version?: string; profile?: string }) =>
  [b.name, b.version].filter(Boolean).join(' ') + (b.profile ? ' · ' + b.profile : '')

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
            : 'Runs need a browser. Vesper can download its own Chromium (about 150 MB).'}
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

/**
 * Settings: the browser that local runs, the recorder and the picker open (automatic, or one that
 * is installed), and which of its profiles they start from.
 */
export function BrowserSettings({ api }: { api: Api }) {
  const [info, set] = useLocalBrowser(api)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  if (!info) return null
  const choose = (p: BrowserPreference) => {
    setSaving(true)
    setError('')
    api<BrowserInfo>('browser', p, 'PUT')
      .then(set, (e) => setError((e as Error).message))
      .finally(() => setSaving(false))
  }
  const { preference: chosen, options } = info
  const env = info.source === 'env'
  const browser = options.find((o) => o.id === chosen.browser)
  const profile = browser?.profiles.find((p) => p.id === chosen.profile)
  return (
    <>
      <div className="settings-row">
        <div>
          <strong>Test browser</strong>
          <span>
            {env
              ? 'Set by MELLOW_BROWSER'
              : chosen.browser && !browser
                ? 'The chosen browser is no longer installed, so Vesper chooses automatically'
                : chosen.browser
                  ? 'Runs, recording and the picker open this browser'
                  : 'Chrome or Chromium when installed, else Vesper Chromium, else Microsoft Edge'}
          </span>
        </div>
        <select
          aria-label="Test browser"
          disabled={saving || env}
          value={chosen.browser ?? ''}
          onChange={(e) =>
            choose({ browser: (e.target.value || undefined) as BrowserPreference['browser'] })
          }
        >
          <option value="">Automatic</option>
          {options.map((o) => (
            <option key={o.id} value={o.id}>
              {o.name}
            </option>
          ))}
          {chosen.browser && !browser && (
            <option value={chosen.browser} disabled>
              Not installed
            </option>
          )}
        </select>
      </div>
      <div className="settings-row">
        <div>
          <strong>Browser profile</strong>
          <span>
            {!browser || env
              ? 'Choose Google Chrome or Microsoft Edge to use one of its profiles'
              : !browser.profiles.length
                ? browser.id === 'managed'
                  ? 'Vesper Chromium has no profiles of its own'
                  : browser.name + ' has no profiles yet'
                : !profile
                  ? 'Each run starts signed out, with a fresh profile'
                  : browser.signInsProtected
                    ? 'Each run starts from a copy of this profile with its settings and site data, but signed out: ' +
                      browser.name +
                      ' only unlocks its sign-ins in its own window. The profile itself never changes.'
                    : 'Each run starts from a copy of this profile, with its sign-ins and settings. Close ' +
                      browser.name +
                      ' before running; the profile itself never changes.'}
          </span>
          {error && <label className="stop">{error}</label>}
        </div>
        <select
          aria-label="Browser profile"
          disabled={saving || env || !browser?.profiles.length}
          value={profile?.id ?? ''}
          onChange={(e) =>
            choose({ browser: chosen.browser, profile: e.target.value || undefined })
          }
        >
          <option value="">Fresh profile</option>
          {browser?.profiles.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name + (p.email ? ' (' + p.email + ')' : '')}
            </option>
          ))}
        </select>
      </div>
    </>
  )
}
