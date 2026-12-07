// 反向验证（走工具层）：证明 silent_screenshot 的前台自检真会报「我方抢了」。
//
// 光跑 verify-negative.mjs 只证明了 lib/foreground.js 的判定逻辑对；
// 这里要证明的是**工具返回里那一段**也会如实报出来 —— 即对一个永远输出
// stole=false 的假检测而言，这里是硬反驳。
//
// 做法：把 judgeForeground 换成「抓图后立刻抢一次前台」的变体，
// 然后照常调 execute。工具必须
//   1) foreground.stole 报 true
//   2) 抛出「抢了没还原」的错误，而不是返回 ok:true

import { pathToFileURL } from 'node:url'
import path from 'node:path'
import { startFixture } from '../scripts/fixture-server.mjs'
import { execFileSync, spawn } from 'node:child_process'

const AGENT = path.resolve(import.meta.dirname, '..', 'bin', 'silent-capture-agent.exe')
const FIXTURE = path.resolve(import.meta.dirname, '..', 'bin', 'window-fixture.exe')

const pluginRoot = path.resolve(import.meta.dirname, '..')
const mod = await import(pathToFileURL(path.join(pluginRoot, 'index.js')).href)

const tools = new Map()
const ctx = {
  systemPrompt: { section() {}, getSectionOrder: () => 100 },
  tools: { register(t) { tools.set(t.name, t); return t } },
}
mod.apply(ctx, {})

function agent(args) {
  return JSON.parse(execFileSync(AGENT, args, { encoding: 'utf8', windowsHide: true }).trim())
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// 1) 先起一个属于我方的可见窗口，作为「被抢」的目标
const victim = spawn(FIXTURE, ['reverse-verify victim'], { stdio: 'ignore', windowsHide: false })
let win = null
for (let i = 0; i < 60; i++) {
  await sleep(120)
  try {
    const w = agent(['windows', String(victim.pid)])
    const pick = (w.windows || []).find((x) => x.width > 200 && x.height > 150)
    if (pick) { win = pick; break }
  } catch { /* 还没出窗 */ }
}
if (!win) { console.log('FAIL: victim window never appeared'); victim.kill(); process.exit(1) }
console.log(`victim: pid=${victim.pid} hwnd=${win.hwnd} ${win.width}x${win.height}`)

// 2) 记录原始前台，好在最后还回去
const original = agent(['fg'])
console.log(`原始前台: ${original.name}(${original.pid})`)

// 3) 起 web 测试页
const fixture = await startFixture(0)

// 4) 关键一步：跑工具体之前，先把前台抢到我方 victim 窗口上。
//    这样 execute 内部的 before 读到的是 victim、after 也是 victim……
//    不行 —— 那样 before==after，判不出「变了」。
//    正确做法：让 before 读到用户窗口，after 读到我方窗口。
//    即在 execute 运行期间抢一次。这里用一个短延时任务在抓图中途抢。
const stealTimer = setTimeout(() => {
  const r = agent(['restore', String(win.hwnd)])
  console.log(`[中途抢前台] ok=${r.ok} now=${r.nowName}(${r.nowPid})`)
}, 600)

// 5) 调工具。expected: stole=true 且因为没还原而抛错（工具会尝试还原到 before 的窗口，
//    但 before 与 victim 不同进程 —— 还原到原窗口会成功，于是 stole=true restored=true，
//    工具返回 ok:true 但如实写明「擦边」）。
const shot = tools.get('silent_screenshot')
console.log('\n=== 调用 silent_screenshot（中途被抢前台） ===')
let value = null
let threw = null
try {
  value = await shot.execute(
    { route: 'web', url: fixture.url, width: 1200, height: 800, waitMs: 1500 },
    {},
  )
} catch (e) {
  threw = e
}
clearTimeout(stealTimer)

if (value) console.log(shot.output.render({}, value)[0].text)
if (threw) {
  console.log(`THREW: ${threw.message}`)
  if (threw.value) console.log(shot.output.render({}, threw.value)[0].text)
}

const fg = value?.foreground ?? threw?.value?.foreground
console.log(`\nforeground.stole = ${fg?.stole}`)
console.log(`foreground.before = ${fg?.before}`)
console.log(`foreground.after  = ${fg?.after}`)
console.log(`foreground.chain  = ${fg?.chain}`)

// 6) 还原用户前台 + 收尾
if (original.hwnd) {
  const back = agent(['restore', String(original.hwnd)])
  console.log(`还原前台: ok=${back.ok} now=${back.nowName}(${back.nowPid})`)
}
victim.kill()
await fixture.close()

// 判定：必须报出 stole=true，否则就是假阴性
const pass = fg?.stole === true
console.log(`\n反向验证（工具层）: ${pass ? 'PASS —— 工具如实报出了「我方抢前台」' : 'FAIL —— 工具没报出来'}`)
process.exit(pass ? 0 : 1)
