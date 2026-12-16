// Updates for installed builds, from the GitHub releases `npm run release:mac` publishes
// (electron-builder.yml). The app checks on start and every few hours, downloads a newer version
// in the background and offers to restart; declined, it installs when the app next quits.
// Mellow > Check for Updates… and Settings > System check on demand. Settings shows the updater's
// state (mellow:update-* below). Development runs (`npm run desktop`) never update.
const { app, dialog, ipcMain, BrowserWindow, Menu } = require('electron')
const { autoUpdater } = require('electron-updater')

const CHECK_EVERY_MS = 4 * 60 * 60 * 1000

// What Settings shows: disabled (no updates in this build), idle, checking, latest, downloading
// (version), ready (version, installs on restart) or error (message).
let status = { state: 'disabled' }
let checkNow = async () => status
let installNow = async () => {}
const setStatus = (next) => {
  status = next
  for (const win of BrowserWindow.getAllWindows())
    if (!win.isDestroyed()) win.webContents.send('mellow:update-status', status)
}
ipcMain.handle('mellow:update-status', () => status)
ipcMain.handle('mellow:update-check', () => checkNow())
ipcMain.handle('mellow:update-install', () => installNow())

/**
 * `stop` ends the local service before the app quits to install, so it is not killed mid-write.
 * Returns false when updates are off: an unpackaged app, the smoke test or MELLOW_NO_UPDATES=1.
 */
function setupUpdates({ stop, smoke }) {
  if (!app.isPackaged || smoke || process.env.MELLOW_NO_UPDATES === '1') return false
  // Defensive: an inactive updater resolves checks to null without any event, stuck on Checking.
  if (!autoUpdater.isUpdaterActive()) return false
  autoUpdater.autoDownload = true
  autoUpdater.autoInstallOnAppQuit = true
  autoUpdater.logger = console
  setStatus({ state: 'idle' })
  // Set while a check started from the menu runs, so its outcome is reported either way.
  let manual = false
  let offered
  // The dialog and Settings both restart; only the first request stops the service and installs.
  let installing = false
  // Set once quitAndInstall runs: an error after it is the install failing.
  let installStarted = false
  const tell = (message, detail) =>
    dialog.showMessageBox({ type: 'info', message, detail, buttons: ['OK'] })
  autoUpdater.on('checking-for-update', () => {
    if (!['ready', 'downloading'].includes(status.state)) setStatus({ state: 'checking' })
  })
  autoUpdater.on('update-available', (info) => {
    if (manual) tell('Downloading Vesper ' + info.version, 'You can keep working meanwhile.')
    manual = false
    if (status.state !== 'ready') setStatus({ state: 'downloading', version: info.version })
  })
  autoUpdater.on('update-not-available', () => {
    if (manual) tell('Vesper is up to date', 'Version ' + app.getVersion() + ' is the latest.')
    manual = false
    if (status.state !== 'ready') setStatus({ state: 'latest' })
  })
  autoUpdater.on('error', (e) => {
    console.error('Update failed: ' + (e?.stack || e))
    if (manual) dialog.showErrorBox('Could not check for updates', String(e?.message || e))
    manual = false
    // The local service stopped for an install that failed: relaunch so it runs again. An error
    // while the service stops is housekeeping (below), and the install goes ahead.
    if (installStarted) {
      app.relaunch()
      app.exit(0)
      return
    }
    // Once ready (staged, on macOS) no check runs, so a later error is housekeeping, such as cache
    // cleanup: the update still installs, so Restart stays. Other errors: Settings shows the first
    // line; the console has the rest.
    if (status.state === 'ready') return
    const line = String(e?.message || e).split('\n')[0]
    setStatus({ state: 'error', error: line.length > 120 ? line.slice(0, 119) + '…' : line })
  })
  // Only while ready (defensive): a Restart offered for an update that then failed must not stop
  // the service.
  const install = async () => {
    if (installing || status.state !== 'ready') return
    installing = true
    await stop()
    installStarted = true
    try {
      autoUpdater.quitAndInstall()
    } catch (e) {
      // Same recovery as a reported install error: the service is stopped, so relaunch.
      console.error('Install failed: ' + (e?.stack || e))
      app.relaunch()
      app.exit(0)
    }
  }
  const ready = async (info) => {
    setStatus({ state: 'ready', version: info.version })
    // Offer each version once; checks every few hours must not ask again.
    if (offered === info.version) return
    offered = info.version
    const { response } = await dialog.showMessageBox({
      type: 'info',
      message: 'Vesper ' + info.version + ' is ready to install',
      detail: 'Restart now, or it installs the next time Vesper quits.',
      buttons: ['Restart now', 'Later'],
      defaultId: 0,
      cancelId: 1,
    })
    if (response === 0) await install()
  }
  // On macOS, electron-updater reports the download before Squirrel has staged it; restarting
  // then would stop the service and wait on staging. Squirrel's own event marks it staged, and a
  // staging failure reaches the error event. Should Squirrel never answer, it stays Downloading
  // until the app restarts.
  if (process.platform === 'darwin') {
    let downloaded
    autoUpdater.on('update-downloaded', (info) => (downloaded = info))
    require('electron').autoUpdater.on('update-downloaded', () => downloaded && ready(downloaded))
  } else autoUpdater.on('update-downloaded', ready)
  // Download failures also reach the error event; catching downloadPromise keeps them handled.
  const check = () =>
    autoUpdater
      .checkForUpdates()
      .then((result) => result?.downloadPromise?.catch(() => {}))
      .catch(() => {})
  checkNow = async () => {
    // A downloaded update needs no new check; a running one is already on its way.
    if (!['ready', 'checking', 'downloading'].includes(status.state)) {
      setStatus({ state: 'checking' })
      check()
    }
    return status
  }
  installNow = install
  // Like Settings, the menu starts no second check while one runs, downloads or is ready.
  setUpdateMenu(() => {
    if (status.state === 'ready')
      return tell(
        'Vesper ' + status.version + ' is ready to install',
        'Restart from Settings, or it installs the next time Vesper quits.',
      )
    if (status.state === 'downloading')
      return tell('Downloading Vesper ' + status.version, 'You can keep working meanwhile.')
    manual = true
    // A running check reports its outcome to the menu once it ends.
    if (status.state !== 'checking') check()
  })
  check()
  // Scheduled checks wait while a check or download runs, and stop once an update is ready, so a
  // later check failing offline or finding nothing newer cannot hide its progress or Restart.
  setInterval(
    () => !['checking', 'downloading', 'ready'].includes(status.state) && check(),
    CHECK_EVERY_MS,
  ).unref()
  return true
}

/** The default menus, plus Check for Updates… in the app menu (Help on Windows and Linux). */
function setUpdateMenu(checkNow) {
  const item = { label: 'Check for Updates…', click: checkNow }
  const mac = process.platform === 'darwin'
  const template = [
    ...(mac
      ? [
          {
            label: app.name,
            submenu: [
              { role: 'about' },
              item,
              { type: 'separator' },
              { role: 'services' },
              { type: 'separator' },
              { role: 'hide' },
              { role: 'hideOthers' },
              { role: 'unhide' },
              { type: 'separator' },
              { role: 'quit' },
            ],
          },
        ]
      : []),
    { role: 'fileMenu' },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
    { role: 'help', submenu: mac ? [] : [item] },
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

module.exports = { setupUpdates }
