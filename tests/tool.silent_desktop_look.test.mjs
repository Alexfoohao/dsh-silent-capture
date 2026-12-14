// 工具层测试：silent_desktop_look 必须真的抓到私密桌面上的画面。
//
// 这条测试走 index.js 的 apply()，不直接碰 lib/ —— 因为「归一化在哪一层」踩过坑：
// 旧 launch.test.mjs 一直 import lib/launch.js，绕过了工具层的默认值，所以 keepAlive
// 那层在工具层失效时测试照样全绿。
//
// 判据不是「返回 ok:true」，而是：
//   1. 有一个 PNG 真落在盘上，且不是空图
//   2. 画布尺寸是正的逻辑像素，与窗口矩形同比例（换算写错时这个比例会崩）
//   3. sha256 是 16 位十六进制
//   4. printFlag == 2（PW_RENDERFULLCONTENT），否则拿到的是没有合成内容的空壳
// 加一条反向用例：对死进程必须明确报错，不许假装成功。

import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { apply } from '../index.js'
import { samplePng, judgeCanvasFill } from '../lib/png-sample.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const FIXTURE = path.join(ROOT, 'bin', 'window-fixture.exe')
const sleep = (ms) => new Promise((s) => setTimeout(s, ms))

const CREATED = []

// 每次用例用一份唯一镜像名的夹具副本。
//
// silent_launch 有 already-running 守卫，按镜像名比对。机器上残留一个同名的
// window-fixture.exe（上一次 kill 漏了子进程、别的套件跑过、人工起过一个）就会
// 在守卫处抛错，跟被测代码无关。共用名字等于让测试「看机器心情绿」。
function uniqueFixture(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `sc-look-${label}-`))
  const exe = path.join(dir, `lookfixture-${label}-${process.pid}-${Date.now()}.exe`)
  fs.copyFileSync(FIXTURE, exe)
  CREATED.push(dir)
  return { exe, dir }
}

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

function killTree(pid) {
  try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 8000 }) } catch {}
}

function isAlive(pid) {
  try {
    const out = execFileSync('tasklist', ['/FI', 'PID eq ' + pid, '/FO', 'CSV', '/NH'],
      { encoding: 'utf8', windowsHide: true, timeout: 8000 })
    return out.includes('"' + pid + '"')
  } catch { return false }
}

async function waitGone(pid, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true
    await sleep(120)
  }
  return false
}

// 收尾：先等进程真退出再删目录，且带退避重试。
// 同一帧 rmSync 会因 exe 句柄未释放而 EBUSY；吞掉失败就等于「测试绿、垃圾留着」。
async function rmDirWithRetry(dir, tries = 10, delayMs = 250) {
  for (let i = 0; i < tries; i++) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
    if (!fs.existsSync(dir)) return true
    if (i < tries - 1) await sleep(delayMs)
  }
  return false
}

after(async () => {
  // 兜底：任何用例漏掉的临时目录都清掉。清不掉不算通过。
  for (const dir of CREATED) await rmDirWithRetry(dir)
})

test('工具层：silent_desktop_look 抓到私密桌面上的真实画面', async () => {
  const fx = uniqueFixture('shot')
  const tools = collectTools()
  const launch = await tools.get('silent_launch').execute({
    executablePath: fx.exe,
    cwd: fx.dir,
    waitMs: 1200,
    keepAlive: true,
  })

  const pid = launch.pid
  assert.ok(pid > 0, 'launch 必须给出 pid')
  assert.equal(launch.privateDesktop, true, '目标必须在私密桌面上')
  assert.equal(launch.addedOnScreen, 0, '启动过程不许在用户桌面留窗口')

  try {
    // fixture 立刻建窗，但首次绘制完成前 PrintWindow 可能给全黑。
    await sleep(800)

    const outDir = path.join(fx.dir, 'shots')
    const v = await tools.get('silent_desktop_look').execute({ pid, outDir })

    assert.equal(v.ok, true)
    assert.equal(v.pid, pid)
    assert.equal(v.desktop, launch.desktop, 'look 必须找到 launch 用的那张桌面')
    assert.equal(v.inputDesktop, 'Default', '用户桌面是 Default，目标不在那里')
    assert.ok(v.captured >= 1, '必须至少抓到一张')

    const im = v.images[0]
    assert.ok(im.width > 0 && im.height > 0, `画布尺寸必须为正，实际 ${im.width}x${im.height}`)
    assert.ok(im.rectWidth > 0 && im.rectHeight > 0, '窗口矩形必须报出来，供核对口径')
    assert.ok(im.width <= im.rectWidth, '画布不许大于窗口矩形')
    // 关键断言：画布与矩形的缩放比必须两个方向一致。
    // 写错成「直接用物理矩形」时宽度比=1、高度比=1 也算一致，所以再加一条
    // ——这里真正要抓的是「只换了一个方向」这类错误。
    const rx = im.width / im.rectWidth
    const ry = im.height / im.rectHeight
    assert.ok(Math.abs(rx - ry) < 0.02, `宽高缩放比必须一致，实际 ${rx.toFixed(4)} vs ${ry.toFixed(4)}`)

    assert.ok(fs.existsSync(im.file), 'PNG 必须真的在盘上: ' + im.file)
    assert.match(im.sha256, /^[0-9a-f]{16}$/, `sha256 必须是 16 位十六进制，实际 ${im.sha256}`)
    assert.ok(im.bytes > 2000, `PNG 不许是空图，实际 ${im.bytes} B`)
    assert.equal(im.printFlag, 2, 'PW_RENDERFULLCONTENT 才能拿到合成内容')

    // 这条才是真正抓「画布口径写错」的断言。
    //
    // 前面对尺寸的断言只在「宽高不过矩形」层面把关，而错法是拿物理矩形当画布
    // （960x630 配 640x420 内容）时，宽高比仍然一致、也仍然小于矩形，全都过得去。
    // 唯一能分辨的是画面有没有铺满：窗口右下角一定落在边框上，那里必然有墨。
    // 变异验证过：去掉 DPI 切换后这条立刻红（右下角 0.0% 墨）。
    const stats = samplePng(fs.readFileSync(im.file))
    assert.equal(stats.ok, true, 'PNG 必须能解码采样: ' + (stats.error || ''))
    const fill = judgeCanvasFill(stats)
    assert.equal(fill.mismatch, false,
      `画面必须铺满画布，否则是画布口径错了：${fill.reasons.join('; ')} `
      + `(四角墨量 ${JSON.stringify(stats.corners)})`)
  } finally {
    killTree(pid)
    await waitGone(pid)
  }
})

test('工具层：silent_desktop_look 对不存在的 pid 明确报错，不假装成功', async () => {
  const tools = collectTools()
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-look-dead-'))
  CREATED.push(outDir)
  let threw = null
  try {
    await tools.get('silent_desktop_look').execute({ pid: 999999, outDir })
  } catch (e) {
    threw = e
  }
  assert.ok(threw, '对死进程必须抛错')
  assert.match(String(threw.message), /not running/, `错误要说明原因，实际: ${threw && threw.message}`)
})
