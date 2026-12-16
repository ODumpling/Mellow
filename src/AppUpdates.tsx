import { useEffect, useState } from 'react'
import { updates, type UpdateStatus } from './desktop'

// Settings > System: the app's version, and in installed desktop builds a button that checks for,
// or restarts into, a newer version (desktop/updates.cjs).

const describe = (s: UpdateStatus | undefined) =>
  !updates
    ? 'Updates come with the desktop app'
    : !s
      ? ''
      : s.state === 'disabled'
        ? 'Updates are off in development builds'
        : s.state === 'checking'
          ? 'Checking for updates…'
          : s.state === 'latest'
            ? 'You have the latest version'
            : s.state === 'downloading'
              ? 'Downloading version ' + s.version + '…'
              : s.state === 'ready'
                ? 'Version ' + s.version + ' installs when you restart'
                : s.state === 'error'
                  ? 'Could not check for updates: ' + s.error
                  : 'Vesper checks for updates automatically'

export function AppUpdates() {
  const [status, setStatus] = useState<UpdateStatus>()
  useEffect(() => {
    if (!updates) return
    updates.status().then(setStatus, () => {})
    return updates.onStatus(setStatus)
  }, [])
  const ready = status?.state === 'ready'
  return (
    <div className="settings-row">
      <div>
        <strong>Version {__APP_VERSION__}</strong>
        <span role="status">{describe(status)}</span>
      </div>
      {updates && (
        <button
          type="button"
          className={ready ? 'primary' : undefined}
          disabled={!status || ['disabled', 'checking', 'downloading'].includes(status.state)}
          onClick={() =>
            ready ? void updates!.install() : updates!.check().then(setStatus, () => {})
          }
        >
          {ready ? 'Restart to update' : 'Check for updates'}
        </button>
      )}
    </div>
  )
}
