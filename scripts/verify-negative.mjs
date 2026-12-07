/**
 * 反向验证 —— 证明前台自检真在工作，不是永远说「没抢」。
 *
 * 做法：故意用 native agent 的 `restore` 把前台切到一个我们自己起的进程的窗口上，
 * 然后让 judgeForeground 去判。它必须报 stole=true。这是对一个「永远输出 stole=false」
 * 的假检测的最直接反驳。
 *
 * 三步：
 *   1. 起一个带可见窗口的自家进程（记事本），拿到它的 hwnd
 *   2. 读前台（before），用 ForceForeground 把前台切到记事本（模拟「我们自己抢了」）
 *   3. 读前台（after），判 —— 必须 stole=true；然后把前台还原回去并核对
 */

import { execFileSync, spawn } from 'node:child_process'
import { readForeground, judgeForeground, describeNode, ancestorChain } from '../lib/foreground.js'

const AGENT = '<安装目录>\\bin\\silent-capture-agent.exe'
const node = process.execPath

function agent(args) {
  return JSON.parse(execFileSync(AGENT, args, { encoding: 'utf8', windowsHide: true }).trim())
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)) }

const before = readForeground()
console.log(`[1] 抢之前前台: ${describeNode(before)}  chain=${before.chain.join('<')}`)

// 起一个自己的子进程，并让它有窗口。
// 用自带的 window-fixture.exe 而不是记事本：Win11 上记事本是打包应用，
// 起出来的 pid 与真正持有窗口的 pid 不同，父链对不上，会得出「不是我方」的错误结论。
const FIXTURE = '<安装目录>\\bin\\window-fixture.exe'
const child = spawn(FIXTURE, ['silent-capture negative-verify target'], {
  detached: false, stdio: 'ignore', windowsHide: false,
})
console.log(`[2] 起了子进程 window-fixture pid=${child.pid}`)

// 等它出窗口
let win = null
for (let i = 0; i < 60; i++) {
  await sleep(120)
  try {
    const w = agent(['windows', String(child.pid)])
    const pick = (w.windows || []).filter((x) => x.width > 200 && x.height > 150)[0]
    if (pick) { win = pick; break }
  } catch { /* 还没窗口 */ }
}
if (!win) {
  console.log('FAIL: window-fixture 没出窗口，反向验证做不成')
  try { child.kill() } catch {}
  process.exit(1)
}
console.log(`    窗口 hwnd=${win.hwnd} ${win.width}x${win.height} class=${win.class}`)

// 确认这个 hwnd 属于我们的子进程 —— 这是「我方」的判据来源
const ourChain = ancestorChain(child.pid)
console.log(`    子进程父链: ${ourChain.join(' < ')}  (含本进程 ${process.pid}: ${ourChain.includes(process.pid)})`)

// 故意抢前台
console.log('[3] 故意把前台切到自己的窗口（模拟我们抢了用户前台）')
const r = agent(['restore', String(win.hwnd)])
console.log(`    restore ok=${r.ok} nowPid=${r.nowPid} nowName=${r.nowName}`)

await sleep(300)

const after = readForeground()
console.log(`[4] 抢之后前台: ${describeNode(after)}  chain=${after.chain.join('<')}`)

// 判：ourPids 包含 child.pid（因为它是我们自己起的）
const verdict = judgeForeground(before, after, [process.pid, child.pid])
console.log(`[5] 判定: stole=${verdict.stole} attributable=${verdict.attributable} restored=${verdict.restored} restoredBy=${verdict.restoredBy}`)

// 还回去
console.log('[6] 把前台还给用户原来的窗口')
if (before.hwnd) {
  const back = agent(['restore', String(before.hwnd)])
  console.log(`    restore hwnd=${before.hwnd} ok=${back.ok} now=${back.nowName}(${back.nowPid})`)
}
await sleep(200)
const final = readForeground()
console.log(`[7] 最终前台: ${describeNode(final)}`)

try { child.kill() } catch {}

const pass = verdict.stole === true
console.log(`\n反向验证结论: ${pass ? 'PASS —— 自检报出了「我方抢前台」，说明检测真的在工作' : 'FAIL —— 自检没报出来，检测有假阴性'}`)
process.exit(pass ? 0 : 1)
