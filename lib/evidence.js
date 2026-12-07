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
 * 全部可见顶层窗口的一次快照。
 *
 * @returns {{available: boolean, count: number, fgHwnd: number, fgPid: number,
 *            fgName: string, windows: object[], error?: string}}
 */
export function snapshotWindows() {
  if (!evidenceReady()) {
    return { available: false, count: 0, fgHwnd: 0, fgPid: 0, fgName: '', windows: [], error: 'evidence layer unavailable' }
  }
  try {
    const j = runAgent(['top'])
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
 * @param {number} [opts.offscreenX] 小于此 x 视为屏幕外（默认 -10000）
 * @param {number} [opts.screenWidth] 屏幕宽（用于判断右侧外）
 * @returns {{comparable: boolean, added: object[], removed: object[],
 *            addedOnScreen: object[], addedOffscreen: object[], verdict: string}}
 */
export function diffWindows(before, after, opts = {}) {
  const { isOurs = () => false, offscreenX = -10000, screenWidth = 0 } = opts

  if (!before.available || !after.available) {
    return {
      comparable: false, added: [], removed: [], addedOnScreen: [], addedOffscreen: [],
      verdict: `无法比对窗口集：${before.error || after.error || '证据层不可用'}`,
    }
  }
  const beforeSet = new Set(before.windows.map((w) => Number(w.hwnd)))
  const afterSet = new Set(after.windows.map((w) => Number(w.hwnd)))

  const added = after.windows.filter((w) => !beforeSet.has(Number(w.hwnd)))
  const removed = before.windows.filter((w) => !afterSet.has(Number(w.hwnd)))

  // 一个窗口算不算「屏幕外」：整窗落在左边界之外，或右边界之外
  const isOffscreen = (w) => {
    const x = Number(w.x) || 0
    const width = Number(w.width) || 0
    if (x <= offscreenX) return true
    if (screenWidth > 0 && x >= screenWidth) return true
    return false
  }

  const annotated = added.map((w) => ({
    hwnd: Number(w.hwnd),
    pid: Number(w.pid),
    class: w.class || '',
    // 不落窗口标题：标题里常是文件名、私信内容、文档名，属于用户的私事，
    // 而判定完全不依赖它（只按 hwnd / pid / 几何 / 是否我方）。只留长度，
    // 万一要核对「同一个窗口换了标题」够用。
    titleLength: String(w.title || '').length,
    rect: `${w.width}x${w.height}@${w.x},${w.y}`,
    ours: Boolean(isOurs(Number(w.pid))),
    offscreen: isOffscreen(w),
  }))

  // 用户真能看见的新增 = 在屏幕内
  const addedOnScreen = annotated.filter((w) => !w.offscreen)
  const addedOffscreen = annotated.filter((w) => w.offscreen)
  const oursOnScreen = addedOnScreen.filter((w) => w.ours)

  let verdict
  if (added.length === 0) {
    verdict = `窗口集零新增（${before.count} → ${after.count} 个可见顶层窗口）`
  } else if (annotated.every((w) => w.offscreen && w.ours)) {
    verdict = `${annotated.length} 个新增窗口全部在屏幕外，且都是我方的（挪出屏幕的），用户看不到`
  } else if (oursOnScreen.length) {
    const list = oursOnScreen.slice(0, 5).map((w) => `${w.class || '?'} ${w.rect}`).join(', ')
    verdict = `我方在屏幕内新增了 ${oursOnScreen.length} 个可见窗口：${list}——用户可能看到了`
  } else if (addedOffscreen.length === annotated.length) {
    // 全在屏幕外但不是我方 —— 别的程序自己开的，用户看不到但无法归因
    const list = annotated.slice(0, 5).map((w) => `${w.class || '?'}(${w.pid})`).join(', ')
    verdict = `${annotated.length} 个新增窗口在屏幕外，不属于我方（${list}）——用户看不到，来源未知`
  } else {
    const list = addedOnScreen.slice(0, 5).map((w) => `${w.class || '?'}(${w.pid})`).join(', ')
    verdict = `屏幕内新增 ${addedOnScreen.length} 个窗口，但不属于我方进程（${list}）——别的程序自己弹的，与本次无关`
  }

  return {
    comparable: true,
    added: annotated,
    removed: removed.map((w) => ({ hwnd: Number(w.hwnd), pid: Number(w.pid), class: w.class || '' })),
    addedOnScreen,
    addedOffscreen,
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
