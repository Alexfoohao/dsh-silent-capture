// 从一屏窗口里推断「这个窗口该走哪条抓取路线」。
//
// 目标：Agent 想抓某个东西时，不该先知道 exe 路径、入口文件、抓图参数 ——
// 它只该说「那个人口窗口」或者「那个标题含 xxx 的窗口」，剩下的由这里推断。
//
// 纯函数，不碰 IO，好测。
//
// 判定顺序（先窄后宽）：
//   1. 明显不是目标的：不可见、最小化、太小、无标题、属于系统外壳
//   2. electron：进程名是 electron / 路径里有 electron.exe；或 class 是
//      Chrome_WidgetWin_1 且进程名不像浏览器（浏览器另有 web 路线更好用）
//   3. qt：路径或进程名带 qt5/qt6/qtwebengine，或 class 以 Qt 开头
//   4. native：其余有标题有尺寸的真实窗口
//   5. web：浏览器窗口单独给 route='web'，因为用 url 走无头更干净，
//      不必去动用户正在用的那个浏览器窗口

// 这些进程的窗口是桌面外壳的一部分，不是用户想要的内容
const SHELL_PROC = new Set([
  'explorer', 'searchhost', 'startmenuexperiencehost', 'shellexperiencehost',
  'textinputhost', 'applicationframehost', 'systemsettings', 'lockapp',
  'dwm', 'winlogon', 'csrss', 'sihost', 'ctfmon', 'runtimebroker',
  'electron', // 裸 electron 进程名没有信息量，靠 path 判才有意义（下面单独处理）
])

// 已知浏览器：这类窗口对 Agent 来说用 web 路线（无头 + url）更干净
const BROWSER_PROC = new Set([
  'chrome', 'msedge', 'firefox', 'brave', 'opera', 'vivaldi', 'chromium',
  '360se', '360chrome', 'qqbrowser', 'sogouexplorer', 'maxthon', 'liebao',
])

// 完全不该出现在候选里的窗口类
const JUNK_CLASS = new Set([
  'Shell_TrayWnd', 'Shell_SecondaryTrayWnd', 'Progman', 'WorkerW',
  'Windows.UI.Core.CoreWindow', 'ApplicationFrameWindow',
  'DV2ControlHost', 'MsgrIMEWindowClass', 'IME',
])

const MIN_W = 160
const MIN_H = 120

function lower(s) { return String(s || '').toLowerCase() }

/** class 字符串里带 Qt 的通用特征 */
function looksQt(cls, proc, exePath) {
  const c = lower(cls)
  const p = lower(proc)
  const e = lower(exePath)
  if (c.startsWith('qt')) return true
  if (/\bqt[56]\b/.test(p) || p.startsWith('qt')) return true
  if (e.includes('\\qt5') || e.includes('\\qt6') || e.includes('qtwebengine')) return true
  if (e.includes('\\qt\\')) return true
  return false
}

/** 这扇窗是不是 Electron 应用自己的窗 */
function looksElectron(cls, proc, exePath) {
  const p = lower(proc)
  const e = lower(exePath)
  const c = lower(cls)
  if (p === 'electron' || p.startsWith('electron')) return true
  if (e.endsWith('\\electron.exe')) return true
  // Chrome_WidgetWin_1 是 Chromium 系通用类名：electron 应用也用它。
  // 但浏览器也用，所以浏览器在上面已经被单独归类，到这里可以认。
  if (c === 'chrome_widgetwin_1' && !BROWSER_PROC.has(p)) return true
  return false
}

/**
 * 判断一条窗口记录该走哪条路线。
 * 返回 { route, reason, usable, runningWarning } —— usable=false 表示这条路需要调用方补参数。
 */
function classify(win) {
  const proc = lower(win.proc)
  const exePath = String(win.path || '')
  const cls = String(win.class || '')

  if (BROWSER_PROC.has(proc)) {
    return {
      route: 'web',
      usable: true,
      reason: `浏览器进程 ${win.proc}；给它 url 走无头浏览器，不必动用户正在用的这扇窗`,
    }
  }
  if (looksElectron(cls, proc, exePath)) {
    // ★ 已经在运行的 Electron 应用不能直接抓 ★
    // 实测（.runs/fixture-singleton，2026-12-10）：应用申请了单例锁时，
    // 第二次启动会立刻退出，而已运行的实例收到 second-instance 事件后
    // 做的第一件事就是把窗口 restore + show + focus —— 用户正在用的窗口
    // 被顶到前台，而抓图这边拿到的是 0 字节。
    // 能枚举到这扇窗，就说明该进程正在运行，所以这里一律标 running。
    return {
      route: 'electron',
      usable: false,
      running: true,
      reason: '这扇 Electron 窗口现在正在运行 —— 不要对它直接抓：单例锁会让已运行实例'
        + '把现有窗口 restore+show+focus，把用户正在用的窗口顶到前台，而抓图只会拿到 0 字节。'
        + '换做法：这道应用的页面走 web 路线（给 url），或者等应用关闭后再抓新起的实例',
    }
  }
  if (looksQt(cls, proc, exePath)) {
    return {
      route: 'qt',
      usable: false,
      running: true,
      reason: 'Qt 窗口：必须由目标程序自带抓图参数，抓到的是目标自己画的图',
    }
  }
  return {
    route: 'native',
    usable: false,
    running: true,
    reason: '原生窗口：本插件只提供 electron / qt / web 三条路线，这扇窗需要先用 PrintWindow 类工具或换成 web 路线',
  }
}

/**
 * 把一屏窗口筛成候选清单。
 *
 * @param {Array} windows  top 命令返回的 windows 数组
 * @param {Object} opts    { includeShell, includeMinimized, minWidth, minHeight }
 * @returns {Array} 按「越像真人想要的目标」排序的候选
 */
function pickTargets(windows, opts = {}) {
  const minW = opts.minWidth || MIN_W
  const minH = opts.minHeight || MIN_H
  const includeShell = Boolean(opts.includeShell)
  const includeMinimized = Boolean(opts.includeMinimized)

  const out = []
  for (const w of (Array.isArray(windows) ? windows : [])) {
    // 底层枚举偶尔会给出空行；脏数据一律跳过，不让它把整次列举拖崩
    if (!w || typeof w !== 'object') continue
    const proc = lower(w.proc)
    const cls = String(w.class || '')
    const title = String(w.title || '')
    const width = Number(w.width) || 0
    const height = Number(w.height) || 0

    // 系统外壳窗口：即使 includeShell 也仍然排除，它们不是「能抓的内容」
    if (JUNK_CLASS.has(cls)) continue
    if (!includeShell && SHELL_PROC.has(proc) && proc !== 'electron') continue
    if (!includeMinimized && w.minimized) continue
    if (width < minW || height < minH) continue
    if (!title.trim()) continue

    const c = classify(w)
    out.push({
      hwnd: w.hwnd,
      pid: w.pid,
      proc: w.proc,
      title: title.trim(),
      path: w.path || '',
      class: cls,
      width,
      height,
      rect: `${w.x},${w.y} ${width}x${height}`,
      route: c.route,
      usable: c.usable,
      running: Boolean(c.running),
      reason: c.reason,
    })
  }

  // 排序：可用的路线优先，然后面积大的优先（大窗口通常是主窗口，不是小浮层）。
  // 「已运行」不参与排序，但要参与 usable —— 已运行的 Electron 标记为不可抓，
  // 自然落到后面，模型先看到能抓的。
  out.sort((a, b) => {
    if (a.usable !== b.usable) return a.usable ? -1 : 1
    const areaA = a.width * a.height
    const areaB = b.width * b.height
    return areaB - areaA
  })
  return out
}

export { pickTargets, classify, looksElectron, looksQt, SHELL_PROC, BROWSER_PROC, JUNK_CLASS, MIN_W, MIN_H }
