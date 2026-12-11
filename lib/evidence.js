/**
 * 证据层 —— 把「没打扰用户」从一句结论变成可复核的物证。
 *
 * 前两版只有两次点采样（抓图前、抓图后各读一次前台）。点采样有两个漏：
 *
 *   1. 中途被抢过、抓完又还回去了 → 前后一样，看着「没打扰」，其实闪过一下
 *   2. 弹出一个不做前台的小窗（提示框、状态条、devtools 边栏）→ 前台没变，
 *      但用户屏幕上确实多了东西
 *
 * 所以这里补两样，都用原生助手，不用 PowerShell（冷启动 780ms）：
 *
 *   **窗口集 diff**  top 命令枚举全部可见顶层窗口，抓图前后各一次。
 *                    新增一个可见窗口就是实证「屏幕上多了东西」，比前台检测更狠。
 *   **全程时间线**   watch 命令常驻，按固定间隔输出小摘要行（前台 pid + 窗口数）。
 *                    它能抓住「中途抢了一下又还回去」，点采样抓不到。
 *
 * 再加上 sidecar：把这段时间线、diff、前台判定整套落成一份 JSON，放在 PNG 旁边。
 * 结论可以被事后复核，而不是只能相信返回值里的一行字。
 *
 * 关于开销：agent 单次约 55ms。watch 用 250ms 间隔，一次 2 秒的抓图约 8 条采样，
 * 每个采样是一次进程内的 EnumWindows（微秒级），不影响抓图本身的时序。
 */

import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(HERE, '..')
const AGENT = path.join(PLUGIN_ROOT, 'bin', 'silent-capture-agent.exe')

export const isWindows = process.platform === 'win32'

/** 证据层是否可用（原生助手在不在）。缺了就只能退回点采样，并如实说明。 */
export function evidenceReady() {
  return isWindows && existsSync(AGENT)
}

function runAgent(args, timeoutMs = 15000) {
  const raw = execFileSync(AGENT, args, { encoding: 'utf8', timeout: timeoutMs, windowsHide: true })
  return JSON.parse(raw.trim())
}

/**
 * Like runAgent, but a non-zero exit with a JSON body is a real answer.
 *
 * The agent uses exit 2 for "I looked and the answer is none" (no windows for that
 * pid, desktop could not be opened). execFileSync turns that into a throw and drops
 * the body, which would turn a clean "nothing there" into a crash.
 */
function runAgentAllowNo(args, timeoutMs = 15000) {
  try {
    return runAgent(args, timeoutMs)
  } catch (e) {
    const body = String(e.stdout || '').trim()
    if (body) {
      try { return JSON.parse(body.split('\n').filter(Boolean).pop()) } catch { /* fall through */ }
    }
    throw e
  }
}

/**
 * 全部显示器的真实几何（物理像素，与窗口矩形同一坐标空间）。
 *
 * 为什么必须现读而不能写死：判「窗口有没有上屏」要用主屏工作区，
 * 而主屏位置、尺寸、任务栏高度随机器变。写死 -10000 或单个宽度都会判错。
 *
 * `space` 字段标明这份数字用的是哪把尺：`physical` 表示原生助手已做 DPI 感知，
 * 与 GetWindowRect 同一空间；`logical` 表示系统在缩放，拿它比窗口矩形会判错。
 * 之前就是没做 DPI 感知，150% 的屏读成 2560 宽、窗口矩形却是 3840，
 * 于是 x=2798 的窗口在 3840 上合法、在 2560 上被判「右侧出界」——同一窗口两个结论。
 *
 * @returns {{available: boolean, primary: object|null, monitors: object[],
 *            dpiAware: boolean, space: string, deviceCaps: object|null, error?: string}}
 */
export function readScreens() {
  if (!evidenceReady()) {
    return {
      available: false, primary: null, monitors: [],
      dpiAware: false, space: 'unknown', deviceCaps: null,
      error: 'evidence layer unavailable',
    }
  }
  try {
    const j = runAgent(['screens'], 8000)
    const monitors = Array.isArray(j.monitors) ? j.monitors : []
    const primary = monitors.find((m) => m.primary) || null
    return {
      available: true,
      primary,
      monitors,
      dpiAware: Boolean(j.dpiAware),
      space: j.space || 'unknown',
      deviceCaps: j.deviceCaps || null,
    }
  } catch (e) {
    return {
      available: false, primary: null, monitors: [],
      dpiAware: false, space: 'unknown', deviceCaps: null,
      error: String(e.message || e),
    }
  }
}

/**
 * 问系统「这个窗口属于哪块屏」。
 *
 * 这是判窗口归属的权威做法：`MonitorFromWindow` 就是任务栏、Alt-Tab、
 * 「最大化到这块屏」用的同一个判定，比拿 rect 和屏幕边界手算可靠得多。
 * 手算要同时知道主屏原点、尺寸、任务栏高度、以及副屏在主屏哪一侧，
 * 任何一项写错都会把合法窗口判成越界（或反过来把越界判成合法）。
 *
 * `MONITOR_DEFAULTTONEAREST` 让完全在屏幕外的窗口也能得到答案 ——
 * 系统返回最近那块屏，而不是空，所以「挪到 -20000」的窗口照样判得出来。
 *
 * @param {number} hwnd 窗口句柄
 * @returns {{answered: boolean, primary: boolean|null, full: object|null,
 *            work: object|null, rect: object|null, centerAgrees: boolean|null,
 *            dpiAware: boolean, error?: string}}
 */
export function monitorOf(hwnd) {
  const none = {
    answered: false, primary: null, full: null, work: null,
    rect: null, centerAgrees: null, dpiAware: false,
  }
  if (!evidenceReady() || !hwnd) return { ...none, error: 'evidence layer unavailable' }
  try {
    const j = runAgent(['monitor', String(hwnd)], 8000)
    return {
      answered: Boolean(j.answered),
      primary: j.answered ? Boolean(j.primary) : null,
      full: j.full || null,
      work: j.work || null,
      rect: j.rect || null,
      centerAgrees: j.centerAgrees === undefined ? null : Boolean(j.centerAgrees),
      dpiAware: Boolean(j.dpiAware),
    }
  } catch (e) {
    return { ...none, error: String(e.message || e).split('\n')[0] }
  }
}

/**
 * 全部可见顶层窗口的一次快照。
 *
 * @returns {{available: boolean, count: number, fgHwnd: number, fgPid: number,
 *            fgName: string, windows: object[], error?: string}}
 */
export function snapshotWindows(desktop = null) {
  if (!evidenceReady()) {
    return { available: false, count: 0, fgHwnd: 0, fgPid: 0, fgName: '', windows: [], error: 'evidence layer unavailable' }
  }
  try {
    // 指名某张桌面时走 desktop 子命令。默认（不传）仍然只看用户自己的桌面 ——
    // 那是「屏幕上多了什么」这条判据的基础，不能改。
    // 为什么要这个分支：silent_launch 把目标放在私密桌面上，那种窗口对 EnumWindows
    // 完全不可见，于是「起 → 找 → 抓」在中间断掉。EnumDesktopWindows 补上另一半。
    const j = desktop ? runAgentAllowNo(['desktop', String(desktop)]) : runAgent(['top'])
    if (desktop && j.ok === false) {
      return {
        available: false, count: 0, fgHwnd: 0, fgPid: 0, fgName: '', windows: [],
        error: j.error || `could not open desktop ${desktop}`,
      }
    }
    return {
      available: true,
      count: Number(j.count) || 0,
      fgHwnd: Number(j.fgHwnd) || 0,
      fgPid: Number(j.fgPid) || 0,
      fgName: j.fgName || '',
      windows: Array.isArray(j.windows) ? j.windows : [],
    }
  } catch (e) {
    return {
      available: false, count: 0, fgHwnd: 0, fgPid: 0, fgName: '', windows: [],
      error: String(e.message || e).split('\n')[0],
    }
  }
}

/**
 * 比对两次窗口快照，找出**新增的可见顶层窗口**。
 *
 * 为什么按 hwnd 比而不是按「窗口数」比：关一个窗、开一个窗，数量不变但用户屏幕
 * 真的变了。按句柄做集合差，才能同时抓住「多了」和「换了」。
 *
 * 为什么要分「屏幕内 / 屏幕外」：Qt 路线的窗口是真可见的，只是被挪到 x=-20000。
 * 它对 IsWindowVisible 来说照样可见，直接算成「打扰」就是误报。所以按位置分级：
 * 屏幕内的新增才是用户真能看见的，屏幕外的是我们自己的已知代价，如实记但不算打扰。
 *
 * @param {object} before snapshotWindows() 的结果
 * @param {object} after  同上
 * @param {object} [opts]
 * @param {(pid: number) => boolean} [opts.isOurs] 判定某 pid 是否属于我方进程树
 * @param {object|null} [opts.primary] 主屏几何 {x,y,w,h,work:{x,y,w,h}}（见 readScreens）
 * @param {object[]} [opts.monitors] 全部显示器（见 readScreens）
 * @param {boolean} [opts.legacy] 只给老测试用的退路：没有屏幕几何时按旧阈值判
 * @returns {{comparable: boolean, added: object[], removed: object[],
 *            addedOnScreen: object[], addedOffscreen: object[], addedElsewhere: object[],
 *            verdict: string}}
 */
export function diffWindows(before, after, opts = {}) {
  const { isOurs = () => false, primary = null, monitors = [], space = 'unknown' } = opts

  // 坐标系标签，会跟着每条判定走出去。
  //   physical —— 已做 DPI 感知，屏幕几何与窗口矩形同一把尺，结论可直接信
  //   logical  —— 系统在缩放，屏幕几何被缩过，任何边界比较都不可信
  //   unknown  —— 没拿到屏幕几何，无从谈起
  const spaceLabel = space === 'physical' ? '物理像素/DPI感知'
    : (space === 'logical' ? '逻辑像素/未做DPI感知（不可信）' : '坐标系未知')

  if (!before.available || !after.available) {
    return {
      comparable: false, added: [], removed: [], addedOnScreen: [], addedOffscreen: [],
      addedElsewhere: [],
      verdict: `无法比对窗口集：${before.error || after.error || '证据层不可用'}`,
    }
  }
  const beforeSet = new Set(before.windows.map((w) => Number(w.hwnd)))
  const afterSet = new Set(after.windows.map((w) => Number(w.hwnd)))

  const added = after.windows.filter((w) => !beforeSet.has(Number(w.hwnd)))
  const removed = before.windows.filter((w) => !afterSet.has(Number(w.hwnd)))

  // 「在屏幕内」的唯一正确定义：整窗完整落在**主屏工作区**内。
  //
  // 旧版判 x <= -10000 或 x >= screenWidth 才算屏幕外，这在双屏机器上是错的：
  // 屏 2 在主屏左边（-2560~0），窗口停在 x=-1286 既不 <= -10000 也不 >= 2560，
  // 于是被归成「屏幕内」→ 后面又因为不是我方进程而写成「别的程序弹的，与本次无关」。
  // 那正是最坏的错：用「与我无关」把「我方窗口跑到屏幕 2」这条违规盖掉。
  //
  // 用户 2026-12-10 硬规：任何工具唤起的窗口只许出现在屏幕 1。
  // 所以屏幕 2、跨屏、右侧出界、被任务栏挡住，全都是违规，一律算「不在主屏」。
  const work = primary && primary.work ? primary.work : null

  // 判「这个窗口在不在主屏」——先问系统，问不到才拿 rect 算。
  //
  // 为什么优先问系统：MonitorFromWindow 就是任务栏、Alt-Tab 用的同一个判定，
  // 它知道副屏在主屏哪一侧、每块屏的原点在哪、缩放多少。拿 rect 手算要自己
  // 同时搞对主屏原点、尺寸、任务栏高度、副屏方位 —— 任何一项错，同一窗口
  // 就会在两个结论之间翻面（我们踩过：150% 的屏读成 2560，x=2798 被判出界）。
  //
  // 系统答不上来（句柄失效、助手不可用）才退回 rect，并在 where 里说明。
  //
  // 每个窗口只问一次：onPrimary 与 whereIs 都要这份答案，重复问等于每个新增
  // 窗口多起一个进程，而且两次答案理论上可能不同（窗口中途被移动）。
  const sysCache = new Map()
  const systemSays = (w) => {
    const hwnd = Number(w.hwnd)
    if (!hwnd) return null
    if (sysCache.has(hwnd)) return sysCache.get(hwnd)
    let out = null
    try {
      const m = monitorOf(hwnd)
      out = m && m.answered ? m : null
    } catch {
      out = null
    }
    sysCache.set(hwnd, out)
    return out
  }

  const onPrimary = (w) => {
    const cw = Number(w.width) || 0
    const ch = Number(w.height) || 0
    if (cw <= 0 || ch <= 0) return false // 零面积窗口用户看不见，但也不算「在主屏内」

    // 第一层：系统说它在副屏 → 直接违规，不用再算
    const sys = systemSays(w)
    if (sys) {
      if (!sys.primary) return false
      // 第二层：系统说在主屏，但窗口越出工作区（跨屏、出界、被任务栏压住）→ 也违规
      const sw = sys.work
      if (sw) {
        const x = Number(w.x) || 0
        const y = Number(w.y) || 0
        if (x < sw.x || y < sw.y) return false
        if ((x + cw) > (sw.x + sw.w)) return false
        if ((y + ch) > (sw.y + sw.h)) return false
        return true
      }
      return true
    }

    // 退路：没有系统答案，只能按主屏工作区手算
    if (!work) return null // 拿不到几何时不下结论，由调用方明确说明
    const x = Number(w.x) || 0
    const y = Number(w.y) || 0
    return x >= work.x && y >= work.y
      && (x + cw) <= (work.x + work.w) && (y + ch) <= (work.y + work.h)
  }

  // 窗口不在主屏时，说明它到底在哪 —— 落在别的屏要单独点名，不许混进「与我无关」
  const whereIs = (w) => {
    const x = Number(w.x) || 0
    const y = Number(w.y) || 0
    const cw = Number(w.width) || 0
    const ch = Number(w.height) || 0

    // 系统说是某块非主屏 → 直接点名，这是最明确的落点
    const sys = systemSays(w)
    if (sys && !sys.primary && sys.full) {
      // 屏序号按 EnumDisplayMonitors 的顺序，与 readScreens().monitors 一致
      let idx = -1
      for (let i = 0; i < monitors.length; i++) {
        const m = monitors[i]
        if (m && !m.primary && m.full && m.full.x === sys.full.x && m.full.y === sys.full.y) { idx = i; break }
      }
      const side = sys.full.x < 0 ? '（主屏左侧）'
        : (sys.full.x >= (work ? work.x + work.w : 0) ? '（主屏右侧）'
          : (sys.full.y < 0 ? '（主屏上方）' : '（主屏下方）'))
      return idx >= 0 ? `屏幕 ${idx + 1}（非主屏）${side}` : `非主屏${side}`
    }

    // 先看整窗是否完整落在某块非主屏上 —— 那是最明确的违规落点
    for (let i = 0; i < monitors.length; i++) {
      const m = monitors[i]
      if (!m || m.primary || !m.full) continue
      const f = m.full
      if (x >= f.x && y >= f.y && (x + cw) <= (f.x + f.w) && (y + ch) <= (f.y + f.h)) {
        return `屏幕 ${i + 1}（非主屏）`
      }
    }
    if (!work) return '屏幕外'
    // 再看单边完全越界（整窗在某条边之外）
    if (x + cw <= work.x) return '主屏左侧之外'
    if (x >= work.x + work.w) return '主屏右侧之外'
    if (y + ch <= work.y) return '主屏上方之外'
    if (y >= work.y + work.h) return '主屏下方之外（可能被任务栏遮挡）'
    // 最后才是「部分越界」——注意先判下边界：
    // 窗口上边在工作区内、下边被任务栏压住，是最常见的一种，
    // 直接说「跨屏或越界」等于没告诉用户到底怎么回事。
    if (y + ch > work.y + work.h) return '下边超出工作区（被任务栏遮挡）'
    if (y < work.y) return '上边超出工作区'
    if (x + cw > work.x + work.w) return '右边超出工作区'
    if (x < work.x) return '左边超出工作区'
    return '与主屏部分重叠（跨屏或越界）'
  }

  const annotated = added.map((w) => {
    const inside = onPrimary(w)
    return {
      hwnd: Number(w.hwnd),
      pid: Number(w.pid),
      class: w.class || '',
      // 不落窗口标题：标题里常是文件名、私信内容、文档名，属于用户的私事，
      // 而判定完全不依赖它（只按 hwnd / pid / 几何 / 是否我方）。只留长度，
      // 万一要核对「同一个窗口换了标题」够用。
      titleLength: String(w.title || '').length,
      rect: `${w.width}x${w.height}@${w.x},${w.y}`,
      ours: Boolean(isOurs(Number(w.pid))),
      // onScreen 取代了旧的 offscreen 布尔：几何拿不到时是 null（未判定），
      // 不能默认成「在屏幕内」也不能默认成「在外」，避免假阳性或假阴性。
      onScreen: inside,
      offscreen: inside === null ? false : !inside,
      where: inside === null ? '未判定（缺屏幕几何）' : (inside ? '主屏内' : whereIs(w)),
      // 每条判定都自带「用哪把尺量的」。
      // 不写这个，看报告的人没法判断结论是不是又拿错尺 —— 上次就是这么错的：
      // 屏幕几何是逻辑像素 2560，窗口矩形是物理像素 3840，x=2787 被判「右侧出界」，
      // 实际它在主屏内。所以坐标系不能只写在文档里，必须跟每条结论一起出来。
      space: spaceLabel,
      judgedBy: inside === null ? 'none' : (sysCache.get(Number(w.hwnd)) ? 'monitor-api' : 'rect-arithmetic'),
    }
  })

  // 用户真能看见的新增 = 落在主屏工作区内
  const addedOnScreen = annotated.filter((w) => w.onScreen === true)
  const addedOffscreen = annotated.filter((w) => w.onScreen === false)
  // 几何缺失、判不了的那些：单列，既不算看见也不算看不见
  const addedElsewhere = annotated.filter((w) => w.onScreen === null)
  const oursOnScreen = addedOnScreen.filter((w) => w.ours)
  const oursOffScreen = addedOffscreen.filter((w) => w.ours)
  const oursUntold = addedElsewhere.filter((w) => w.ours)

  let verdict
  if (added.length === 0) {
    verdict = `窗口集零新增（${before.count} → ${after.count} 个可见顶层窗口）`
  } else if (oursOnScreen.length) {
    // 最高优先级：我方窗口出现在主屏，用户可能看见了
    const list = oursOnScreen.slice(0, 5).map((w) => `${w.class || '?'} ${w.rect}`).join(', ')
    verdict = `我方在主屏内新增了 ${oursOnScreen.length} 个可见窗口：${list}`
      + ` [${spaceLabel}]——用户可能看到了`
  } else if (oursOffScreen.length) {
    // 我方窗口不在主屏：仍然是违规（用户明令只许屏幕 1），但至少没占主屏。
    // 必须把落点说出来，尤其「屏幕 2」——旧版正是在这里把它写成「与我无关」。
    const list = oursOffScreen.slice(0, 5)
      .map((w) => `${w.class || '?'} ${w.rect} → ${w.where}`).join(', ')
    const second = oursOffScreen.filter((w) => w.where.includes('屏幕 2')).length
    verdict = `我方有 ${oursOffScreen.length} 个窗口落在主屏工作区之外：${list}`
      + ` [${spaceLabel}]`
      + `——违反「只许出现在屏幕 1」，用户主屏上看不到`
      + (second ? `；其中 ${second} 个明确落在屏幕 2` : '')
  } else if (oursUntold.length) {
    verdict = `我方新增 ${oursUntold.length} 个窗口，但读不到屏幕几何，无法判定是否上屏`
  } else if (addedOffscreen.length === annotated.length) {
    // 全在主屏外且不是我方 —— 别的程序自己开的，用户主屏上看不到
    const list = annotated.slice(0, 5).map((w) => `${w.class || '?'}(${w.pid}) ${w.where}`).join(', ')
    verdict = `${annotated.length} 个新增窗口都在主屏之外，不属于我方（${list}）`
      + ` [${spaceLabel}]——用户看不到，来源未知`
  } else {
    const list = addedOnScreen.slice(0, 5).map((w) => `${w.class || '?'}(${w.pid})`).join(', ')
    verdict = `主屏内新增 ${addedOnScreen.length} 个窗口，但不属于我方进程（${list}）`
      + ` [${spaceLabel}]——别的程序自己弹的，与本次无关`
  }

  return {
    comparable: true,
    added: annotated,
    removed: removed.map((w) => ({ hwnd: Number(w.hwnd), pid: Number(w.pid), class: w.class || '' })),
    addedOnScreen,
    addedOffscreen,
    addedElsewhere,
    verdict,
  }
}

/**
 * 启动时间线采样器（常驻子进程，输出小 JSON 行）。
 *
 * 为什么要常驻而不是循环起进程：每次起进程有 spawn 开销，间隔就抖动；
 * 常驻一个进程内循环，250ms 稳定，且开销只剩 EnumWindows 本身。
 *
 * 生命期约定：父进程 close stdin → 子进程下一轮就自行退出，不留孤儿。
 *
 * @param {object} [opts]
 * @param {number} [opts.intervalMs] 采样间隔（默认 250）
 * @param {number} [opts.maxMs] 最长运行（默认 120000，防止极端情况挂死）
 * @returns {{stop: () => object[], samples: object[], error?: string}}
 */
export function startWatcher(opts = {}) {
  const intervalMs = opts.intervalMs ?? 250
  const maxMs = opts.maxMs ?? 120000
  const samples = []

  if (!evidenceReady()) {
    return { stop: () => samples, samples, error: 'evidence layer unavailable' }
  }

  let child
  try {
    child = spawn(AGENT, ['watch', String(intervalMs), String(maxMs)], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
  } catch (e) {
    return { stop: () => samples, samples, error: String(e.message || e).split('\n')[0] }
  }

  let buf = ''
  let stderr = ''
  child.stdout.on('data', (d) => {
    buf += d.toString()
    let idx
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (!line) continue
      try {
        const j = JSON.parse(line)
        samples.push({
          t: Number(j.t) || 0,
          fgHwnd: Number(j.fgHwnd) || 0,
          fgPid: Number(j.fgPid) || 0,
          fgName: j.fgName || '',
          // poll = 轮询基线；event = 前台事件钩子记下的瞬时切换。
          // 前者证明「稳定期间是谁」，后者补「一闪而过是谁」。
          src: j.src === 'event' ? 'event' : 'poll',
          // fgTitle 故意丢掉：时间线只按 pid 判定「我方有没有占据前台」，
          // 标题一个字都用不到，留住它只会把用户的文档名/私信写进 sidecar。
          count: Number(j.count) || 0,
        })
      } catch { /* 半行或末端残片，忽略 */ }
    }
  })
  child.stderr.on('data', (d) => { stderr += d.toString() })
  child.on('error', (e) => { stderr += String(e.message || e) })

  let stopped = false
  const stop = () => {
    if (stopped) return samples
    stopped = true
    try { child.stdin.end() } catch { /* 已经关了 */ }
    // 给子进程一个采样周期自己收尾；不退再 kill，绝不留下孤儿进程
    const killer = setTimeout(() => { try { child.kill() } catch { /* 已退出 */ } }, 1500)
    killer.unref?.()
    child.on('exit', () => clearTimeout(killer))
    return samples
  }

  const result = { stop, samples, error: undefined }
  Object.defineProperty(result, 'stderr', { get: () => stderr, enumerable: false })
  return result
}

/**
 * 把时间线压成结论：中途有没有出现我方进程占据前台。
 *
 * 只看 pid 集合，不看 title —— 同一个进程换标题（切标签页）不是打扰。
 *
 * @param {object[]} samples startWatcher 收集到的采样
 * @param {number[]} ourPids 我方进程 pid
 * @returns {{samples: number, spanMs: number, distinctForeground: object[],
 *            oursSeen: object[], oursMs: number, verdict: string}}
 */
export function judgeTimeline(samples, ourPids) {
  if (!samples.length) {
    return {
      samples: 0, spanMs: 0, distinctForeground: [], oursSeen: [], oursMs: 0,
      verdict: '没有时间线采样',
    }
  }
  const spanMs = samples[samples.length - 1].t - samples[0].t

  // 前台出现过哪些进程（按 pid 去重，保留首次出现顺序）
  const seen = new Map()
  for (const s of samples) {
    // 同样不落标题：只留进程名 + pid，判定与复核都用不到标题
    if (!seen.has(s.fgPid)) seen.set(s.fgPid, { pid: s.fgPid, name: s.fgName, hits: 0, events: 0 })
    const rec = seen.get(s.fgPid)
    rec.hits++
    // src=event 是 WinEvent 钩子记的瞬时切换。250ms 轮询看不见一次 60ms 的抖动，
    // 钩子能看见 —— 这类命中单独计数，判定时权重不能按「一个采样周期」算。
    if (s.src === 'event') rec.events++
  }
  const distinctForeground = [...seen.values()]

  const oursSeen = distinctForeground.filter((p) => ourPids.includes(p.pid))
  // 估算我方占据前台的总时长（采样间隔 × 命中次数 + 钩子事件各算一个最短可见时长）
  const step = samples.length > 1 ? spanMs / (samples.length - 1) : 0
  const oursMs = Math.round(oursSeen.reduce((a, p) => a + p.hits * step, 0))

  let verdict
  if (oursSeen.length) {
    const who = oursSeen
      .map((p) => `${p.name || '?'}(${p.pid})${p.events ? `，其中 ${p.events} 次由前台事件钩子抓到` : ''}`)
      .join('; ')
    verdict = `时间线抓到我方进程 ${who} 曾占据前台，累计约 ${oursMs}ms`
  } else {
    verdict = `时间线 ${samples.length} 次采样（跨度 ${spanMs}ms）内，我方进程从未占据前台`
  }

  return { samples: samples.length, spanMs, distinctForeground, oursSeen, oursMs, verdict }
}

/**
 * 收窄一份前台样本，只留判定用得着的字段。
 *
 * 标题（`title`）故意不落：它是用户的文件名、文档名、私信内容 —— 而判定只看
 * pid、进程名、归属链。sidecar 落在 PNG 旁边，谁都能翻到，不留用不上的隐私。
 *
 * @param {object} s readForeground() 的样本
 * @returns {{available: boolean, hwnd: number, pid: number, name: string,
 *            chain: number[], error?: string}}
 */
export function redactForegroundSample(s) {
  return {
    available: s.available,
    hwnd: s.hwnd,
    pid: s.pid,
    name: s.name,
    chain: s.chain,
    ...(s.error ? { error: s.error } : {}),
  }
}

/**
 * 机器标识：把机器名哈希成 12 位短串。
 *
 * 为什么要它：证据文件要能说清「这份是这台机器上拍的」。但机器名本身是
 * 用户隐私——文件一旦被整份贴到聊天里，机器名就跟着出去了。取哈希既保住
 * 「能区分」，又丢掉了「能读出」。
 *
 * @returns {string} 12 位小写十六进制；取不到机器名时为空串
 */
export function machineTag() {
  const raw = process.env.COMPUTERNAME || process.env.HOSTNAME || ''
  if (!raw) return ''
  return createHash('sha256').update(raw.toLowerCase()).digest('hex').slice(0, 12)
}

/**
 * 把绝对路径收窄成「相对落盘目录的文件名 + 所在目录的相对位置」。
 *
 * 为什么要它：sidecar 里的 `png.file` 原本是完整绝对路径，其中必含用户名
 * （`C:\Users\xxx\...`）。sidecar 只在本机，但 Bot 把整份贴出来时，
 * 用户名和目录结构就跟着出去了。
 *
 * 收窄到「文件名」就够复核用了：sidecar 与 PNG 同目录同名，拿到文件名就能找到。
 *
 * @param {string} file 绝对路径
 * @returns {string} 文件名
 */
export function redactPath(file) {
  if (typeof file !== 'string' || !file) return ''
  const parts = file.split(/[\\/]/).filter(Boolean)
  return parts.length ? parts[parts.length - 1] : ''
}

/**
 * 把整套证据写成 sidecar JSON，放在 PNG 旁边（同名 .json）。
 *
 * 为什么落盘而不只在返回值里：结论要能被事后复核。同一份证据既能给人看
 * （值里那几行），也能给下一个 Bot 读（文件里全量时间线）。
 *
 * @param {string} pngFile PNG 的落盘路径
 * @param {object} payload 证据包
 * @returns {string} sidecar 路径
 */
export function writeSidecar(pngFile, payload) {
  const file = `${pngFile.replace(/\.png$/i, '')}.evidence.json`
  // png 里的 file 收窄成文件名：sidecar 与 PNG 同目录同名，够用了。
  const safe = payload?.png && typeof payload.png === 'object'
    ? { ...payload, png: { ...payload.png, file: redactPath(payload.png.file) } }
    : payload
  const doc = {
    tool: 'silent_screenshot',
    generatedAt: new Date().toISOString(),
    // 只留一个稳定短哈希，够用来区分「同一台机器 / 不同机器」。
    // 不写 COMPUTERNAME：那是机器名，会跟着证据文件被贴出去。
    machine: machineTag(),
    ...safe,
  }
  writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, 'utf8')
  return file
}

export { AGENT }
