/**
 * Qt / 原生窗口路线。
 *
 * 为什么这条路和另两条不一样：
 *
 *   网页    → 无头浏览器，一个窗口都不开
 *   Electron → hidden 窗口 + 原生 capturePage
 *   Qt      → 目标自己出图，窗口得有地方待着
 *
 * Qt 的 grabToImage 硬要求窗口「可见」。两条更干净的路实测都不成立：
 *   hidden                     → 不出图（item's window is not visible）
 *   QT_QPA_PLATFORM=offscreen  → 不出图（同上）
 * 而 PrintWindow 在 Qt 的 D3D 渲染上拿不到内容（geom-fail，句柄还很快失效）。
 *
 * ## 两种停放方式
 *
 * **private-desktop（默认，2026-12-11 起）**
 *   把目标起在一次性的私密桌面上（silent_launch 那套：CreateDesktopW +
 *   STARTUPINFO.lpDesktop）。窗口在那边是**真的可见**，所以 grabToImage 照常出图；
 *   而 DWM 只合成 input desktop，用户屏幕上一个像素都没有。
 *   实测：出图 61978 B、exitCode=0、addedOnScreen=0、stoleForeground=false、
 *   用户桌面新增窗口 0 个（逐窗口 diff 核对，不是只看计数）。
 *
 * **layered（旧路，保留作回退）**
 *   在用户桌面上照常可见启动，窗口一出现就加 WS_EX_LAYERED + WS_EX_TRANSPARENT、
 *   alpha 设 0。对 DWM 它仍是可见窗口（出图正常），对用户全透明、鼠标穿透。
 *   代价是窗口**真实可见约 0.8 秒**（要等目标写完图才敢涂透明，提前涂会让图发灰）。
 *   实测 845 ms。所以它不再是默认。
 *
 * 更早还有 hideMode='move'（SetWindowPos 到 -20000）。用户 2026-12-10 定下硬规：
 * 任何 Bot/工具唤起的窗口只许出现在屏幕 1，不允许负坐标 —— 那条已废止，
 * 代码保留只为对比实验，默认绝不走。
 *
 * 两种方式都必须由应用自带抓图参数（如 --grab-prefix），插件不假装能通用截图。
 * 没给抓图参数就明确报错。
 *
 * 跑完必须还三样东西：窗口外观、注册表主题、前台。
 * private-desktop 少还一样：桌面随进程消失，不需要还原外观。
 */

import { execFile } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { launchHidden } from './launch.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(HERE, '..')
const QT_SCRIPT = path.join(PLUGIN_ROOT, 'scripts', 'qt.ps1')
const POWERSHELL = 'powershell.exe'

/** Qt 路线是否可用（PowerShell 脚本在不在）。 */
export function qtReady() {
  return process.platform === 'win32' && existsSync(QT_SCRIPT)
}

/**
 * 跑一次 Qt 静默抓图。
 *
 * @param {object} opts
 * @param {string} opts.executablePath 目标可执行文件
 * @param {string} opts.grabArgs 传给目标的参数（必须含它自己的抓图参数）
 * @param {string} [opts.outDir] 出图目录
 * @param {string} [opts.tag] 文件名前缀
 * @param {string} [opts.grabPattern] 出图文件名模式（默认 *.png）
 * @param {string} [opts.workDir] 工作目录
 * @param {string} [opts.envPath] `;` 分隔的额外 PATH（Qt DLL 目录）
 * @param {string} [opts.registryKey] 会被改写的注册表键
 * @param {string} [opts.registryValue] 键下的值名（默认 dark）
 * @param {'private-desktop'|'layered'|'move'} [opts.hideMode] 窗口停在哪（默认 private-desktop）
 * @param {number} [opts.x] hideMode=move 时的落点 x（默认 0；负数已不合规）
 * @param {number} [opts.y] 默认 0
 * @param {number} [opts.timeoutMs] 上限（默认 60000）
 * @returns {Promise<object>} 解析后的结构化结果 + images（带 PNG 读数）
 */
export async function captureQt(opts) {
  const {
    executablePath, grabArgs, outDir, tag = 'grab', grabPattern = '*.png', workDir,
    envPath, registryKey, registryValue = 'dark', hideMode = 'private-desktop', x = 0, y = 0,
    timeoutMs = 60000, wantText = false, textLimit = 4000,
  } = opts || {}

  if (!qtReady()) throw new Error(`qt route unavailable (missing ${QT_SCRIPT} or not Windows)`)
  if (!executablePath) throw new Error('executablePath is required for the qt route')
  if (!existsSync(executablePath)) throw new Error(`executable not found: ${executablePath}`)
  if (!grabArgs || !grabArgs.trim()) {
    throw new Error(
      'the qt route needs the target to produce its own image; pass grabArgs including the app\'s '
      + 'grab switches (for example --grab-prefix <dir> --grab-no-focus). '
      + 'Qt cannot be captured generically: hidden and offscreen produce no image, and PrintWindow '
      + 'gets nothing from a D3D-rendered Qt window.',
    )
  }

  // 私密桌面：目标在一个用户看不到的桌面上真实可见地跑，出完图就退出。
  // 这条路不需要「藏窗口」这一步，也就没有可见时长。
  if (hideMode === 'private-desktop') {
    return await captureQtPrivate({
      executablePath, grabArgs, outDir, grabPattern, workDir, envPath, timeoutMs,
    })
  }

  const args = [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', QT_SCRIPT,
    '-Exe', executablePath,
    '-GrabArgs', grabArgs,
    '-Tag', tag,
    '-GrabPattern', grabPattern,
    '-HideMode', hideMode,
    '-X', String(x),
    '-Y', String(y),
    '-TimeoutMs', String(timeoutMs),
  ]
  if (outDir) args.push('-Out', outDir)
  if (workDir) args.push('-WorkDir', workDir)
  if (envPath) args.push('-EnvPath', envPath)
  if (registryKey) args.push('-RegistryKey', registryKey, '-RegistryValue', registryValue)
  // 文字回读必须在目标活着时做：它抓完图就退出，窗口随之消失。
  if (wantText) args.push('-WantText', '-TextLimit', String(textLimit || 4000))

  const startedAt = Date.now()
  const { stdout, stderr, code } = await new Promise((resolve) => {
    execFile(
      POWERSHELL, args,
      { windowsHide: true, maxBuffer: 8 * 1024 * 1024, timeout: timeoutMs + 30000 },
      (err, out, errOut) => resolve({ stdout: out || '', stderr: errOut || '', code: err ? (err.code ?? 2) : 0 }),
    )
  })

  const finishedAt = Date.now()

  // 最后一行才是 JSON（前面可能有 PowerShell 的杂音）。
  // 行首可能带 BOM 或多余空白 —— 直接 startsWith('{') 会漏掉，必须先剥掉。
  const line = stdout
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((l) => l.replace(/^\uFEFF/, '').trim())
    .filter((l) => l.startsWith('{'))
    .pop()
  if (!line) {
    throw new Error(`qt route produced no result (exit ${code})\n${(stderr || stdout).slice(-800)}`)
  }
  let parsed
  try { parsed = JSON.parse(line) } catch (e) {
    throw new Error(`qt route returned unparsable result: ${e.message}\n${line.slice(0, 400)}`)
  }
  parsed.scriptExitCode = code

  // 把产出文件补上实际尺寸 —— PowerShell 侧只给了字节数。
  //
  // 同时做第二道防线：PowerShell 已经按基线过滤过，但 mtime 精度、跨盘复制、
  // 目标把旧文件改个名都可能有漏。这里再按「修改时间必须落在本次运行区间内」
  // 卡一遍，并剔除 mtime 远早于启动的时刻。目标这次没出图就必须是空，
  // 不许把目录里的旧图顶上（这是曾经的真实缺陷：Qt 无图时返回了别的路线旧图）。
  if (Array.isArray(parsed.images)) {
    const lo = startedAt - 5000
    const hi = finishedAt + 5000
    const kept = []
    for (const im of parsed.images) {
      let st
      try { st = statSync(im.file) } catch { continue }
      if (st.mtimeMs < lo || st.mtimeMs > hi) continue
      kept.push({ ...im, bytes: st.size, mtimeMs: st.mtimeMs })
    }
    parsed.freshImagesDropped = parsed.images.length - kept.length
    parsed.images = kept
  }

  return parsed
}

/**
 * Qt 抓图的私密桌面实现。
 *
 * 目标起在一次性的私密桌面上，窗口在那里真实可见 —— grabToImage 要的就是这个 ——
 * 而 DWM 只合成 input desktop，用户屏幕上不会有它的像素。
 *
 * 与 layered 那条路的区别：
 *   - 没有「窗口可见了多久」这回事，所以不报 exposureMs
 *   - 不需要还原窗口外观（窗口随进程一起消失）
 *   - 不用经过 qt.ps1（那脚本整套是为「在用户桌面上藏窗口」写的）
 *
 * 注意 grabArgs 里**不要**包含取巧的绕法：这条路不需要，也不该出现 cmd。
 * cmd.exe 有自己的引号规则，不认 CommandLineToArgvW 的 \" 转义，经它一过
 * 内层引号就坏了（实测每条 cmd /c 命令链都是 exitCode=1、什么都不落盘）。
 * 所以 PATH 走 envPath 直接给到目标进程，不套 shell。
 *
 * @param {object} o
 * @returns {Promise<object>} 与 layered 分支同形的结果
 */
async function captureQtPrivate(o) {
  const { executablePath, grabArgs, outDir, grabPattern = '*.png', workDir, envPath, timeoutMs } = o

  const dir = outDir || path.join(PLUGIN_ROOT, '.shots', 'qt')
  const startedAt = Date.now()

  // grabArgs 拆成 argv。规则与 qt.ps1 一致：双引号包起来的算一个整体，
  // 其余按空白切。结尾分隔符由 normalizer 补，这里不动。
  const argv = splitArgs(grabArgs)

  const res = await launchHidden({
    executablePath,
    args: argv,
    cwd: workDir || path.dirname(executablePath),
    envPath,
    // 目标写完图就自己退出，等到它退比猜一个固定时长靠谱。
    // 上限由 timeoutMs 控制；waitMs 只是「最多观察这么久」。
    waitMs: Math.max(1000, Math.min(timeoutMs, 30000)),
    keepAlive: false,
    timeoutMs: timeoutMs + 15000,
  })

  const finishedAt = Date.now()

  // 目标自己写的图：按修改时间落在本次区间内为准，防止把目录里的旧图顶上。
  const lo = startedAt - 5000
  const hi = finishedAt + 5000
  const re = globToRe(grabPattern)
  const images = []
  let names = []
  try { names = readdirSync(dir) } catch { names = [] }
  for (const f of names) {
    if (!re.test(f)) continue
    const full = path.join(dir, f)
    let st
    try { st = statSync(full) } catch { continue }
    if (st.mtimeMs < lo || st.mtimeMs > hi) continue
    images.push({ file: full, bytes: st.size, mtimeMs: st.mtimeMs })
  }

  const parsed = {
    ok: images.length > 0,
    route: 'qt',
    hideMode: 'private-desktop',
    desktop: res.desktop,
    privateDesktop: res.privateDesktop,
    // 私密桌面上窗口本来就看不见 —— 这两个字段保留是为了让三条路线的
    // 结果同形，不是「碰巧为 0」。
    exposureMs: 0,
    exposureNote: '目标运行在私密桌面，DWM 不合成那张桌面，用户屏幕上没有它的像素',
    stoleForeground: Boolean(res.stoleForeground),
    addedOnScreen: Number(res.addedOnScreen) || 0,
    addedWindows: res.addedWindows || [],
    windowsBefore: res.windowsBefore,
    windowsAfter: res.windowsAfter,
    fgBeforePid: res.fgBeforePid, fgBeforeName: res.fgBeforeName,
    fgAfterPid: res.fgAfterPid, fgAfterName: res.fgAfterName,
    // 本次真正启动的目标 pid —— 前台归属自检拿它当锚点。
    // 没有它，调用方只能退回「以自己为锚点」，会把宿主里别的会话派生的进程
    // 全算成我方（实测把另一个项目的常驻 electron 报成了我方抢前台）。
    targetPid: Number(res.targetPid) || 0,
    ourPids: Array.isArray(res.ourPids) ? res.ourPids.map(Number).filter((n) => n > 0) : [],
    exitCode: res.exitCode,
    elapsedMs: finishedAt - startedAt,
    images,
    outDir: dir,
  }

  if (images.length === 0) {
    const tail = String(res.stderr || res.stdout || '').trim().slice(-400)
    parsed.error = 'target produced no image on the private desktop'
      + (tail ? `; target said: ${tail}` : '')
      + `; exitCode=${res.exitCode}`
  }

  return parsed
}

/** 按双引号分组切参数（与 qt.ps1 的切法一致）。 */
function splitArgs(s) {
  const out = []
  let cur = ''
  let quoted = false
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c === '"') { quoted = !quoted; continue }
    if (!quoted && (c === ' ' || c === '\t')) {
      if (cur) { out.push(cur); cur = '' }
      continue
    }
    cur += c
  }
  if (cur) out.push(cur)
  return out
}

/** 把 *.png 这种简单通配转成正则。 */
function globToRe(pat) {
  const esc = String(pat).replace(/[.+^${}()|[\]\\]/g, '\\$&')
  return new RegExp('^' + esc.replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i')
}

/** 把一个目录里的 png 按时间排好，供调用方拿最新那张。 */
export function listPngs(dir) {
  try {
    return readdirSync(dir)
      .filter((f) => f.toLowerCase().endsWith('.png'))
      .map((f) => path.join(dir, f))
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
  } catch { return [] }
}

export { QT_SCRIPT }
