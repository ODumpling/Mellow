// The browser that runs tests locally (server/browser.ts) and how it compares with a cloud runner.

/** An installed browser the tester can choose. */
export type BrowserId = 'chrome' | 'msedge' | 'chromium'
/** A profile of an installed browser: `id` is its folder, e.g. `Default` or `Profile 1`. */
export type BrowserProfile = { id: string; name: string; email?: string }
/**
 * A browser that can be chosen in Settings; `managed` is Playwright's own Chromium.
 * `signInsProtected`: its sign-ins only work in its own data folder, so a copied profile used
 * for runs starts signed out (app-bound encryption).
 */
export type BrowserOption = {
  id: BrowserId | 'managed'
  name: string
  profiles: BrowserProfile[]
  signInsProtected?: boolean
}
/** The choice in Settings. No browser chooses automatically; no profile starts a fresh one. */
export type BrowserPreference = { browser?: BrowserOption['id']; profile?: string }

export type BrowserInfo = {
  /** MELLOW_BROWSER, an installed browser, Playwright's managed Chromium, or nothing. */
  source: 'env' | 'installed' | 'managed' | 'none'
  name?: string
  path?: string
  version?: string
  /** The name of the profile local runs start from, when one is chosen. */
  profile?: string
  /** Playwright's managed Chromium is downloaded. */
  managed: boolean
  /** The managed Chromium is downloading. */
  installing: boolean
  /** Why nothing could launch, or why the last download failed. */
  error?: string
  /** The browsers that can be chosen, with their profiles. */
  options: BrowserOption[]
  preference: BrowserPreference
}

/** The Chromium version in a cloud runner string, e.g. `mellow/0.1.0 chromium/140.0.7339.16`. */
export const runnerBrowser = (runner: string | null | undefined) =>
  runner?.match(/chromium\/(\S+)/)?.[1]

/**
 * How a cloud attempt's browser compares with the local one: undefined when either is unknown,
 * `major` when the major versions differ, `minor` for any other difference.
 */
export function versionMismatch(local: string | undefined, cloud: string | undefined) {
  if (!local || !cloud || local === cloud) return undefined
  return local.split('.')[0] === cloud.split('.')[0] ? ('minor' as const) : ('major' as const)
}
