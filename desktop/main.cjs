const {
  app,
  BrowserWindow,
  utilityProcess,
  dialog,
  safeStorage,
  nativeTheme,
  ipcMain,
} = require('electron')
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')
const { setupUpdates } = require('./updates.cjs')
const smoke = process.env.MELLOW_SMOKE === '1'
let worker, temp
// The page header doubles as the title bar. Match --topbar-base-height in src/style.css.
const TOPBAR_HEIGHT = 52
// macOS 26 window buttons are 14pt across.
const MACOS_WINDOW_BUTTON_RADIUS = 7
// Windows draws its caption buttons 40px tall; CSS reads it back through env(titlebar-area-height).
const WINDOWS_TITLEBAR_HEIGHT = 40
// Fully transparent (#00000000) does not work on Linux.
const TITLEBAR_COLOR = '#01000000'
const TITLEBAR_LIGHT_SYMBOL_COLOR = '#1f2937'
const TITLEBAR_DARK_SYMBOL_COLOR = '#f8fafc'
function titleBarOverlay() {
  return {
    color: TITLEBAR_COLOR,
    height: process.platform === 'win32' ? WINDOWS_TITLEBAR_HEIGHT : TOPBAR_HEIGHT,
    symbolColor: nativeTheme.shouldUseDarkColors
      ? TITLEBAR_DARK_SYMBOL_COLOR
      : TITLEBAR_LIGHT_SYMBOL_COLOR,
  }
}
function titleBarOptions() {
  if (process.platform === 'darwin')
    return {
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { x: 16, y: TOPBAR_HEIGHT / 2 - MACOS_WINDOW_BUTTON_RADIUS },
    }
  return { titleBarStyle: 'hidden', titleBarOverlay: titleBarOverlay() }
}
async function openWorkspace(origin) {
  const win = new BrowserWindow({
    width: 1390,
    height: 900,
    minWidth: 980,
    minHeight: 680,
    ...titleBarOptions(),
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, 'preload.cjs'),
    },
  })
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  // The window stays on the dashboard. Reloading it is allowed: switching projects reloads.
  win.webContents.on('will-navigate', (event) => {
    if (event.url !== win.webContents.getURL()) event.preventDefault()
  })
  await win.loadURL(origin)
  if (smoke) {
    const request = async (route, body) => {
      const res = await fetch(origin + '/api/' + route, {
        method: body ? 'POST' : 'GET',
        headers: { 'x-mellow': '1', ...(body ? { 'content-type': 'application/json' } : {}) },
        body: JSON.stringify(body),
      })
      return res.json()
    }
    const state = await request('state')
    const { id } = await request('runs', { test: state.tests[0].id, env: 'fixed' })
    for (let i = 0; i < 80; i++) {
      await new Promise((resolve) => setTimeout(resolve, 250))
      const run = await request('runs/' + id)
      if (
        run.status === 'Passed' &&
        (await win.webContents.executeJavaScript(
          "document.body.innerText.includes('Test library')",
        ))
      ) {
        console.log('Electron UI and Chromium run passed')
        app.quit()
        return
      }
      if (run.status === 'Failed') throw Error(JSON.stringify(run))
    }
    throw Error('Electron run timed out')
  }
}
// Cloud API credentials and secret variable values, encrypted with safeStorage: the key lives in
// the macOS Keychain (Windows DPAPI, Linux secret service). The local service asks for them over
// the utility process port, each on its own channel and in its own file.
function credentialStoreLabel() {
  if (process.platform === 'darwin') return 'macOS Keychain (Electron safeStorage)'
  if (process.platform === 'win32') return 'Windows DPAPI (Electron safeStorage)'
  return 'Linux secret service (Electron safeStorage)'
}
const kept = {
  credentials: { file: 'cloud-credentials.bin', what: 'cloud credentials' },
  secrets: { file: 'variable-secrets.bin', what: 'secret variables' },
}
// The default project's values stay in the workspace directory; other projects' values live in
// their own directory, like their data (server/projects.ts).
function projectDir(dir, project) {
  if (project === undefined || project === 'default') return dir
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(project))
    throw Error('Invalid project')
  return path.join(dir, 'projects', project)
}
function keep(dir, channel, { id, op, value, project }) {
  const { file: name, what } = kept[channel]
  try {
    const file = path.join(projectDir(dir, project), name)
    if (op === 'clear') {
      fs.rmSync(file, { force: true })
      return { id }
    }
    if (!safeStorage.isEncryptionAvailable())
      throw Error('The OS credential store is unavailable, so ' + what + ' cannot be kept')
    if (
      process.platform === 'linux' &&
      ['basic_text', 'unknown'].includes(safeStorage.getSelectedStorageBackend())
    )
      throw Error('No Linux secret service is available to keep ' + what)
    if (op === 'save') {
      fs.writeFileSync(file, safeStorage.encryptString(JSON.stringify(value)), { mode: 0o600 })
      return { id }
    }
    if (!fs.existsSync(file)) return { id, value: null }
    return { id, value: JSON.parse(safeStorage.decryptString(fs.readFileSync(file))) }
  } catch (e) {
    return { id, error: String(e.message || e) }
  }
}
function fail(error) {
  if (smoke) console.error(error)
  else dialog.showErrorBox('Mellow', String(error))
  app.exit(1)
}
// The app's Light/Dark/System setting drives nativeTheme, so the window buttons follow it.
ipcMain.on('mellow:theme', (_event, theme) => {
  if (['system', 'light', 'dark'].includes(theme)) nativeTheme.themeSource = theme
})
// Windows and Linux draw the window buttons over the page; recolour them with the theme.
nativeTheme.on('updated', () => {
  if (process.platform === 'darwin') return
  for (const win of BrowserWindow.getAllWindows())
    if (!win.isDestroyed()) win.setTitleBarOverlay(titleBarOverlay())
})
app
  .whenReady()
  .then(async () => {
    if (!smoke && process.env.MELLOW_PORT) {
      const port = Number(process.env.MELLOW_PORT)
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid MELLOW_PORT')
      return openWorkspace('http://127.0.0.1:' + port)
    }
    if (smoke) temp = fs.mkdtempSync(path.join(os.tmpdir(), 'mellow-electron-'))
    // MELLOW_WORKSPACE keeps a separate workspace, e.g. for the app benchmark (bench/report.ts).
    const dir = temp || process.env.MELLOW_WORKSPACE || app.getPath('userData')
    worker = utilityProcess.fork(
      path.join(__dirname, 'worker.cjs'),
      [dir, credentialStoreLabel()],
      { cwd: app.getAppPath() },
    )
    let started = false
    worker.on('message', (message) => {
      const { origin, error } = message
      for (const channel of Object.keys(kept))
        if (message[channel])
          return worker.postMessage({ [channel]: keep(dir, channel, message[channel]) })
      if (error) return fail(error)
      started = true
      openWorkspace(origin)
        .then(() => setupUpdates({ stop: stopService, smoke }))
        .catch(fail)
    })
    worker.on('exit', (code) => {
      worker = undefined
      if (!started && !quitting)
        fail('The local service stopped before it started (code ' + code + ')')
    })
  })
  .catch(fail)
app.on('window-all-closed', () => app.quit())
let quitting = false
// Ends the local service before the updater quits to install, so will-quit has none to wait for.
function stopService() {
  quitting = true
  return new Promise((done) => {
    if (!worker) return done()
    worker.once('exit', done)
    worker.kill()
  })
}
app.on('will-quit', (event) => {
  quitting = true
  // Wait for the service to exit before removing its workspace: Windows refuses to delete files
  // a process still has open, such as the SQLite database.
  if (worker) {
    event.preventDefault()
    worker.once('exit', () => app.quit())
    worker.kill()
    return
  }
  if (temp)
    try {
      fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10 })
    } catch (e) {
      console.error('Could not remove ' + temp + ': ' + e.message)
    }
})
