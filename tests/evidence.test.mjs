// 证据层测试：窗口 diff、时间线、归因、sidecar。
//
// 这几条是「不打扰」的物证基础，必须能独立验证 —— 不依赖抓图，也不依赖宿主。
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'

import {
  snapshotWindows, diffWindows, startWatcher, judgeTimeline, writeSidecar, evidenceReady,
  redactForegroundSample, machineTag, redactPath,
} from '../lib/evidence.js'

test('证据层在 Windows 上可用', () => {
  assert.equal(evidenceReady(), true, 'native helper must be present next to the plugin')
})

test('快照返回真实窗口列表', () => {
  const s = snapshotWindows()
  assert.equal(s.available, true)
  assert.ok(s.count > 0, `expected at least one visible window, got ${s.count}`)
  assert.equal(s.windows.length, s.count, 'count must match the window array')
  const w = s.windows[0]
  assert.equal(typeof w.hwnd, 'number')
  assert.equal(typeof w.class, 'string')
  assert.ok(Number(w.hwnd) > 0)
})

test('同一时刻两次快照之间零新增', () => {
  const a = snapshotWindows()
  const b = snapshotWindows()
  const d = diffWindows(a, b, { isOurs: () => false })
  assert.equal(d.comparable, true)
  assert.equal(d.addedOnScreen.length, 0, 'nothing visible should appear between two idle snapshots')
})

test('diff 能按 hwnd 找出新增窗口（注入式验证，不真开窗）', () => {
  const base = {
    available: true, count: 2, fgHwnd: 1, fgPid: 10, fgName: 'x',
    windows: [
      { hwnd: 1, pid: 10, class: 'A', title: '', x: 0, y: 0, width: 100, height: 100 },
      { hwnd: 2, pid: 10, class: 'B', title: '', x: 0, y: 0, width: 100, height: 100 },
    ],
  }
  // 屏幕内新增，属于我方
  const afterOurs = {
    ...base,
    count: 3,
    windows: [...base.windows, { hwnd: 3, pid: 999, class: 'Popup', title: '', x: 50, y: 50, width: 200, height: 100 }],
  }
  const d1 = diffWindows(base, afterOurs, { isOurs: (p) => p === 999 })
  assert.equal(d1.addedOnScreen.length, 1)
  assert.equal(d1.addedOnScreen[0].ours, true)
  assert.match(d1.verdict, /我方在屏幕内新增/)

  // 屏幕外新增，属于我方 —— 这正是 Qt 挪窗的已知代价，不应算成打扰
  const afterOff = {
    ...base,
    count: 3,
    windows: [...base.windows, { hwnd: 4, pid: 999, class: 'QtWin', title: '', x: -20000, y: 0, width: 900, height: 700 }],
  }
  const d2 = diffWindows(base, afterOff, { isOurs: (p) => p === 999 })
  assert.equal(d2.addedOnScreen.length, 0)
  assert.equal(d2.addedOffscreen.length, 1)
  assert.match(d2.verdict, /屏幕外/)

  // 屏幕内新增但不属于我方 —— 别的程序自己弹的
  const d3 = diffWindows(base, afterOurs, { isOurs: () => false })
  assert.equal(d3.addedOnScreen.length, 1)
  assert.match(d3.verdict, /不属于我方/)

  // 零新增
  const d4 = diffWindows(base, base, { isOurs: () => false })
  assert.equal(d4.added.length, 0)
  assert.match(d4.verdict, /零新增/)
})

test('两次快照都不可用时 diff 如实报无法比对', () => {
  const bad = { available: false, count: 0, windows: [], error: 'no helper' }
  const d = diffWindows(bad, bad, {})
  assert.equal(d.comparable, false)
  assert.match(d.verdict, /无法比对/)
})

test('时间线能持续采样并在 stop 后收尾', async () => {
  const w = startWatcher({ intervalMs: 150, maxMs: 5000 })
  await new Promise((r) => setTimeout(r, 900))
  const samples = w.stop()
  assert.ok(samples.length >= 3, `expected >=3 samples in 900ms at 150ms interval, got ${samples.length}`)
  for (const s of samples) {
    assert.equal(typeof s.t, 'number')
    assert.equal(typeof s.fgPid, 'number')
    assert.equal(typeof s.count, 'number')
  }
  // t 必须单调递增
  for (let i = 1; i < samples.length; i++) {
    assert.ok(samples[i].t >= samples[i - 1].t, 'timeline timestamps must not go backwards')
  }
})

test('judgeTimeline：我方没出现就说没出现', () => {
  const samples = [
    { t: 0, fgPid: 111, fgName: 'other', fgTitle: '', count: 5, fgHwnd: 1 },
    { t: 200, fgPid: 111, fgName: 'other', fgTitle: '', count: 5, fgHwnd: 1 },
    { t: 400, fgPid: 111, fgName: 'other', fgTitle: '', count: 5, fgHwnd: 1 },
  ]
  const r = judgeTimeline(samples, [999])
  assert.equal(r.oursSeen.length, 0)
  assert.equal(r.oursMs, 0)
  assert.match(r.verdict, /从未占据前台/)
})

test('judgeTimeline：我方中途抢过就能抓到（这是点采样抓不到的场景）', () => {
  const samples = [
    { t: 0, fgPid: 111, fgName: 'other', fgTitle: '', count: 5, fgHwnd: 1 },
    { t: 200, fgPid: 999, fgName: 'ours', fgTitle: '', count: 6, fgHwnd: 2 },
    { t: 400, fgPid: 111, fgName: 'other', fgTitle: '', count: 5, fgHwnd: 1 },
  ]
  const r = judgeTimeline(samples, [999])
  assert.equal(r.oursSeen.length, 1)
  assert.equal(r.oursSeen[0].pid, 999)
  assert.ok(r.oursMs > 0, 'time held must be reported')
  assert.match(r.verdict, /曾占据前台/)
})

test('judgeTimeline：空采样不假装干净', () => {
  const r = judgeTimeline([], [1])
  assert.equal(r.samples, 0)
  assert.match(r.verdict, /没有时间线采样/)
})

test('sidecar 落盘内容可读回', () => {
  const dir = path.resolve(import.meta.dirname, '..', '.runs')
  const png = path.join(dir, 'sidecar-test.png')
  const p = writeSidecar(png, { route: 'web', disturbed: false, n: 7 })
  try {
    assert.ok(p.endsWith('.evidence.json'))
    const doc = JSON.parse(readFileSync(p, 'utf8'))
    assert.equal(doc.tool, 'silent_screenshot')
    assert.equal(doc.n, 7)
    assert.ok(doc.generatedAt, 'sidecar must timestamp itself')
  } finally {
    if (existsSync(p)) rmSync(p, { force: true })
  }
})

// sidecar 会被整份贴进聊天。机器名不是判定要用的东西，落盘就等于连带外泄。
// 只留一个稳定短哈希：还能区分「是不是同一台机器」，但读不出原名。
test('sidecar 不落机器名，只留稳定短哈希', () => {
  const dir = path.resolve(import.meta.dirname, '..', '.runs')
  const png = path.join(dir, 'machine-test.png')
  const raw = process.env.COMPUTERNAME || process.env.HOSTNAME || ''
  const p = writeSidecar(png, { route: 'web' })
  try {
    const text = readFileSync(p, 'utf8')
    const doc = JSON.parse(text)
    if (raw) {
      assert.ok(!text.includes(raw), '机器名不许出现在 sidecar 里')
    }
    assert.ok(!('host' in doc), 'sidecar 不再写 host 字段')
    assert.match(doc.machine, /^[0-9a-f]{12}$/, 'machine 应是 12 位小写十六进制')
    // 同一台机器两次必须一致，否则「能不能区分机器」这个用途就没了
    assert.equal(doc.machine, machineTag())
  } finally {
    if (existsSync(p)) rmSync(p, { force: true })
  }
})

// 同一类残留：sidecar 里的 png.file 原本是完整绝对路径，其中必含用户名。
// 收窄成文件名就够复核用了（sidecar 与 PNG 同目录同名）。
test('sidecar 里的 png.file 只留文件名，不带目录', () => {
  const dir = path.resolve(import.meta.dirname, '..', '.runs')
  const png = path.join(dir, 'path-test.png')
  const p = writeSidecar(png, {
    route: 'web',
    png: { file: path.join(dir, 'path-test.png'), width: 10, height: 10, bytes: 1, sha256_16: 'ab' },
  })
  try {
    const text = readFileSync(p, 'utf8')
    const doc = JSON.parse(text)
    assert.equal(doc.png.file, 'path-test.png', 'png.file 只留文件名')
    assert.equal(doc.png.width, 10, '其余字段要原样保留')
    assert.ok(!text.includes(dir), 'sidecar 不许出现落盘目录的绝对路径')
  } finally {
    if (existsSync(p)) rmSync(p, { force: true })
  }
})

// sidecar 落在 PNG 旁边，会被别人翻到。窗口标题里常是用户的文件名、文档名、
// 私信内容 —— 判定只用 hwnd / pid / 几何 / 是否我方，一个都用不到标题。
// 所以标题不许落地，只留长度。
test('sidecar 不落窗口标题（只留长度）', () => {
  const base = {
    available: true, count: 1, fgHwnd: 1, fgPid: 10, fgName: 'x',
    windows: [{ hwnd: 1, pid: 10, class: 'A', title: '', x: 0, y: 0, width: 100, height: 100 }],
  }
  const after = {
    available: true, count: 2, fgHwnd: 9, fgPid: 90, fgName: 'y',
    windows: [
      ...base.windows,
      { hwnd: 9, pid: 90, class: 'Secret', title: '季度预算表-最终版.xlsx', x: 0, y: 0, width: 800, height: 600 },
    ],
  }
  const d = diffWindows(base, after, { isOurs: () => false })
  const added = d.addedOnScreen.find((w) => w.hwnd === 9)
  assert.ok(added, 'the new window must be in the annotated list')
  assert.equal(added.title, undefined, 'window titles must not be written to the sidecar')
  assert.equal(added.titleLength, '季度预算表-最终版.xlsx'.length, 'only the length survives')
})

test('judgeTimeline 不把标题带进结论', () => {
  const samples = [
    { t: 0, fgPid: 111, fgName: 'other', fgTitle: '私信：合同草稿', count: 5, fgHwnd: 1 },
    { t: 200, fgPid: 111, fgName: 'other', fgTitle: '私信：合同草稿', count: 5, fgHwnd: 1 },
  ]
  const r = judgeTimeline(samples, [999])
  assert.equal(r.distinctForeground[0].title, undefined, 'timeline entries must not carry titles')
  assert.doesNotMatch(JSON.stringify(r), /合同草稿/, 'no title text may leak into the verdict payload')
})

// 真机上撞到过：sidecar 里赫然写着 "title": "<客户文档名>.psb"。
// 前台标题是用户正在编辑的文件名，判定一个字段都用不到它。
test('redactForegroundSample 丢掉标题、留下判定要用的字段', () => {
  const raw = {
    available: true, hwnd: 133620, pid: 17688, name: 'AppA',
    title: '季度预算-最终版.xlsx @ 88%', chain: [17688, 11256, 1460],
  }
  const r = redactForegroundSample(raw)
  assert.equal(r.title, undefined, 'title must not survive redaction')
  assert.equal(r.pid, 17688)
  assert.equal(r.hwnd, 133620)
  assert.equal(r.name, 'AppA')
  assert.deepEqual(r.chain, [17688, 11256, 1460])
  assert.equal(r.available, true)
  assert.doesNotMatch(JSON.stringify(r), /季度预算/, 'no title text may reach the sidecar')
})

test('redactForegroundSample 保留 error，读不到的原因不能丢', () => {
  const r = redactForegroundSample({
    available: false, hwnd: 0, pid: 0, name: '', title: '', chain: [],
    error: 'no foreground window at sample time (pid 0)',
  })
  assert.match(r.error, /no foreground window/)
  assert.equal(r.title, undefined)
})

test('时间线把钩子事件也算成「我方占据前台」', () => {
  // 一个只按轮询判断的实现会漏掉这些 src=event 的瞬时命中
  const samples = [
    { t: 3, fgHwnd: 1, fgPid: 900, fgName: 'user-app', src: 'poll', count: 29 },
    { t: 300, fgHwnd: 2, fgPid: 555, fgName: 'our-app', src: 'event', count: 0 },
    { t: 800, fgHwnd: 1, fgPid: 900, fgName: 'user-app', src: 'event', count: 0 },
    { t: 1300, fgHwnd: 1, fgPid: 900, fgName: 'user-app', src: 'poll', count: 29 },
  ]
  const r = judgeTimeline(samples, [555])
  assert.equal(r.oursSeen.length, 1)
  assert.equal(r.oursSeen[0].pid, 555)
  assert.equal(r.oursSeen[0].events, 1, 'source must stay attached so we can say the hook caught it')
  assert.match(r.verdict, /钩子抓到/)
})

test('没有钩子命中时，结论不虚报', () => {
  const samples = [
    { t: 0, fgHwnd: 1, fgPid: 900, fgName: 'user-app', src: 'poll', count: 29 },
    { t: 300, fgHwnd: 1, fgPid: 900, fgName: 'user-app', src: 'poll', count: 29 },
  ]
  const r = judgeTimeline(samples, [555])
  assert.equal(r.oursSeen.length, 0)
  assert.doesNotMatch(r.verdict, /钩子抓到/)
})