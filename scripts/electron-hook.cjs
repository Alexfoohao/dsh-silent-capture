// Electron 主进程注入 hook —— 不改应用一行代码就拿到真实渲染画面。
//
// 怎么被装进来的：外部用 NODE_OPTIONS=--require=<这个文件> 起 Electron。
// Electron 的主进程就是一个 Node 进程，--require 在应用代码之前跑这个文件。
//
// 一个必须知道的怪癖（实测）：
//   --require 执行的那一刻，require('electron') 会失败 —— Cannot find module。
//   因为内置模块的注入发生在 preload 之后。但 setImmediate 之后就正常了。
//   所以这里绝不能在第一行 require('electron')，必须延后。
//   （探针原始输出：sync: FAIL / setImmediate: OK app=object / timeout0: OK）
//
// 另一个致命的环境变量：ELECTRON_RUN_AS_NODE=1。
//   只要存在，electron.exe 会退化成普通 node，require('electron') 永远拿不到，
//   所以起进程前必须把它删掉。这台机器上它就一直是 1。
//
// 为什么走 capturePage 而不是 CDP 截图：
//   实测同一页面四种姿态（hidden / offscreen / minimized / visible），
//   page.screenshot 走 CDP 在 hidden 和 minimized 下**超时**，只有 offscreen/visible
//   出图；capturePage（Electron 原生）四种姿态全部出图，字节数一致（都是 123KB
//   那张），distinctColors 与 visible 那组完全相同。所以 hidden 必须走 capturePage。
//
// 为什么 hidden 不用 offscreen：offscreen 要占一块屏幕坐标、可能进任务栏；
// hidden 不占坐标、不进任务栏、也没被误还原的风险。
//
// 与外部通信：不靠 IPC，靠文件。主进程把结果写到 SC_HOOK_OUT，外部轮询即可。
// 这样 hook 能被任何启动方式带进来，不需要应用配合。

const fs = require('node:fs')

const OUT = process.env.SC_HOOK_OUT || ''
const WAIT_MS = Number(process.env.SC_HOOK_WAIT_MS || 20000)
const SETTLE_MS = Number(process.env.SC_HOOK_SETTLE_MS || 1200)
const MIN_W = Number(process.env.SC_HOOK_MIN_W || 200)
const MIN_H = Number(process.env.SC_HOOK_MIN_H || 200)

// 延后取 electron —— 见上面第 1 条怪癖
function electron() {
  // eslint-disable-next-line global-require
  return require('electron')
}

function log(m) { process.stderr.write(`[sc-hook] ${m}\n`) }

function write(payload) {
  if (!OUT) { log('no SC_HOOK_OUT, dropping result'); return }
  try { fs.writeFileSync(OUT, JSON.stringify(payload), 'utf8') } catch (e) { log(`write failed: ${e.message}`) }
}

function settle(ms) { return new Promise((r) => setTimeout(r, ms)) }

function pickWindow(BrowserWindow) {
  const list = BrowserWindow.getAllWindows().filter((w) => {
    if (!w || w.isDestroyed()) return false
    const [width, height] = w.getSize()
    return width >= MIN_W && height >= MIN_H
  })
  if (list.length === 0) return null
  // 多窗口时取最大的那个 —— 主窗口通常最大，取第一个容易拿到 devtools
  return list.sort((a, b) => {
    const sa = a.getSize()
    const sb = b.getSize()
    return sb[0] * sb[1] - sa[0] * sa[1]
  })[0]
}

async function run() {
  const { app, BrowserWindow } = electron()
  if (!OUT) { log('SC_HOOK_OUT not set'); app.exit(2); return }

  await app.whenReady()

  const deadline = Date.now() + WAIT_MS
  let target = null
  while (Date.now() < deadline) {
    target = pickWindow(BrowserWindow)
    if (target && target.webContents && !target.webContents.isLoading()) break
    await settle(120)
  }

  if (!target) {
    write({ ok: false, error: `no usable window within ${WAIT_MS}ms`, windowCount: BrowserWindow.getAllWindows().length })
    app.exit(2)
    return
  }

  try {
    if (target.webContents.isLoading()) {
      await new Promise((resolve) => {
        const t = setTimeout(resolve, WAIT_MS)
        target.webContents.once('did-finish-load', () => { clearTimeout(t); resolve() })
        target.webContents.once('did-fail-load', () => { clearTimeout(t); resolve() })
      })
    }
    // hidden 窗口不会触发 paint 事件，只能靠时间让 layout/paint 落定
    await settle(SETTLE_MS)

    const img = await target.capturePage()
    const png = img.toPNG()
    const size = img.getSize()

    let title = ''
    let url = ''
    try { title = target.webContents.getTitle() || '' } catch { /* 窗口可能已销毁 */ }
    try { url = target.webContents.getURL() || '' } catch { /* 同上 */ }

    write({
      ok: true,
      pngBase64: png.toString('base64'),
      bytes: png.length,
      title,
      url,
      windowState: {
        // 这三个数是「我没显示出来」的硬证据，跟着结果一起报出去
        visible: target.isVisible(),
        focused: target.isFocused(),
        skipTaskbar: typeof target.isSkipTaskbar === 'function' ? target.isSkipTaskbar() : null,
        size: `${size.width}x${size.height}`,
        webContentsId: target.webContents.id,
      },
      electron: process.versions.electron,
    })
    app.exit(0)
  } catch (e) {
    write({ ok: false, error: `capturePage failed: ${e && e.message ? e.message : String(e)}` })
    app.exit(2)
  }
}

// 不是见到的每个进程都要跑：Electron 会起多个子进程（renderer / gpu / utility），
// 只有主进程有 app。用 app.on('ready') 这个标志区分——子进程里没有 app。
setImmediate(() => {
  let mod
  try { mod = electron() } catch (e) {
    // 子进程或 --require 时机不对：安静退出，绝不写结果文件
    return
  }
  if (!mod || !mod.app) return
  if (typeof mod.app.isReady === 'function' && mod.app.isReady()) {
    run().catch((e) => { write({ ok: false, error: String(e) }); mod.app.exit(2) })
  } else {
    mod.app.whenReady().then(() => run()).catch((e) => { write({ ok: false, error: String(e) }); mod.app.exit(2) })
  }
})
