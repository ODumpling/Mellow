// Updates for installed builds, from the GitHub releases `npm run release:mac` publishes
// (electron-builder.yml). The app checks on start and every few hours, downloads a newer version
// in the background and offers to restart; declined, it installs when the app next quits.
// Mellow > Check for Updates… checks on demand. Development runs (`npm run desktop`) never update.
const { app, dialog, Menu } = require('electron')
const { autoUpdater } = require('electron-updater')

const CHECK_EVERY_MS = 4 * 60 * 60 * 1000

/**
 * `stop` ends the local service before the app quits to install, so it is not killed mid-write.
 * Returns false when updates are off: an unpackaged app, the smoke test or MELLOW_NO_UPDATES=1.
 */
function setupUpdates({ stop, smoke }) {
  if (!app.isPackaged || smoke || process.env.MELLOW_NO_UPDATES === '1') return false
  autoUpdater.autoDownload = true
  autoUpdater.autoInstallOnAppQuit = true
  autoUpdater.logger = console
  // Set while a check started from the menu runs, so its outcome is reported either way.
  let manual = false
  let offered
  const tell = (message, detail) =>
    dialog.showMessageBox({ type: 'info', message, detail, buttons: ['OK'] })
  autoUpdater.on('update-available', (info) => {
    if (manual) tell('Downloading Mellow ' + info.version, 'You can keep working meanwhile.')
    manual = false
  })
  autoUpdater.on('update-not-available', () => {
    if (manual) tell('Mellow is up to date', 'Version ' + app.getVersion() + ' is the latest.')
    manual = false
  })
  autoUpdater.on('error', (e) => {
    console.error('Update failed: ' + (e?.stack || e))
    if (manual) dialog.showErrorBox('Could not check for updates', String(e?.message || e))
    manual = false
  })
  autoUpdater.on('update-downloaded', async (info) => {
    // Offer each version once; checks every few hours must not ask again.
    if (offered === info.version) return
    offered = info.version
    const { response } = await dialog.showMessageBox({
      type: 'info',
      message: 'Mellow ' + info.version + ' is ready to install',
      detail: 'Restart now, or it installs the next time Mellow quits.',
      buttons: ['Restart now', 'Later'],
      defaultId: 0,
      cancelId: 1,
    })
    if (response !== 0) return
    await stop()
    autoUpdater.quitAndInstall()
  })
  const check = () => autoUpdater.checkForUpdates().catch(() => {})
  setUpdateMenu(() => {
    manual = true
    check()
  })
  check()
  setInterval(check, CHECK_EVERY_MS).unref()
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
