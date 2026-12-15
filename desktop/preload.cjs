// Tells the renderer it runs in Electron, and on which platform, so the header can act as the
// title bar (src/desktop.ts). setTheme passes the app's theme to nativeTheme.
const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('mellowDesktop', {
  platform: process.platform,
  setTheme: (theme) => ipcRenderer.send('mellow:theme', theme),
})
