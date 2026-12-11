/**
 * Electron 路线 —— 隐藏窗口 + 原生 capturePage。
 *
 * 做法：不改应用一行代码，用 NODE_OPTIONS=--require=<hook> 把 electron-hook.cjs
 * 注入 Electron 主进程，由 hook 自己找应用的主窗口并调 capturePage。
 *
 * 两个踩过的坑，都在这里兜住：
 *
 *   1. ELECTRON_RUN_AS_NODE=1 会让 electron.exe 退化成普通 node，
 *      require('electron') 永远拿不到，hook 静默失效。这台机器上这个变量一直是 1，
 *      所以起进程前必须显式删掉。
 *
 *   2. --require 执行的那一刻 require('electron') 会失败（内置模块注入在后面），
 *      setImmediate 之后才正常。hook 内部已用 setImmediate 延后，这里不用管，
 *      但别在 hook 顶部改成同步 require。
 *
 * 为什么必须 capturePage 而不是 CDP 截图：实测 hidden 和 minimized 下
 * page.screenshot 走 CDP 会超时，只有 offscreen/visible 出图；capturePage 出图且
 * 与 visible 那组逐项一致。
 *
 * ★ 窗口必须由 hook 自己处理，而且要给它显示面、又不能让它抢前台 ★
 *   spawn 的 windowsHide 只管**控制台**窗口，管不了应用自己创建的 BrowserWindow。
 *   目标应用一旦 show()，窗口就实实在在地出现在用户屏幕上、进任务栏，还会把
 *   前台抢走 —— 这是「抓图时疯狂弹窗」的真正来源。所以姿态由 hook 在
 *   browser-window-created 那一刻接管（见 scripts/electron-hook.cjs）。
 *
 *   「完全隐藏」在当前 Electron 上拿不到图：
 *     window.capturePage() → Current display surface not available for capture
 *   而给显示面后走 show() 又会抢前台约 1 秒（40ms 采样前台序列量到）。
 *   默认姿态因此是 opacity + setFocusable(false)：显示面在、capturePage 出图，
 *   但 Windows 不会把前台转给这扇窗。实测我方占前台 0ms、窗口上屏 0 个。
 *   offscreen / hide 都保留，但它们在这版 Electron 上取不到帧，会如实报失败。
 */

import { spawn, execFileSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync, mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(HERE, '..')
const HOOK = path.join(PLUGIN_ROOT, 'scripts', 'electron-hook.cjs')

/** hook 是否就位。缺了它整条路线不可用。 */
export function electronReady() {
  return existsSync(HOOK)
}

/**
 * 从已有 Electron 安装里找 electron.exe（用户配了就不用）。
 * 只查环境变量与常见位置，不递归扫盘 —— 扫盘会拖住工具好几秒。
 */
export function findElectron() {
  const candidates = [
    process.env.DSH_SILENT_CAPTURE_ELECTRON,
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'electron', 'electron.exe'),
    // 常见的「工作区里带了 electron」位置，作为最后兜底
    path.join(process.env.DSH_SILENT_CAPTURE_ELECTRON_DIST || '', 'electron.exe'),
  ].filter(Boolean)
  for (const c of candidates) if (existsSync(c)) return c
  return null
}

/**
 * 对一个 Electron 应用拍一张隐藏窗口的图。
 *
 * @param {object} opts
 * @param {string} opts.executablePath electron.exe 或打包好的应用 exe
 * @param {string[]} [opts.appArgs] 传给应用的参数（通常就是应用入口路径）
 * @param {string} [opts.cwd] 工作目录
 * @param {number} [opts.waitMs] 等窗口出现的上限（默认 20000）
 * @param {number} [opts.settleMs] 窗口出现后再等多久让首帧落定（默认 1200）
 * @param {string} [opts.hideMode] 窗口姿态：opacity（默认，透明但保留显示面，实测唯一能出图
 *   且不占前台的）/ offscreen（推到屏幕外，Chromium 会判不可见、给空 buffer）/
 *   hide（完全隐藏，无显示面，同样空 buffer）
 * @param {number} [opts.offscreen] offscreen 姿态落点 x（默认 20000，正数；
 *   负数已不合规 —— 窗口只许出现在屏幕 1）
 * @param {object} [opts.env] 额外环境变量
 * @returns {Promise<{buffer: Buffer, title: string, url: string, windowState: object,
 *                    hide: object, capturePath: string, captureAttempts: object[],
 *                    electron: string, elapsedMs: number}>}
 */
export async function captureElectron(opts) {
  const {
    executablePath, appArgs = [], cwd, waitMs = 20000, settleMs = 1200,
    hideMode, offscreen, env = {}, wantText = false, textLimit = 4000,
  } = opts || {}

  if (!executablePath) throw new Error('executablePath is required for the electron route')
  if (!existsSync(executablePath)) throw new Error(`electron executable not found: ${executablePath}`)
  if (!electronReady()) throw new Error(`missing hook: ${HOOK}`)

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-silent-electron-'))
  const outFile = path.join(tmpDir, 'result.json')

  const childEnv = { ...process.env, ...env }
  // 见文件头第 1 条：这个变量在就必失效
  delete childEnv.ELECTRON_RUN_AS_NODE
  // hook 靠 --require 进来；forward-slash 是必须的，反斜杠会被 NODE_OPTIONS 的
  // 解析当成转义符吃掉路径分隔符（实测报 Cannot find module 'H:AppsDeepseek...'）。
  const requirePath = HOOK.replace(/\\/g, '/')
  childEnv.NODE_OPTIONS = [childEnv.NODE_OPTIONS, `--require=${requirePath}`].filter(Boolean).join(' ')
  childEnv.SC_HOOK_OUT = outFile
  childEnv.SC_HOOK_WAIT_MS = String(waitMs)
  childEnv.SC_HOOK_SETTLE_MS = String(settleMs)
  if (hideMode) childEnv.SC_HOOK_HIDE_MODE = String(hideMode)
  if (offscreen !== undefined && offscreen !== null) childEnv.SC_HOOK_OFFSCREEN = String(offscreen)
  // 正文回读默认关闭：页面里可能有用户自己的数据，抓图只要那张画。
  if (wantText) {
    childEnv.SC_HOOK_TEXT = '1'
    childEnv.SC_HOOK_TEXT_LIMIT = String(textLimit || 4000)
  } else {
    delete childEnv.SC_HOOK_TEXT
    delete childEnv.SC_HOOK_TEXT_LIMIT
  }

  const t0 = Date.now()
  const child = spawn(executablePath, appArgs, {
    cwd: cwd || path.dirname(executablePath),
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })

  let stderr = ''
  child.stderr.on('data', (d) => { stderr += d.toString() })
  child.stdout.on('data', () => { /* 应用自己的日志，不关心 */ })

  const exited = new Promise((resolve) => {
    child.on('exit', (code) => resolve(code))
    child.on('error', () => resolve(-1))
  })

  try {
    // 轮询结果文件：hook 抓完会写它，然后自己 app.exit(0)
    let payload = null
    const deadline = Date.now() + waitMs + settleMs + 15000
    while (Date.now() < deadline) {
      if (existsSync(outFile)) {
        try {
          const txt = readFileSync(outFile, 'utf8')
          if (txt.trim()) { payload = JSON.parse(txt); break }
        } catch { /* 还在写，下一轮再读 */ }
      }
      if (child.exitCode !== null && child.exitCode !== undefined) {
        // 进程退了，最后再看一眼文件有没有落下来
        if (existsSync(outFile)) {
          try { payload = JSON.parse(readFileSync(outFile, 'utf8')) } catch { /* 空文件 */ }
        }
        break
      }
      await new Promise((r) => setTimeout(r, 100))
    }

    if (!payload) {
      throw new Error(`no result from electron hook within ${waitMs + settleMs}ms${stderr ? `\n${stderr.slice(-800)}` : ''}`)
    }
    if (!payload.ok) {
      throw new Error(`electron hook failed: ${payload.error || 'unknown'}${stderr ? `\n${stderr.slice(-400)}` : ''}`)
    }

    return {
      buffer: Buffer.from(payload.pngBase64, 'base64'),
      title: payload.title || '',
      url: payload.url || '',
      text: payload.text || '',
      textError: payload.textError || '',
      windowState: payload.windowState || {},
      hide: payload.hide || {},
      capturePath: payload.capturePath || '',
      captureAttempts: Array.isArray(payload.captureAttempts) ? payload.captureAttempts : [],
      electron: payload.electron || '',
      elapsedMs: Date.now() - t0,
      // 我方主进程 pid。Electron 的 BrowserWindow 句柄归主进程所有，
      // 所以「窗口 pid === 这个 pid」就是判定「这扇窗是我起的」的唯一正确依据。
      // 靠「抓图期间出现的新窗口」反推会把用户自己的程序弹窗误算成我方（踩过）。
      childPid: child.pid,
    }
  } finally {
    // 必须连整棵进程树一起收掉，不能只 kill 父进程。
    //
    // Windows 上 child.kill() 只对那一个 pid 做 TerminateProcess，
    // Electron 的 GPU / renderer / utility 子进程会全部变成孤儿留下来 ——
    // 实测一次抓图留下 14 个 electron 进程，其中带窗口的那个后来自己
    // 抢了用户前台，被前台自检抓到并报成「我方抢了一次前台」。
    // 插件自己说要「不打扰」，就不能把自己制造的进程丢下不管。
    killTree(child.pid)
    // 稍等一下让 hook 自己 exit，避免留下孤儿进程
    await Promise.race([exited, new Promise((r) => setTimeout(r, 1500))])
    // 树里可能还有没退干净的（父进程先死时子进程会被重新挂到别的父上）
    killTree(child.pid)
    try { rmSync(tmpDir, { recursive: true, force: true }) } catch { /* 文件被占着 */ }
  }
}

/**
 * 结束一个进程及其所有子进程。
 *
 * 优先用 taskkill /T（Windows 自带，按父链递归），失败再退回 child.kill()。
 * 全程 windowsHide，不闪窗、不抢前台。
 */
function killTree(pid) {
  if (!pid) return
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore', windowsHide: true, timeout: 10000,
      })
      return
    } catch { /* 进程可能已经退了，退回下面 */ }
  }
  try { process.kill(pid, 'SIGKILL') } catch { /* 已经退了 */ }
}

/**
 * 这个可执行文件现在是不是已经有实例在跑？
 *
 * 为什么必须查：实测（.runs/fixture-singleton，2026-12-10）——
 * 应用申请了单例锁时，再启动一次会立刻退出（exit 0），而已运行的实例收到
 * second-instance 事件后做的第一件事是 restore + show + focus，把用户正在用的
 * 窗口顶到前台；抓图这边拿到 0 字节。也就是说这条路上「弹窗」和「失败」同时发生，
 * 是最坏的一种结果，必须在 spawn 之前就拦住。
 *
 * 用 tasklist 而不是 tasklist /FO CSV 解析：只要拿到镜像名与 pid 即可，
 * 路径比对交给调用方（同一个 exe 名可能装着好几份）。
 *
 * @param {string} executablePath
 * @returns {number[]} 已在运行的 pid 列表（空数组表示没有）
 */
export function runningInstances(executablePath) {
  if (process.platform !== 'win32') {
    // 其他平台没有同款单例语义，交给调用方自己判断
    return []
  }
  const base = path.basename(String(executablePath || ''))
  if (!base) return []
  // electron.exe 是个通用壳：真正跑起来的是同一个 electron.exe，不能一律拦。
  // 这种情况下只能靠 appArgs（应用目录）区分，由调用方把 args 传进来判断。
  if (base.toLowerCase() === 'electron.exe') return []
  try {
    const out = execFileSync('tasklist', ['/FI', `IMAGENAME eq ${base}`, '/FO', 'CSV', '/NH'], {
      encoding: 'utf8', windowsHide: true, timeout: 8000,
    })
    const pids = []
    for (const line of out.split(/\r?\n/)) {
      // "name.exe","1234","Console","1","123,456 K"
      const m = line.match(/^"([^"]+)","(\d+)"/)
      if (m && m[1].toLowerCase() === base.toLowerCase()) pids.push(Number(m[2]))
    }
    return pids
  } catch {
    return []
  }
}

export { HOOK }
