/**
 * 前台观测与还原 —— 「自证没打扰」的那一半。
 *
 * 只比较「抓图前后前台是否同一个窗口」不够用：别的程序自己会抢前台（实测跑脚本
 * 期间两个无关应用之间来回换过三次，与截图无关），会误报成「打扰了用户」。
 *
 * 真正的判据是：新前台是不是**我们自己起的进程树里的**。所以这里做三件事：
 *   1. 抓图前后各读一次前台（pid / 进程名 / 窗口标题）
 *   2. 拿到「后」那次前台的父进程链，往上追 12 层
 *   3. 链里出现我方 pid 之一 → 判定为「我方抢了前台」，不是「别的程序换过前台」
 *
 * 读取走编译好的原生助手 bin/silent-capture-agent.exe（≈55ms 一次），
 * 不靠 PowerShell（冷启动 ≈780ms，每次截图前后各读一次就是 1.6s 纯开销），
 * 也不靠 WMI（部分机器把 Winmgmt 停了）。
 */

import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(HERE, '..')
const AGENT = path.join(PLUGIN_ROOT, 'bin', 'silent-capture-agent.exe')

export const isWindows = process.platform === 'win32'

/** 原生助手是否就位。缺了它前台自检只能报「无法判定」，不能假装没抢。 */
export function agentReady() {
  return isWindows && existsSync(AGENT)
}

function runAgent(args, timeoutMs = 15000) {
  const raw = execFileSync(AGENT, args, { encoding: 'utf8', timeout: timeoutMs, windowsHide: true })
  return JSON.parse(raw.trim())
}

/**
 * 把原生助手 `fg` 的原始应答规整成前台样本。
 *
 * 单独抽出来是为了能被测试钉住：目标退出、切换桌面、锁屏这些时刻屏幕上根本没有
 * 前台窗口，助手仍回 `ok:true`，但 `hwnd` / `pid` 都是 0。那不是「前台变成了
 * pid 0」，是「这一刻读不到」。当成读到了，结论会变成「别的程序自己切的」——
 * 把「无法自证」粉饰成「与我无关」，正是这个插件最不该犯的错。
 *
 * @param {object} j 原生助手的 JSON 应答
 * @returns {{available: boolean, hwnd: number, pid: number, name: string,
 *            title: string, chain: number[], error?: string}}
 */
export function normalizeForegroundSample(j) {
  const pid = Number(j?.pid) || 0
  if (!pid) {
    return {
      available: false, hwnd: 0, pid: 0, name: '', title: '', chain: [],
      error: 'no foreground window at sample time (pid 0)',
    }
  }
  return {
    available: true,
    hwnd: Number(j.hwnd) || 0,
    pid,
    name: j.name || '',
    title: j.title || '',
    chain: Array.isArray(j.chain) ? j.chain.map(Number) : [],
  }
}

/**
 * 读一次前台。
 *
 * @returns {{available: boolean, hwnd: number, pid: number, name: string, title: string,
 *            chain: number[], error?: string}}
 *   非 Windows、原生助手缺失、或这一刻读不到前台时 available=false —— 调用方必须
 *   把这种情况当作「无法自证」如实报出去，而不是当作「没抢前台」。
 */
export function readForeground() {
  if (!isWindows) {
    return { available: false, hwnd: 0, pid: 0, name: '', title: '', chain: [], error: 'not Windows' }
  }
  if (!agentReady()) {
    return {
      available: false, hwnd: 0, pid: 0, name: '', title: '', chain: [],
      error: `missing native helper: ${AGENT}`,
    }
  }
  try {
    return normalizeForegroundSample(runAgent(['fg']))
  } catch (e) {
    return {
      available: false, hwnd: 0, pid: 0, name: '', title: '', chain: [],
      error: String(e.message || e).split('\n')[0],
    }
  }
}

/** 某个 pid 的父链（含自己，向上 12 层）。 */
export function ancestorChain(pid) {
  if (!isWindows || !pid || !agentReady()) return []
  try {
    const j = runAgent(['chain', String(pid)])
    return Array.isArray(j.chain) ? j.chain.map(Number) : []
  } catch {
    return []
  }
}

/** 把某个窗口还给前台。失败返回 false —— 调用方据此以 exit 3 报「还原失败」。 */
export function restoreForeground(hwnd) {
  if (!isWindows || !hwnd || !agentReady()) return { restored: false, error: 'not available' }
  try {
    const j = runAgent(['restore', String(hwnd)])
    return { restored: Boolean(j.ok), now: j.nowName || '', nowPid: Number(j.nowPid) || 0 }
  } catch (e) {
    return { restored: false, error: String(e.message || e).split('\n')[0] }
  }
}

/**
 * 抓图前后的前台对照 —— 工具返回里那段「前 pid/进程名 → 后 pid/进程名 + 归属链」。
 *
 * @param {object} before readForeground() 的抓图前结果
 * @param {object} after  readForeground() 的抓图后结果
 * @param {number[]} ourPids 我方进程（含全部子进程）的 pid
 * @returns {{stole: boolean, attributable: boolean, restored: boolean,
 *            changedByOthers: boolean, restoredBy: string}} 判定结果
 *   - stole: 新前台出现在我方进程树里 —— 这次是我们打扰了用户
 *   - attributable: 能不能判定（缺原生助手 / 非 Windows 时为 false，必须如实报）
 *   - changedByOthers: 前后确实变了，但变到的不是我方 —— 与本次抓图无关
 *   - restoredBy: 抢了之后有没有还原回原来的窗口
 */
export function judgeForeground(before, after, ourPids) {
  const attributable = before.available && after.available
  if (!attributable) {
    return { stole: false, attributable: false, restored: false, changedByOthers: false, restoredBy: 'unknown' }
  }
  const changed = before.pid !== after.pid
  const inOurs = after.pid > 0 && after.chain.some((p) => ourPids.includes(p))

  if (!changed) {
    return { stole: false, attributable: true, restored: false, changedByOthers: false, restoredBy: 'not-needed' }
  }
  if (!inOurs) {
    // 前后不同，但新前台不在我方进程树里：别的程序自己换的，与本次无关。
    return { stole: false, attributable: true, restored: false, changedByOthers: true, restoredBy: 'not-needed' }
  }

  // 真抢了。尝试还原到抓图前那个窗口，还原结果如实记录 —— 还原成功也只是「擦边」。
  const r = restoreForeground(before.hwnd)
  return {
    stole: true,
    attributable: true,
    restored: r.restored,
    changedByOthers: false,
    restoredBy: r.restored ? `${before.name}(${before.pid})` : `failed: ${r.error || 'unknown'}`,
  }
}

/** 人读的一行：`AppA(17872) → AppB(45668)`。 */
export function describeNode(node) {
  if (!node.available) return `(无法读取前台：${node.error || 'unknown'})`
  return `${node.name || '?'}(${node.pid})`
}

/**
 * 把前后两次样本 + 判定结果拼成工具返回里的 `foreground` 块。
 *
 * 每条分支只说它知道的事：
 *   - 判定不了 → 写明为什么判定不了，绝不一笔带过
 *   - 真抢了 → 如实报出，还原成功也只算「擦边」
 *   - 明确是别人切的 → 说明与我方无关
 *   - 全程没动 → 才可以说「没打扰使用者」
 *
 * @param {object} before readForeground() 的抓图前样本
 * @param {object} after  readForeground() 的抓图后样本
 * @param {object} verdict judgeForeground() 的判定
 * @param {number[]} ourPids 我方进程 pid
 */
export function foregroundReport(before, after, verdict, ourPids) {
  const chain = after.chain?.length ? after.chain.join(' < ') : '(空)'

  let conclusion
  if (!verdict.attributable) {
    // 读不到就如实说读不到，绝不当成「没抢」
    conclusion = `无法自证：${before.error || after.error || '前台探针不可用'}`
  } else if (verdict.stole) {
    conclusion = verdict.restored
      ? `我方抢了一次前台，已还原给 ${verdict.restoredBy}（算擦边，如实报出）`
      : `我方抢了一次前台且还原失败（${verdict.restoredBy}）`
  } else if (verdict.changedByOthers) {
    conclusion = '前台换过，但换到的是别的程序自己切的，与本次抓图无关'
  } else {
    conclusion = '前台没动过，没打扰使用者'
  }

  return {
    before: describeNode(before),
    after: describeNode(after),
    chain,
    attributable: verdict.attributable,
    stole: verdict.stole,
    changedByOthers: verdict.changedByOthers,
    restored: verdict.restored,
    restoredBy: verdict.restoredBy,
    ourPids,
    conclusion,
  }
}

export { AGENT, PLUGIN_ROOT }
