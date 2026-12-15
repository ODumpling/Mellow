const { app, BrowserWindow, utilityProcess, dialog } = require('electron')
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
    worker = utilityProcess.fork(
      path.join(__dirname, 'worker.cjs'),
      [temp || app.getPath('userData')],
      { cwd: app.getAppPath() },
    )
    worker.on('message', ({ origin, error }) => {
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
