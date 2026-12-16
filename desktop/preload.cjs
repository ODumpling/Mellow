// Tells the renderer it runs in Electron, and on which platform, so the header can act as the
// title bar (src/desktop.ts). setTheme passes the app's theme to nativeTheme. updates reads and
// drives the updater for Settings (desktop/updates.cjs).
const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('mellowDesktop', {
  platform: process.platform,
  setTheme: (theme) => ipcRenderer.send('mellow:theme', theme),
  updates: {
    status: () => ipcRenderer.invoke('mellow:update-status'),
    check: () => ipcRenderer.invoke('mellow:update-check'),
    install: () => ipcRenderer.invoke('mellow:update-install'),
    onStatus: (listener) => {
      const forward = (_event, status) => listener(status)
      ipcRenderer.on('mellow:update-status', forward)
      return () => ipcRenderer.off('mellow:update-status', forward)
    },
  },
})
