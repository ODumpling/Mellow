// Starts Electron on this repository: `npm run desktop` and `npm run smoke`. A Node script rather
// than shell syntax (`env -u`, `VAR=1 cmd`) so the scripts work the same on Windows, macOS and
// Linux. ELECTRON_RUN_AS_NODE, set by tools that run Node through Electron, is removed so the app
// opens as Electron. `--smoke` sets MELLOW_SMOKE=1 (see main.cjs).
const { spawn } = require('node:child_process')
const path = require('node:path')
const electron = require('electron')

const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
const args = process.argv.slice(2)
if (args.includes('--smoke')) env.MELLOW_SMOKE = '1'
const child = spawn(electron, [path.join(__dirname, '..')], {
  stdio: 'inherit',
  env,
  windowsHide: false,
})
let closed = false
child.on('error', (e) => {
  console.error('Could not start Electron: ' + e.message)
  process.exit(1)
})
child.on('close', (code, signal) => {
  closed = true
  if (code === null) console.error('Electron exited with signal ' + signal)
  process.exit(code ?? 1)
})
// Ctrl+C (and Ctrl+Break on Windows) stop Electron with this script.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK'])
  process.on(signal, () => {
    if (!closed) child.kill(signal === 'SIGBREAK' ? 'SIGTERM' : signal)
  })
