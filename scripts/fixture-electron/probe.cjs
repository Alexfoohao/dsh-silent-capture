const { app, BrowserWindow } = require('electron')
app.whenReady().then(() => {
  const w = new BrowserWindow({ width: 800, height: 600, show: false, skipTaskbar: true })
  w.loadURL('data:text/html,<h1>probe</h1>')
})
app.on('window-all-closed', () => {})