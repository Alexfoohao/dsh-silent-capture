// Electron 主进程注入 hook —— 不改应用一行代码就拿到真实渲染画面。
//
// 怎么被装进来的：外部用 NODE_OPTIONS=--require=<这个文件> 起 Electron。
// Electron 的主进程就是一个 Node 进程，--require 在应用代码之前跑这个文件。
//
// 一个必须知道的怪癖（实测）：
//   --require 执行的那一刻，require('electron') 会失败 —— Cannot find module。
//   因为内置模块的注入发生在 preload 之后。但 setImmediate 之后就正常了。
//   所以这里绝不能在第一行 require('electron')，必须延后。
//
// 另一个致命的环境变量：ELECTRON_RUN_AS_NODE=1。
//   只要存在，electron.exe 会退化成普通 node，require('electron') 永远拿不到，
//   所以起进程前必须把它删掉。这台机器上它就一直是 1。
//
// ★ capturePage 需要一块真实显示面，而 show() 会抢前台 ★
//
// 这两条实测是整条路线的枷锁，都在这台机器上量出来的：
//
//   1. 窗口从未显示过 → window.capturePage()
//        "Current display surface not available for capture"
//      完全不显示时也试过 beginFrameSubscription（渲染器主动推帧、不依赖显示面）
//      和 webContents.capturePage：前者 4000ms 内一帧都没有，后两个空 buffer。
//      也就是说：当前 Electron 上，不给显示面就拿不到图。
//
//   2. 给了显示面但走 show() → Windows 把前台交给这扇新窗
//      前台序列 40ms 采样量到：我方 electron 连续占据前台 970ms。
//      换成 showInactive() 也挡不住 —— 窗口首次创建时 Windows 就会激活它。
//      用户正在打字，前台被抢 1.8 秒，这就是「抓图时疯狂弹窗」的真身。
//
//   解法 = opacity 姿态 + setFocusable(false)：
//     setOpacity(0)        窗口看着透明，但显示面在，capturePage 出图
//     setFocusable(false)  告诉 Windows 这窗不接受焦点，前台不转过来
//     setSkipTaskbar(true) 不进任务栏
//     外加把 show/showInactive/focus/restore 全部改写成 showInactive
//
//   实测结果：出图 150874 B，我方占前台 0ms，我方窗口上屏 0 个。
//
//   三个姿态的取舍（都实测过，不是推测）：
//     opacity   ← 默认。唯一既能出图又不占前台的
//     offscreen   挪到 -20000 后 Chromium 判定不可见、不产帧，空 buffer
//     hide        没有显示面，空 buffer
//     none        不拦截，照原样显示。只给反向验证用：用来证明「检测到打扰」
//                 这件事真的会报，而不是永远说「没抢」
//
// 与外部通信：不靠 IPC，靠文件。主进程把结果写到 SC_HOOK_OUT，外部轮询即可。
// 这样 hook 能被任何启动方式带进来，不需要应用配合。

const fs = require('node:fs')

const OUT = process.env.SC_HOOK_OUT || ''
const WAIT_MS = Number(process.env.SC_HOOK_WAIT_MS || 20000)
const SETTLE_MS = Number(process.env.SC_HOOK_SETTLE_MS || 1200)
const MIN_W = Number(process.env.SC_HOOK_MIN_W || 200)
const MIN_H = Number(process.env.SC_HOOK_MIN_H || 200)

// opacity   透明度 0 再显示，保留显示面（默认，实测唯一既能出图又不占屏幕的姿态）
// offscreen 推到主屏右下角之外原地留着 —— 实测 Chromium 认为它不可见、不产帧，
//           capturePage 给空 buffer。留着只为复现这个结论，默认绝不走。
//           注意落点不许用负数：用户 2026-12-10 定下窗口只许出现在屏幕 1。
// hide      一律按下去，不给显示面 —— 实测 capturePage 空
// none      不拦截，照应用原意显示。仅供反向验证用：用来证明检测真的在工作，
//           也就是说这个模式下探针必须报出「我方窗口出现在屏幕内」。
const HIDE_MODE = ['hide', 'opacity', 'offscreen', 'none'].includes(process.env.SC_HOOK_HIDE_MODE)
  ? process.env.SC_HOOK_HIDE_MODE
  : 'opacity'
// 旧值是 -20000（挪到副屏左边之外）。现在只许落在屏幕 1 内，所以取主屏右下角
// 再往外一屏宽的正数位置 —— 同样达成「Chromium 认为不可见」，但不出现负数坐标。
const OFFSCREEN = Number(process.env.SC_HOOK_OFFSCREEN || 20000)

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

// ---------------------------------------------------------------------------
// 窗口接管器
//
// 记录每一次「应用想显示窗口」和「我们实际怎么处理」，写进结果文件 ——
// 「我说我没显示」必须能被外部核对。blocked 是应用想显示的次数，
// hid 是我们按下去的、moved 是我们挪走的。
// ---------------------------------------------------------------------------
const hider = { installed: false, blocked: 0, hid: 0, moved: 0, windows: [] }

function applyPosture(win, rec, why) {
  if (!win || win.isDestroyed()) return
  rec.blocked++
  hider.blocked++
  if (rec.why.length < 12) rec.why.push(why)
  try {
    if (HIDE_MODE === 'hide') {
      // 用缓存的原始 hide —— 直接 win.hide() 会撞上被替换的版本（递归）
      if (win.__scOrig && win.__scOrig.hide) win.__scOrig.hide()
      else win.hide()
      rec.hid++
      hider.hid++
      return
    }
    if (HIDE_MODE === 'opacity') {
      // 透明度 0：显示面在，用户看不见。仍要压任务栏。
      try { win.setOpacity(0) } catch { /* 平台不支持 */ }
      rec.hid++
      hider.hid++
      return
    }
    if (HIDE_MODE === 'none') {
      // 反向验证专用：什么都不做，让窗口照原样显示
      rec.unblocked = (rec.unblocked || 0) + 1
      hider.unblocked = (hider.unblocked || 0) + 1
      return
    }
    // offscreen：挪到桌面范围之外，这也是 Qt 路线那套办法
    try { win.setPosition(OFFSCREEN, OFFSCREEN) } catch { /* 已销毁 */ }
    rec.moved++
    hider.moved++
  } catch { /* 窗口可能正在销毁 */ }
}

function hardenWindow(win) {
  if (!win || typeof win !== 'object') return
  if (win.__scHardened) return
  try { if (win.isDestroyed && win.isDestroyed()) return } catch { return }
  win.__scHardened = true

  const rec = { id: win.id, mode: HIDE_MODE, blocked: 0, hid: 0, moved: 0, why: [] }
  hider.windows.push(rec)

  // ★ none 必须在第一步就完全放行 ★
  // 反向验证的全部意义是「让窗口真的去抢一次前台」，用来证明检测会报。
  // 只要这里残留任何一个抑制动作（哪怕只是 setSkipTaskbar），窗口就抢不到前台，
  // 验证就变成了「两遍都说没抢」——那正是这条检查最该防的假阴性。
  if (HIDE_MODE === 'none') {
    try { win.on('closed', () => { rec.closed = true }) } catch { /* 忽略 */ }
    return
  }

  // 不进任务栏、不抢焦点
  try { win.setSkipTaskbar(true) } catch { /* 某些平台不支持 */ }
  // ★ 关键一步：让窗口不可聚焦 ★
  // 实测（前台序列，40ms 采样）：
  //   只调 showInactive() 时，我方 electron 仍连续占据前台 970ms ——
  //   Windows 在窗口首次创建时会把前台交给它，showInactive 挡不住这一步。
  //   而窗口完全不显示时，我方占前台 0 次（38 个样本全是别的程序）。
  //   setFocusable(false) 告诉 Windows「这窗口不接受焦点」，前台就不会转给它，
  //   显示面却照样建立 —— 两个条件同时满足。
  try { if (typeof win.setFocusable === 'function') win.setFocusable(false) } catch { /* 忽略 */ }
  if (HIDE_MODE === 'opacity') { try { win.setOpacity(0) } catch { /* 忽略 */ } }
  if (HIDE_MODE === 'offscreen') {
    try { if (win.isVisible()) win.setPosition(OFFSCREEN, OFFSCREEN) } catch { /* 忽略 */ }
  }

  // ★ 先把原始方法全部缓存下来，再做替换 ★
  // 踩过的坑：patched 的 show() 里去调 win.showInactive()，而 showInactive 同样
  // 已被替换 —— 于是无限递归，异常又被空 catch 吞掉，窗口根本没显示过，
  // capturePage 就只剩空 buffer。缓存 orig 才是唯一正确的做法。
  const orig = {}
  for (const m of ['show', 'showInactive', 'focus', 'restore', 'hide', 'blur']) {
    if (typeof win[m] === 'function') orig[m] = win[m].bind(win)
  }
  // applyPosture 也要用缓存版本，否则 hide 姿态会递归到自己的 patched hide
  win.__scOrig = orig
  const callOrig = (name, ...a) => {
    if (!orig[name]) return undefined
    try { return orig[name](...a) } catch { return undefined }
  }

  for (const m of ['show', 'showInactive', 'focus', 'restore']) {
    if (typeof win[m] !== 'function') continue
    try {
      win[m] = function patched(...a) {
        // ★ 反向验证专用分支：完全不插手，照应用原意执行 ★
        // 必须真的让窗口抢一次前台，否则「检测到打扰」这件事无从证明。
        // 这个分支只在显式传 hideMode=none 时才会走到，默认永远不走。
        if (HIDE_MODE === 'none') {
          applyPosture(win, rec, m)
          return callOrig(m, ...a)
        }
        // ★ show() 会激活窗口、把前台从用户手里抢走 ★
        // 实测：即使 opacity=0 完全透明，只要走 show()，时间线就记到
        // 「我方进程 electron 曾占据前台 ≈1.8 秒」—— 用户正在打字/看东西就被打断了。
        // 所以这里一律走缓存的原始 showInactive()：窗口照样显示（显示面在，
        // capturePage 能出图），但不激活、不抢前台。
        if (HIDE_MODE === 'offscreen') {
          try { win.setPosition(OFFSCREEN, OFFSCREEN) } catch { /* 已销毁 */ }
        }
        if (HIDE_MODE === 'opacity') {
          try { win.setOpacity(0) } catch { /* 平台不支持 */ }
        }
        applyPosture(win, rec, m)
        if (orig.showInactive) return callOrig('showInactive')
        return callOrig(m, ...a)
      }
    } catch { /* 属性不可写就跳过 */ }
  }

  // 已经可见的立刻处理
  try { if (win.isVisible()) applyPosture(win, rec, 'pre-visible') } catch { /* 忽略 */ }

  // 事件兜底：show 与 ready-to-show 是绝大多数应用真正显示窗口的时机
  if (HIDE_MODE !== 'offscreen') {
    try { win.on('show', () => applyPosture(win, rec, 'event-show')) } catch { /* 忽略 */ }
    try { win.on('ready-to-show', () => applyPosture(win, rec, 'event-ready')) } catch { /* 忽略 */ }
    try { win.on('restore', () => applyPosture(win, rec, 'event-restore')) } catch { /* 忽略 */ }
  }
  // 兜底第二层：万一应用从别的路径（例如 BrowserWindow.prototype.show.call）
  // 把窗口顶到前台，focus 事件一触发就主动让开。用户的前台不能被这次抓图占着。
  if (HIDE_MODE !== 'none') {
    try {
      win.on('focus', () => {
        // 先撤销可聚焦，再 blur —— 前者才是真正阻止 Windows 把前台转过来的开关
        try { if (typeof win.setFocusable === 'function') win.setFocusable(false) } catch { /* 忽略 */ }
        try { if (typeof win.blur === 'function') win.blur() } catch { /* 忽略 */ }
        applyPosture(win, rec, 'event-focus')
      })
    } catch { /* 忽略 */ }
    // setFocusable(false) 之后仍可能被短暂激活，ready-to-show 时再压一次
    try {
      win.on('ready-to-show', () => {
        try { if (typeof win.setFocusable === 'function') win.setFocusable(false) } catch { /* 忽略 */ }
      })
    } catch { /* 忽略 */ }
  }
  try { win.on('closed', () => { rec.closed = true }) } catch { /* 忽略 */ }
}

/**
 * 接管窗口创建。必须在 app ready 之前装上，否则第一扇窗已经显示过了。
 *
 * browser-window-created 在 BrowserWindow 构造完成、真正 Show() 之前触发，
 * 这是唯一能在第一帧之前插手的位置。
 */
function installHider(app, BrowserWindow) {
  if (hider.installed || !app) return
  hider.installed = true
  try {
    app.on('browser-window-created', (_e, win) => hardenWindow(win))
  } catch (e) { log(`cannot hook browser-window-created: ${e.message}`) }
  try {
    for (const w of BrowserWindow.getAllWindows()) hardenWindow(w)
  } catch { /* 模块还没就绪 */ }
}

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

/**
 * 抓图：先走窗口自己的 capturePage，失败再退到 webContents.capturePage。
 *
 * 两者的显示面来源不同：前者要合成的桌面显示面，后者走渲染器的离屏合成。
 * 换一条就换一个失败面 —— 所以两条都试，把每条的结果如实带回结果文件，
 * 而不是笼统报「抓图失败」。
 */
async function captureWithFallback(target) {
  const attempts = []
  const tryOne = async (name, fn) => {
    const t0 = Date.now()
    try {
      const img = await fn()
      const png = img.toPNG()
      const size = img.getSize()
      attempts.push({ name, ok: true, bytes: png.length, ms: Date.now() - t0 })
      if (png.length > 0) return { png, size, name, attempts }
      attempts.push({ name, ok: false, error: 'empty buffer' })
    } catch (e) {
      attempts.push({ name, ok: false, error: (e && e.message ? e.message : String(e)).slice(0, 300), ms: Date.now() - t0 })
    }
    return null
  }

  const a = await tryOne('window.capturePage', () => target.capturePage())
  if (a) return a
  const b = await tryOne('webContents.capturePage', () => target.webContents.capturePage())
  if (b) return b
  return { png: null, size: null, name: null, attempts }
}

async function run() {
  const { app, BrowserWindow } = electron()
  if (!OUT) { log('SC_HOOK_OUT not set'); app.exit(2); return }

  installHider(app, BrowserWindow)

  await app.whenReady()
  installHider(app, BrowserWindow)

  const deadline = Date.now() + WAIT_MS
  let target = null
  while (Date.now() < deadline) {
    if (HIDE_MODE !== 'offscreen') {
      try {
        for (const w of BrowserWindow.getAllWindows()) {
          if (!w.isDestroyed() && w.isVisible()) hardenWindow(w)
        }
      } catch { /* 忽略 */ }
    }
    target = pickWindow(BrowserWindow)
    if (target && target.webContents && !target.webContents.isLoading()) break
    await settle(120)
  }

  if (!target) {
    write({
      ok: false,
      error: `no usable window within ${WAIT_MS}ms`,
      windowCount: BrowserWindow.getAllWindows().length,
      hide: snapshotHide(),
    })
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
    // 显示面与首帧要时间落定
    await settle(SETTLE_MS)

    let visibleBeforeShot = null
    let bounds = null
    try { visibleBeforeShot = target.isVisible() } catch { /* 已销毁 */ }
    try { bounds = target.getBounds() } catch { /* 已销毁 */ }

    const shot = await captureWithFallback(target)
    if (!shot.png) {
      write({
        ok: false,
        error: `capturePage failed on every path: ${shot.attempts.map((x) => `${x.name}: ${x.error}`).join(' | ')}`,
        captureAttempts: shot.attempts,
        hide: snapshotHide(),
      })
      app.exit(2)
      return
    }

    let title = ''
    let url = ''
    try { title = target.webContents.getTitle() || '' } catch { /* 窗口可能已销毁 */ }
    try { url = target.webContents.getURL() || '' } catch { /* 同上 */ }

    // 正文：只在明确要求时读，且失败绝不影响出图。
    //
    // 为什么默认不读：页面正文里可能有用户自己的数据（表单值、私信、文档内容），
    // 抓图只是「拍一张画」，把这些倒给模型属于超出请求范围的取数。要就用显式开关。
    let pageText = ''
    let textError = ''
    if (process.env.SC_HOOK_TEXT === '1') {
      const limit = Number(process.env.SC_HOOK_TEXT_LIMIT || 4000) || 4000
      try {
        pageText = await target.webContents.executeJavaScript(
          `(document.body && document.body.innerText || '').slice(0, ${limit})`,
          true,
        )
        pageText = String(pageText || '').replace(/[ \t]+/g, ' ').trim()
      } catch (e) {
        textError = String((e && e.message) || e).slice(0, 200)
      }
    }

    write({
      ok: true,
      pngBase64: shot.png.toString('base64'),
      bytes: shot.png.length,
      title,
      url,
      text: pageText,
      textError,
      capturePath: shot.name,
      captureAttempts: shot.attempts,
      windowState: {
        // 这几个数是「我没显示出来」的硬证据，跟着结果一起报出去
        visible: target.isVisible(),
        visibleBeforeShot,
        focused: target.isFocused(),
        skipTaskbar: typeof target.isSkipTaskbar === 'function' ? target.isSkipTaskbar() : null,
        bounds: bounds ? { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height } : null,
        size: `${shot.size.width}x${shot.size.height}`,
        webContentsId: target.webContents.id,
      },
      hide: snapshotHide(),
      electron: process.versions.electron,
    })
    app.exit(0)
  } catch (e) {
    write({
      ok: false,
      error: `capture failed: ${e && e.message ? e.message : String(e)}`,
      hide: snapshotHide(),
    })
    app.exit(2)
  }
}

function snapshotHide() {
  return {
    mode: HIDE_MODE,
    offscreen: HIDE_MODE === 'offscreen' ? OFFSCREEN : null,
    installed: hider.installed,
    blocked: hider.blocked,
    hid: hider.hid,
    moved: hider.moved,
    windows: hider.windows.map((r) => ({
      id: r.id, blocked: r.blocked, hid: r.hid, moved: r.moved, why: r.why.join(','), closed: Boolean(r.closed),
    })),
  }
}

// 不是见到的每个进程都要跑：Electron 会起多个子进程（renderer / gpu / utility），
// 只有主进程有 app。子进子里 require('electron') 拿不到 app，安静退出即可。
setImmediate(() => {
  let mod
  try { mod = electron() } catch {
    return
  }
  if (!mod || !mod.app) return
  // 窗口接管要在第一扇窗创建之前就位 —— 放在这里，早于应用的任何代码
  try { installHider(mod.app, mod.BrowserWindow) } catch { /* 模块未就绪，run() 里再装一次 */ }
  const fail = (e) => { write({ ok: false, error: String(e), hide: snapshotHide() }); mod.app.exit(2) }
  if (typeof mod.app.isReady === 'function' && mod.app.isReady()) {
    run().catch(fail)
  } else {
    mod.app.whenReady().then(() => run()).catch(fail)
  }
})
