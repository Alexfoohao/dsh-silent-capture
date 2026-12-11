/**
 * Qt / 原生窗口路线 —— 照常可见启动，窗口一出现就让它对用户不可见。
 *
 * 为什么这条路和另两条不一样：
 *
 *   网页  → 无头浏览器，一个窗口都不开
 *   Electron → hidden 窗口 + 原生 capturePage
 *   Qt   → **必须真实可见**，只能就地隐藏
 *
 * Qt 的 grabToImage 硬要求窗口「可见」，实测两条更干净的路都不成立：
 *   hidden                     → 不出图（item's window is not visible）
 *   QT_QPA_PLATFORM=offscreen  → 不出图（同上）
 * 而 PrintWindow 在 Qt 的 D3D 渲染上拿不到内容（geom-fail，句柄还很快失效）。
 *
 * 所以做法是：照常可见启动，窗口一出现就加 WS_EX_LAYERED + WS_EX_TRANSPARENT、
 * alpha 设 0。对 DWM 它仍是可见窗口（grabToImage 照常出图），
 * 对用户它全透明、鼠标穿透、不进任务栏。
 *
 * 早先的做法是 SetWindowPos 挪到 x=-20000。用户 2026-12-10 定下硬规：
 * 任何 Bot/工具唤起的窗口只许出现在屏幕 1（物理像素 0≤x 且 x+宽≤3840），
 * 不允许负数 x —— 挪出屏幕不再合规。旧路径留在 hideMode='move' 里，
 * 只供对比实验，默认绝不走。
 *
 * 两者实测差别（同一 Qt 夹具，1350x930）：layered 出图 61528 B 且前台 pid 前后没变；
 * move 出图 60937 B 但 stoleForeground=true。逐像素比 1255500 像素里 568 个不同
 * （0.045%，差异全在夹具实时时钟与标题抗锯齿），采样色彩 649/649 完全一致。
 *
 * 因此这条路**必须**由应用自带抓图参数（如 --grab-prefix），
 * 插件不假装能通用截图。没给抓图参数就明确报错。
 *
 * 跑完必须还三样东西：窗口外观、注册表主题、前台。
 */

import { execFile } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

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
 * @param {'layered'|'move'} [opts.hideMode] 怎么让窗口别挡用户（默认 layered）
 * @param {number} [opts.x] hideMode=move 时的落点 x（默认 0；负数已不合规）
 * @param {number} [opts.y] 默认 0
 * @param {number} [opts.timeoutMs] 上限（默认 60000）
 * @returns {Promise<object>} 解析后的结构化结果 + images（带 PNG 读数）
 */
export async function captureQt(opts) {
  const {
    executablePath, grabArgs, outDir, tag = 'grab', grabPattern = '*.png', workDir,
    envPath, registryKey, registryValue = 'dark', hideMode = 'layered', x = 0, y = 0,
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
