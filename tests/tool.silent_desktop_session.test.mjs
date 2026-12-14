// 工具层测试：一个活过多轮调用的私密桌面。
//
// 走真实 index.js 的 apply()，不是直接 import lib/desktop.js。这个区别是这一轮
// 的教训：lib 层绿了不代表工具层能用 —— keepAlive 那次就是 lib 全绿、工具层
// 默认值完全不同，而宿主加载的是 index.js。
//
// 断言的是「收干净」而不是「调用成功」：start / run 都能返回 ok:true，而桌面
// 和进程其实已经漏在系统里。判据只看两件可数的事实 ——
//   ① stop 之后 desktopGone=true 且 jobProcesses 归零
//   ② %TEMP%\sc-desktops 下没有残留状态文件

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { apply } from '../index.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..')
const FIXTURE = path.join(ROOT, 'bin', 'window-fixture.exe')
const STATE_ROOT = path.join(os.tmpdir(), 'sc-desktops')

/** 抓住 index.js 注册出来的工具，不依赖宿主。 */
function loadTools() {
  const tools = new Map()
  const ctx = {
    tools: { register: (def) => tools.set(def.name, def) },
    systemPrompt: { add: () => {}, section: () => {} },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  }
  apply(ctx, {})
  return tools
}

/** 当前状态目录里的会话文件数 —— 残留判据。 */
function stateFiles() {
  try {
    return fs.readdirSync(STATE_ROOT).filter((f) => f.endsWith('.json')).length
  } catch {
    return 0
  }
}

/** 一个 pid 还活着吗。 */
function pidAlive(pid) {
  if (!pid) return false
  try { process.kill(pid, 0); return true } catch { return false }
}

test('工具层：start → run → list → stop 全链收干净', async (t) => {
  const tools = loadTools()
  assert.ok(tools.has('silent_desktop_start'), 'silent_desktop_start must be registered')
  assert.ok(tools.has('silent_desktop_run'), 'silent_desktop_run must be registered')
  assert.ok(tools.has('silent_desktop_stop'), 'silent_desktop_stop must be registered')
  assert.ok(tools.has('silent_desktop_list'), 'silent_desktop_list must be registered')

  const start = tools.get('silent_desktop_start')
  const run = tools.get('silent_desktop_run')
  const list = tools.get('silent_desktop_list')
  const stop = tools.get('silent_desktop_stop')

  const before = stateFiles()
  let desktop = ''
  let pid = 0
  let holderPid = 0

  try {
    // ① start
    const s = await start.execute({ label: 'tool-test' })
    desktop = s.desktop
    holderPid = s.holderPid

    assert.match(desktop, /^SCDesk_/, 'desktop must carry the SCDesk_ prefix')
    assert.equal(s.desktopReady, true, 'holder must have taken over the desktop handle')
    assert.ok(holderPid > 0, 'a holder process must be reported')
    assert.ok(
      s.desktopsAfter > s.desktopsBefore,
      `a desktop must actually appear (before ${s.desktopsBefore}, after ${s.desktopsAfter})`,
    )

    // 自检是硬指标，不是装饰：一个窗口都不许落到用户屏幕上。
    assert.equal(s.selfCheck.addedOnScreen, 0, 'start must not add a window to the user screen')
    assert.equal(s.selfCheck.stoleForeground, false, 'start must not take the foreground')

    // ② run —— 用会建真窗口的夹具，这样 look 才有东西可抓。
    const r = await run.execute({ desktop, exe: FIXTURE })
    pid = r.pid
    assert.ok(pid > 0, 'run must report the target pid')

    // 这一条是这一轮真正修好的东西：调用返回后目标必须还在跑。
    // 修之前这里恒为 false —— 作业句柄在 run 自己手里关掉，kill-on-close 立刻收尸。
    assert.equal(r.stillRunning, true, 'the target must still be running when run returns')
    assert.equal(r.jobWarning, '', 'the target must be inside the job, not merely by its window')
    assert.equal(r.selfCheck.addedOnScreen, 0, 'run must not add a window to the user screen')
    assert.equal(r.selfCheck.stoleForeground, false, 'run must not take the foreground')

    // 等一拍再查，排除「刚好还没死」这种巧合。
    await new Promise((res) => setTimeout(res, 1200))
    assert.equal(pidAlive(pid), true, `target ${pid} must still be alive a moment later`)

    // ③ list —— 作业里应当真有这个进程，且不是 -1（-1 表示作业对象本身没了）。
    const l1 = await list.execute({})
    const mine = (l1.desktops || []).find((d) => d.desktop === desktop)
    assert.ok(mine, 'the session must appear in list')
    assert.equal(mine.holderAlive, true, 'the holder must be alive')
    assert.equal(mine.desktopExists, true, 'the desktop must exist')
    assert.ok(mine.jobProcesses >= 1, `the job must hold the target (got ${mine.jobProcesses})`)

    // ④ stop —— 真正的判据在这里，不在前面几步。
    const p = await stop.execute({ desktop })
    assert.equal(p.jobTerminated, true, 'the job must be terminated')
    assert.ok(p.jobProcessesKilled >= 1, 'at least the target must be killed')
    assert.equal(p.desktopGone, true, 'the desktop must be gone, re-enumerated not assumed')

    desktop = ''

    // ⑤ 收干净要看系统，不看返回体。
    assert.equal(pidAlive(pid), false, `target ${pid} must be gone after stop`)
    await new Promise((res) => setTimeout(res, 600))
    assert.equal(stateFiles(), before, 'no session state file may be left behind')

    const l2 = await list.execute({})
    assert.equal(
      (l2.desktops || []).filter((d) => d.desktop === desktop).length,
      0,
      'the session must be gone from list',
    )
  } finally {
    if (desktop) { try { await stop.execute({ desktop }) } catch {} }
    if (pid) { try { process.kill(pid, 'SIGKILL') } catch {} }
    if (holderPid) { try { process.kill(holderPid, 'SIGKILL') } catch {} }
  }
})

test('工具层：run 的 stillRunning 必须跟着真实存活走（反向验证）', async (t) => {
  const tools = loadTools()
  const start = tools.get('silent_desktop_start')
  const run = tools.get('silent_desktop_run')
  const stop = tools.get('silent_desktop_stop')

  // 一个立刻退出的程序：stillRunning 必须是 false。
  // 若这里也为 true，说明这个字段是写死的，上面那条断言就没有意义。
  const ECHO = process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe'
  let desktop = ''
  try {
    const s = await start.execute({ label: 'tool-test-exit' })
    desktop = s.desktop

    const r = await run.execute({ desktop, exe: ECHO, args: ['/c', 'exit 0'] })
    assert.equal(r.stillRunning, false, 'a program that exits at once must report stillRunning=false')
  } finally {
    if (desktop) { try { await stop.execute({ desktop }) } catch {} }
  }
})

test('工具层：stop 对已经不存在的桌面不报错', async () => {
  const tools = loadTools()
  const stop = tools.get('silent_desktop_stop')
  const res = await stop.execute({ desktop: 'SCDesk_0_0' })
  assert.equal(res.desktopGone, true, 'stopping a missing desktop must still report it gone')
})
