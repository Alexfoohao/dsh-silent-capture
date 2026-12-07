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
 * page.screenshot 走 CDP 会超时，只有 offscreen/visible 出图；capturePage 四种
 * 姿态全部出图，且与 visible 那组逐项一致。
 */

import { spawn } from 'node:child_process'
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
 * @param {object} [opts.env] 额外环境变量
 * @returns {Promise<{buffer: Buffer, title: string, url: string, windowState: object,
 *                    electron: string, elapsedMs: number}>}
 */
export async function captureElectron(opts) {
  const {
    executablePath, appArgs = [], cwd, waitMs = 20000, settleMs = 1200, env = {},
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
      windowState: payload.windowState || {},
      electron: payload.electron || '',
      elapsedMs: Date.now() - t0,
    }
  } finally {
    try { child.kill() } catch { /* 已经退了 */ }
    // 稍等一下让 hook 自己 exit，避免留下孤儿进程
    await Promise.race([exited, new Promise((r) => setTimeout(r, 1500))])
    try { rmSync(tmpDir, { recursive: true, force: true }) } catch { /* 文件被占着 */ }
  }
}

export { HOOK }
