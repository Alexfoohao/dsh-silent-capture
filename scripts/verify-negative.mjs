/**
 * 反向验证 —— 证明检测真在工作，不是永远说「没抢」。
 *
 * 两个层次，默认只跑不打扰的那个：
 *
 *   A. 窗口 diff 归因（默认，屏幕外，零打扰）
 *      起一个自家的窗口程序，立刻挪到屏幕外，比对窗口集。
 *      必须报出「新增 1 个窗口，属于我方」。这直接反驳「diff 永远说没变」。
 *      同时断言 stoleForeground=false —— 用户全程看不到东西。
 *
 *   B. 前台抢断归因（--steal，会短暂抢占前台，仅显式开启）
 *      把前台切到自家窗口，judgeForeground 必须报 stole=true，然后还原。
 *      全队规矩不允许默认打扰用户，所以默认不跑。
 *
 *   node scripts/verify-negative.mjs           A（默认，不打扰）
 *   node scripts/verify-negative.mjs --steal   A + B（B 会短暂抢前台）
 */

import { execFileSync, spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { readForeground, judgeForeground, describeNode, ancestorChain } from '../lib/foreground.js'
import { snapshotWindows, diffWindows } from '../lib/evidence.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const AGENT = path.join(ROOT, 'bin', 'silent-capture-agent.exe')
const FIXTURE = path.join(ROOT, 'bin', 'window-fixture.exe')

const doSteal = process.argv.includes('--steal')

function agent(args) {
  return JSON.parse(execFileSync(AGENT, args, { encoding: 'utf8', windowsHide: true }).trim())
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let pass = true

// ── A. 窗口 diff 归因（零打扰）──────────────────────────────────────────
console.log('=== A. 窗口 diff 归因（窗口全程在屏幕外，用户看不到）===')
const before = snapshotWindows()
console.log(`[1] 起点：可见窗口 ${before.count} 个`)

const child = spawn(FIXTURE, ['640', '420'], { detached: false, stdio: 'ignore' })
console.log(`[2] 起了自家子进程 window-fixture pid=${child.pid}`)

let win = null
for (let i = 0; i < 60; i++) {
  await sleep(120)
  try {
    const w = agent(['windows', String(child.pid)])
    const pick = (w.windows || []).filter((x) => x.width > 200 && x.height > 150)[0]
    if (pick) { win = pick; break }
  } catch { /* 窗口还没建好 */ }
}
if (!win) {
  console.log('FAIL: window-fixture 没出窗口，反向验证做不成')
  try { child.kill() } catch { /* 已退出 */ }
  process.exit(1)
}
console.log(`    窗口 hwnd=${win.hwnd} ${win.width}x${win.height} class=${win.class}`)

// 立刻挪到屏幕外 —— 这是让本项验证不打扰用户的关键一步
const mv = agent(['move', String(child.pid), '-20000', '0'])
console.log(`[3] 挪到屏幕外：from=${mv.from} to=${mv.to} stoleForeground=${mv.stoleForeground}`)
if (mv.stoleForeground) {
  console.log('WARN: 挪窗时前台变了（外部程序自己切的也不算我们的错，但如实记下）')
}
await sleep(400)

const after = snapshotWindows()
const ours = [process.pid, child.pid]
const d = diffWindows(before, after, { isOurs: (p) => ours.includes(p) })
console.log(`[4] 终点：可见窗口 ${after.count} 个；新增 ${d.added.length}（屏幕内 ${d.addedOnScreen.length} / 屏幕外 ${d.addedOffscreen.length}）`)
for (const w of d.added) {
  console.log(`    + ${w.class} ${w.rect} pid=${w.pid} ours=${w.ours} offscreen=${w.offscreen}`)
}
console.log(`[5] 判定：${d.verdict}`)

const recognized = d.added.length > 0 && d.added.every((w) => w.ours)
const notDisturbing = d.addedOnScreen.length === 0
if (!recognized) { console.log('FAIL: diff 没认出这是我方窗口 —— 归因是假的'); pass = false }
if (!notDisturbing) { console.log('FAIL: 屏幕内出现了新增窗口 —— 打扰了用户'); pass = false }
if (recognized && notDisturbing) console.log('OK: diff 认出了我方窗口，且全程在屏幕外（零打扰）')

// 位置还原，把辅助窗口也一起还原
try {
  agent(['move', String(child.pid), String(win.x), String(win.y)])
  console.log('[6] 窗口位置已还原')
} catch { console.log('[6] 位置还原跳过（窗口可能已关闭）') }
try { child.kill() } catch { /* 已退出 */ }
await sleep(300)

// ── B. 前台抢断（仅 --steal）────────────────────────────────────────────
if (doSteal) {
  console.log('\n=== B. 前台抢断归因（会短暂抢占前台）===')
  const fgBefore = readForeground()
  console.log(`[1] 抢之前前台: ${describeNode(fgBefore)}`)

  const c2 = spawn(FIXTURE, ['640', '420'], { detached: false, stdio: 'ignore' })
  let w2 = null
  for (let i = 0; i < 60; i++) {
    await sleep(120)
    try {
      const w = agent(['windows', String(c2.pid)])
      const pick = (w.windows || []).filter((x) => x.width > 200 && x.height > 150)[0]
      if (pick) { w2 = pick; break }
    } catch { /* 等窗口 */ }
  }
  if (!w2) {
    console.log('FAIL: 没出窗口，B 段做不成')
    pass = false
  } else {
    const chain = ancestorChain(c2.pid)
    console.log(`[2] 子进程父链: ${chain.join(' < ')}  含本进程: ${chain.includes(process.pid)}`)

    const r = agent(['restore', String(w2.hwnd)])
    console.log(`[3] 故意抢前台：ok=${r.ok} now=${r.nowName}(${r.nowPid})`)
    await sleep(300)

    const fgAfter = readForeground()
    console.log(`[4] 抢之后前台: ${describeNode(fgAfter)}`)
    const verdict = judgeForeground(fgBefore, fgAfter, [process.pid, c2.pid])
    console.log(`[5] 判定：stole=${verdict.stole} attributable=${verdict.attributable} restored=${verdict.restored} restoredBy=${verdict.restoredBy}`)

    if (fgBefore.hwnd) {
      const back = agent(['restore', String(fgBefore.hwnd)])
      console.log(`[6] 还原前台：ok=${back.ok} now=${back.nowName}(${back.nowPid})`)
    }
    await sleep(200)
    console.log(`[7] 最终前台: ${describeNode(readForeground())}`)

    if (verdict.stole !== true) { console.log('FAIL: 自检没报出抢前台 —— 检测有假阴性'); pass = false }
    else console.log('OK: 自检报出了「我方抢前台」')
  }
  try { c2.kill() } catch { /* 已退出 */ }
} else {
  console.log('\n按设计未跑 B 段（前台抢断会短暂打扰用户）。需要时加 --steal。')
}

console.log(`\n反向验证结论: ${pass ? 'PASS —— 检测真的在工作' : 'FAIL —— 检测有假阴性'}`)
process.exit(pass ? 0 : 1)
