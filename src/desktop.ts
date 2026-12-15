// Set by desktop/preload.cjs. Absent in a plain browser.
declare global {
  interface Window {
    mellowDesktop?: { platform: string; setTheme(theme: 'system' | 'light' | 'dark'): void }
  }
}

interface WindowControlsOverlay extends EventTarget {
  readonly visible: boolean
}

const desktop = typeof window === 'undefined' ? undefined : window.mellowDesktop
export const isElectron = desktop !== undefined
export const isMac = desktop?.platform === 'darwin'

/** Electron follows the app's theme, so the native window buttons match the page. */
export function setNativeTheme(theme: 'system' | 'light' | 'dark') {
  desktop?.setTheme(theme)
}

/** Marks <html> with `.electron`, and with `.wco` while Windows/Linux draw window buttons over it. */
export function syncDesktopClasses() {
  const root = document.documentElement
  root.classList.toggle('electron', isElectron)
  const overlay = (navigator as Navigator & { windowControlsOverlay?: WindowControlsOverlay })
    .windowControlsOverlay
  const update = () => root.classList.toggle('wco', !!overlay?.visible)
  update()
  overlay?.addEventListener('geometrychange', update)
}
