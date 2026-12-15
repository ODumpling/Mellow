// The browser that runs tests locally (server/browser.ts) and how it compares with a cloud runner.

export type BrowserInfo = {
  /** MELLOW_BROWSER, an installed Chrome or Chromium, Playwright's managed Chromium, or nothing. */
  source: 'env' | 'installed' | 'managed' | 'none'
  name?: string
  path?: string
  version?: string
  /** Playwright's managed Chromium is downloaded. */
  managed: boolean
  /** The managed Chromium is downloading. */
  installing: boolean
  /** Why nothing could launch, or why the last download failed. */
  error?: string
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
