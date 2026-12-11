// 工具层测试 —— 真的走 index.js。
//
// 这一条是补大肥鱼指出的漏洞：原来的 launch.test.mjs 直接 import lib/launch.js，
// 绕过工具层，所以根本没验证过 index.js L1438 那条归一化
//    keepAlive: args.keepAlive === undefined ? true : Boolean(args.keepAlive)
// 他在旧宿主上看到的「到点即杀」正是因为那层归一化没生效。
//
// 做法：造一个假 ctx 捕获 ctx.tools.register 收到的工具定义，直接调它的 execute。
// 这样跑的是 index.js 里的真实代码路径，包括 already-running 守卫与归一化。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { apply } from '../index.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const AGENT = path.join(ROOT, 'bin', 'silent-capture-agent.exe')
const FIXTURE = path.join(ROOT, 'bin', 'window-fixture.exe')
const sleep = (ms) => new Promise((s) => setTimeout(s, ms))

// 每次用例用一份唯一镜像名的夹具副本。
//
// 为什么不能直接共用 bin/window-fixture.exe：silent_launch 有 already-running
// 守卫，按镜像名比对。只要机器上残留一个同名的 window-fixture.exe（上一次 kill
// 漏了子进程、或别的套件跑过、或人工起过一个），这条测试就会在守卫处抛错，
// 跟被测代码无关。共用名字等于让测试「看机器心情绿」。
//
// 复制成唯一名字后，守卫比的是这个唯一名，残留的旧进程不会命中。
// 收尾时删掉副本，不留垃圾。
function uniqueFixture(label) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), `sc-${label}-`))
  const exe = path.join(dir, `fixture-${label}-${process.pid}-${Date.now()}.exe`)
  fs.copyFileSync(FIXTURE, exe)
  return {
    exe,
    clean: () => {
      try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
    },
  }
}

// 收集 apply() 注册的工具，不依赖宿主。
function collectTools() {
  const tools = new Map()
  const ctx = {
    tools: { register: (def) => tools.set(def.name, def) },
    systemPrompt: { add: () => {}, section: () => {} },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  }
  apply(ctx, {})
  return tools
}

function isAlive(pid) {
  try {
    const out = execFileSync('tasklist', ['/FI', 'PID eq ' + pid, '/FO', 'CSV', '/NH'],
      { encoding: 'utf8', windowsHide: true, timeout: 8000 })
    return out.includes('"' + pid + '"')
  } catch { return false }
}

function killTree(pid) {
  try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 8000 }) } catch {}
}

// 在指定桌面上数标题含 tag 的窗口。私密桌面上的窗口在用户桌面查不到，
// 所以必须用它自己那张桌面去数。
function windowsOn(desktop, tag) {
  try {
    const out = execFileSync(AGENT, ['desktop', desktop, '--json'],
      { encoding: 'utf8', windowsHide: true, timeout: 15000 })
    const j = JSON.parse(out)
    if (!j.ok) return -1
    return (j.windows || []).filter((w) => String(w.title || '').includes(tag)).length
  } catch { return -1 }
}

test('工具层：silent_launch 不传 keepAlive 时默认留住进程', async () => {
  const tools = collectTools()
  const launch = tools.get('silent_launch')
  assert.ok(launch, 'silent_launch 必须注册')
  assert.equal(typeof launch.execute, 'function', 'silent_launch 必须有 execute')

  // schema 里也要能看明白默认值，否则调用方无从判断
  const desc = String(launch.parameters?.properties?.keepAlive?.description || '')
  assert.match(desc, /[Dd]efault\s+true/,
    'keepAlive 的参数描述必须写明 Default true，实际是：' + desc)

  const tag = 'toolkeepalive' + Date.now()
  const fx = uniqueFixture('keep')
  let res
  try {
    // 故意不传 keepAlive
    res = await launch.execute({ executablePath: fx.exe, args: [tag], waitMs: 800 })
    assert.equal(res.keepAlive, true,
      '不传 keepAlive 时工具层必须归一化成 true，实际返回 ' + res.keepAlive)
    assert.equal(res.stillRunning, true, '工具层必须报告 stillRunning=true')

    await sleep(2500)
    assert.equal(isAlive(res.pid), true, '返回后进程必须仍然存在，pid ' + res.pid)
    assert.ok(windowsOn(res.desktop, tag) > 0,
      '返回后它的窗口必须还在私密桌面 ' + res.desktop + ' 上')
  } finally {
    if (res?.pid) killTree(res.pid)
    fx.clean()
  }
})

test('工具层：silent_launch 显式 keepAlive:false 时到点收工', async () => {
  const tools = collectTools()
  const launch = tools.get('silent_launch')
  const tag = 'tooloff' + Date.now()
  const fx = uniqueFixture('off')
  let res
  try {
    res = await launch.execute({
      executablePath: fx.exe, args: [tag], waitMs: 1000, keepAlive: false,
    })
    assert.equal(res.keepAlive, false, '显式 false 必须原样保留')
    const pid = res.pid
    await sleep(2500)
    assert.equal(isAlive(pid), false,
      '显式 false 时返回后进程必须已经退出，pid ' + pid)
  } finally {
    if (res?.pid) killTree(res.pid)
    fx.clean()
  }
})
