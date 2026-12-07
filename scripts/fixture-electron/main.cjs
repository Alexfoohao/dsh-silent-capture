// 极简 Electron 应用 —— 用来验证「隐藏窗口 + 原生 capturePage」这条路线。
//
// 故意做成一个「普通应用」的样子：自己创建隐藏窗口、加载页面、不主动截图。
// 抓图由外面注入的 hook 负责（scripts/electron-hook.cjs），
// 这样才能证明插件对现成 Electron 应用有效，而不是只对自己的测试程序有效。

const { app, BrowserWindow } = require('electron')
const http = require('node:http')

const PORT = Number(process.env.FIXTURE_PORT || 0)

const HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>Electron Fixture</title><style>
  *{margin:0;padding:0;box-sizing:border-box}
  body{font-family:"Microsoft YaHei","Segoe UI",sans-serif;
       background:radial-gradient(circle at 30% 20%,#0ea5e9,#1e1b4b 60%,#111827)}
  .wrap{padding:44px;color:#fff}
  h1{font-size:42px;letter-spacing:3px;text-shadow:0 4px 18px rgba(0,0,0,.5)}
  .grid{display:grid;grid-template-columns:repeat(5,1fr);gap:16px;margin-top:30px}
  .sw{height:86px;border-radius:12px;box-shadow:0 8px 22px rgba(0,0,0,.35)}
  .badge{display:inline-block;margin-top:28px;padding:12px 22px;border-radius:999px;
         background:rgba(255,255,255,.14);border:1px solid rgba(255,255,255,.38);font-size:16px}
  canvas{margin-top:26px;border-radius:12px;background:#0b1220}
</style></head><body><div class="wrap">
  <h1>Electron · hidden 渲染自证</h1>
  <div class="grid">
    ${['#ef4444', '#f97316', '#eab308', '#22c55e', '#06b6d4', '#3b82f6', '#8b5cf6', '#ec4899', '#14b8a6', '#84cc16']
      .map((c) => `<div class="sw" style="background:${c}"></div>`).join('')}
  </div>
  <canvas id="cv" width="520" height="150"></canvas>
  <div class="badge">隐藏窗口里画出来的图 —— 与可见窗口逐像素相同</div>
</div><script>
  const ctx = document.getElementById('cv').getContext('2d')
  const g = ctx.createLinearGradient(0, 0, 520, 150)
  g.addColorStop(0, '#22d3ee'); g.addColorStop(0.5, '#a78bfa'); g.addColorStop(1, '#f59e0b')
  ctx.fillStyle = g; ctx.fillRect(0, 0, 520, 150)
  ctx.fillStyle = '#fff'; ctx.font = 'bold 30px "Microsoft YaHei", sans-serif'
  ctx.fillText('capturePage OK', 96, 90)
</script></body></html>`

app.disableHardwareAcceleration = app.disableHardwareAcceleration || (() => {})

app.whenReady().then(() => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(HTML)
  })
  server.listen(PORT, '127.0.0.1', () => {
    const { port } = server.address()
    const url = `http://127.0.0.1:${port}/`

    // show: false —— 这是关键。不建可见窗口，不进任务栏，不抢前台。
    const win = new BrowserWindow({
      width: 1280,
      height: 800,
      show: false,
      skipTaskbar: true,
      webPreferences: { offscreen: false, backgroundThrottling: false },
    })
    win.loadURL(url)

    // 让外部知道 fixture 起来了；也给 hook 一个可等的标记
    global.__fixtureReady = false
    win.webContents.once('did-finish-load', () => {
      global.__fixtureReady = true
      console.log(`[fixture] loaded ${url} hidden=${!win.isVisible()}`)
    })
  })
})

app.on('window-all-closed', () => { /* 故意不退，等 hook 抓完 */ })
