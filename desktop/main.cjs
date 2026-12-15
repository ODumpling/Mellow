const { app, BrowserWindow, utilityProcess, dialog, safeStorage } = require('electron')
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')
const smoke = process.env.MELLOW_SMOKE === '1'
let worker, temp
async function openWorkspace(origin) {
  const win = new BrowserWindow({
    width: 1390,
    height: 900,
    minWidth: 980,
    minHeight: 680,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  })
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (event) => event.preventDefault())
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
// Cloud API credentials, encrypted with safeStorage: the key lives in the macOS Keychain (Windows
// DPAPI, Linux secret service). The local service asks for them over the utility process port.
function credentialStoreLabel() {
  if (process.platform === 'darwin') return 'macOS Keychain (Electron safeStorage)'
  if (process.platform === 'win32') return 'Windows DPAPI (Electron safeStorage)'
  return 'Linux secret service (Electron safeStorage)'
}
function credentials(dir, { id, op, value }) {
  const file = path.join(dir, 'cloud-credentials.bin')
  try {
    if (op === 'clear') {
      fs.rmSync(file, { force: true })
      return { id }
    }
    if (!safeStorage.isEncryptionAvailable())
      throw Error('The OS credential store is unavailable, so cloud credentials cannot be kept')
    if (
      process.platform === 'linux' &&
      ['basic_text', 'unknown'].includes(safeStorage.getSelectedStorageBackend())
    )
      throw Error('No Linux secret service is available to keep cloud credentials')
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
    worker.on('message', ({ origin, error, credentials: request }) => {
      if (request) return worker.postMessage({ credentials: credentials(dir, request) })
      if (error) return fail(error)
      openWorkspace(origin).catch(fail)
    })
  })
  .catch(fail)
app.on('window-all-closed', () => app.quit())
app.on('will-quit', () => {
  worker?.kill()
  if (temp) fs.rmSync(temp, { recursive: true, force: true })
})
