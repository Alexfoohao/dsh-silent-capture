// 证据层测试：窗口 diff、时间线、归因、sidecar。
//
// 这几条是「不打扰」的物证基础，必须能独立验证 —— 不依赖抓图，也不依赖宿主。
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'

import {
  snapshotWindows, diffWindows, startWatcher, judgeTimeline, writeSidecar, evidenceReady,
  redactForegroundSample, machineTag, redactPath, readScreens, monitorOf,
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
  const d = diffWindows(a, b, { isOurs: () => false, ...SCREENS })
  assert.equal(d.comparable, true)
  assert.equal(d.addedOnScreen.length, 0, 'nothing visible should appear between two idle snapshots')
})

// 这台机器是双屏：主屏 0,0 3840x2160（工作区高 2088），副屏在主屏左边 -3840~0。
// 两屏都是 150% 缩放，这组数字是做过 DPI 感知后的物理像素 ——
// 不做 DPI 感知会读成 2560x1440，那就是之前判错坐标的根因。
// 用例里写死这组几何，因为要复现的正是「副屏在左边」这个旧判定的盲区。
const PRIMARY = { x: 0, y: 0, w: 3840, h: 2160, work: { x: 0, y: 0, w: 3840, h: 2088 } }
const SECOND = { index: 1, primary: false, full: { x: -3840, y: 0, w: 3840, h: 2160 }, work: { x: -3840, y: 0, w: 3840, h: 2088 } }
const SCREENS = { primary: PRIMARY, monitors: [{ index: 0, primary: true, full: { x: 0, y: 0, w: 3840, h: 2160 }, work: PRIMARY.work }, SECOND], space: 'physical' }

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
  const d1 = diffWindows(base, afterOurs, { isOurs: (p) => p === 999, ...SCREENS })
  assert.equal(d1.addedOnScreen.length, 1)
  assert.equal(d1.addedOnScreen[0].ours, true)
  assert.match(d1.verdict, /我方在主屏内新增/)

  // 主屏之外的新增，属于我方 —— 旧版写作「屏幕外、用户看不到」，
  // 新规下这仍是违规（只许屏幕 1），结论必须点明「落在主屏工作区之外」
  const afterOff = {
    ...base,
    count: 3,
    windows: [...base.windows, { hwnd: 4, pid: 999, class: 'QtWin', title: '', x: -20000, y: 0, width: 900, height: 700 }],
  }
  const d2 = diffWindows(base, afterOff, { isOurs: (p) => p === 999, ...SCREENS })
  assert.equal(d2.addedOnScreen.length, 0)
  assert.equal(d2.addedOffscreen.length, 1)
  assert.match(d2.verdict, /落在主屏工作区之外/)

  // 屏幕内新增但不属于我方 —— 别的程序自己弹的
  const d3 = diffWindows(base, afterOurs, { isOurs: () => false, ...SCREENS })
  assert.equal(d3.addedOnScreen.length, 1)
  assert.match(d3.verdict, /不属于我方/)

  // 零新增
  const d4 = diffWindows(base, base, { isOurs: () => false, ...SCREENS })
  assert.equal(d4.added.length, 0)
  assert.match(d4.verdict, /零新增/)
})

test('落在屏幕 2 的我方窗口必须判成上屏违规，不许写成「与我无关」', () => {
  // 这是旧版最坏的错：副屏在主屏左边，x=-1286 既不 <= -10000 也不 >= 2560，
  // 于是被归成「屏幕内」，又因为不是我方进程写成「别的程序自己弹的，与本次无关」。
  // 用「与我无关」把「我方窗口跑到屏幕 2」洗掉，等于违规被自己的自检掩盖。
  const base = {
    available: true, count: 1, fgHwnd: 1, fgPid: 10, fgName: 'x',
    windows: [{ hwnd: 1, pid: 10, class: 'Base', title: '', x: 0, y: 0, width: 100, height: 100 }],
  }
  const onSecond = {
    ...base,
    count: 2,
    // 副屏上的一个我方窗口：x 从 -2000 起，宽 900 —— 完全落在 -3840~0 之间
    windows: [...base.windows, { hwnd: 9, pid: 999, class: 'OurPopup', title: '', x: -2000, y: 100, width: 900, height: 700 }],
  }
  const d = diffWindows(base, onSecond, { isOurs: (p) => p === 999, ...SCREENS })

  // 1. 不能算成「屏幕内」——主屏上一个像素都没占
  assert.equal(d.addedOnScreen.length, 0, '屏幕 2 上的窗口不属于主屏内')
  assert.equal(d.addedOffscreen.length, 1, '屏幕 2 上的窗口必须算作不在主屏内')
  // 屏幕 2 要明说；后面可能带「（主屏左侧）」这类方位说明，允许后缀
  assert.match(d.addedOffscreen[0].where, /^屏幕 2（非主屏）/)

  // 2. 必须明确说是我方的、落在哪、违规 —— 三个要点缺一不可
  assert.match(d.verdict, /我方/)
  assert.match(d.verdict, /主屏工作区之外/)
  assert.match(d.verdict, /屏幕 2/)

  // 3. 绝对不许出现「与我无关」这类话
  assert.doesNotMatch(d.verdict, /与本次无关/, '不许把违规洗成与我无关')
  assert.doesNotMatch(d.verdict, /不属于我方/, '这是我方窗口，不能说不属于我方')
})

// W83 第四条：判定文字里必须写清「用哪个坐标系判的」。
// 这条要求来自一次真实误判：屏幕几何按逻辑像素 2560 读，窗口矩形是物理 3840，
// x=2787 被判「右侧出界」，其实它好好地在主屏内。加这个标注是为了让看报告的人
// ——包括给错数字的那位——能立刻判断结论是不是又拿错了尺。
test('判定结论必须标注坐标系，物理像素才可信', () => {
  const base = {
    available: true, count: 1, fgHwnd: 1, fgPid: 10, fgName: 'x',
    windows: [{ hwnd: 1, pid: 10, class: 'Base', title: '', x: 0, y: 0, width: 100, height: 100 }],
  }
  const onSecond = {
    ...base,
    count: 2,
    windows: [...base.windows, { hwnd: 9, pid: 999, class: 'OurPopup', title: '', x: -2000, y: 100, width: 900, height: 700 }],
  }

  // 物理像素：标注必须是「物理像素/DPI感知」
  const phys = diffWindows(base, onSecond, { isOurs: (p) => p === 999, ...SCREENS })
  assert.match(phys.verdict, /物理像素\/DPI感知/, `物理像素时结论必须这么标：${phys.verdict}`)
  assert.equal(phys.addedOffscreen[0].space, '物理像素/DPI感知')

  // 逻辑像素：标注必须警告不可信，不能让它看起来和物理像素一样可信
  const logical = diffWindows(base, onSecond, {
    isOurs: (p) => p === 999, ...SCREENS, space: 'logical',
  })
  assert.match(logical.verdict, /逻辑像素/, `逻辑像素时结论必须点明：${logical.verdict}`)
  assert.match(logical.verdict, /不可信/, '逻辑像素坐标必须明确警告不可信')

  // 拿不到坐标系时也不能装作知道
  const unknown = diffWindows(base, onSecond, {
    isOurs: (p) => p === 999, ...SCREENS, space: 'unknown',
  })
  assert.match(unknown.verdict, /坐标系未知/, `坐标系未知时必须说未知：${unknown.verdict}`)
})

test('每条窗口判定都带 judgedBy，能区分系统判定与手算', () => {
  const base = {
    available: true, count: 1, fgHwnd: 1, fgPid: 10, fgName: 'x',
    windows: [{ hwnd: 1, pid: 10, class: 'Base', title: '', x: 0, y: 0, width: 100, height: 100 }],
  }
  // 假句柄系统答不上来，应当如实标成 rect-arithmetic 而不是冒充系统判定
  const after = {
    ...base,
    count: 2,
    windows: [...base.windows, { hwnd: 9, pid: 999, class: 'OurPopup', title: '', x: -2000, y: 100, width: 900, height: 700 }],
  }
  const d = diffWindows(base, after, { isOurs: (p) => p === 999, ...SCREENS })
  const w = d.added.find((x) => x.hwnd === 9)
  assert.ok(w, 'must have the added window')
  assert.ok(['monitor-api', 'rect-arithmetic'].includes(w.judgedBy),
    `judgedBy 必须是这两种之一，实际 ${w.judgedBy}`)
  // 编出来的句柄必须走退路，不能声称用了系统判定
  assert.equal(w.judgedBy, 'rect-arithmetic',
    '假句柄系统答不上来，必须如实说走了 rect 手算，不能冒充系统判定')
})

test('跨屏窗口（部分在主屏）也算不在主屏内', () => {
  const base = {
    available: true, count: 1, fgHwnd: 1, fgPid: 10, fgName: 'x',
    windows: [{ hwnd: 1, pid: 10, class: 'Base', title: '', x: 0, y: 0, width: 100, height: 100 }],
  }
  // 左边界 -200，横跨副屏与主屏
  const straddle = {
    ...base,
    count: 2,
    windows: [...base.windows, { hwnd: 11, pid: 999, class: 'Straddle', title: '', x: -200, y: 100, width: 900, height: 700 }],
  }
  const d = diffWindows(base, straddle, { isOurs: (p) => p === 999, ...SCREENS })
  assert.equal(d.addedOnScreen.length, 0, '跨屏窗口没有完整落在主屏工作区内')
  assert.equal(d.addedOffscreen.length, 1)
  // 左边界越过主屏原点，描述要说清是哪条边越界
  assert.match(d.addedOffscreen[0].where, /左边超出工作区|跨屏|部分重叠/)
})

test('被任务栏压住的窗口算不在主屏工作区内', () => {
  const base = {
    available: true, count: 1, fgHwnd: 1, fgPid: 10, fgName: 'x',
    windows: [{ hwnd: 1, pid: 10, class: 'Base', title: '', x: 0, y: 0, width: 100, height: 100 }],
  }
  // 主屏高 2160，工作区高 2088（任务栏 72）。窗口从 y=2000 起高 200 → 底边 2200，
  // 超出工作区 2088，用户看不到被压住的那部分。
  const underBar = {
    ...base,
    count: 2,
    windows: [...base.windows, { hwnd: 12, pid: 999, class: 'Bar', title: '', x: 100, y: 2000, width: 500, height: 200 }],
  }
  const d = diffWindows(base, underBar, { isOurs: (p) => p === 999, ...SCREENS })
  assert.equal(d.addedOnScreen.length, 0, '压在任务栏下方的部分用户看不见，不算完整在主屏')
  assert.match(d.addedOffscreen[0].where, /任务栏/)
})

test('读不到屏幕几何时如实报「未判定」，不猜成在屏内也不猜成在外', () => {
  const base = {
    available: true, count: 1, fgHwnd: 1, fgPid: 10, fgName: 'x',
    windows: [{ hwnd: 1, pid: 10, class: 'Base', title: '', x: 0, y: 0, width: 100, height: 100 }],
  }
  const after = {
    ...base,
    count: 2,
    windows: [...base.windows, { hwnd: 13, pid: 999, class: 'X', title: '', x: 50, y: 50, width: 200, height: 100 }],
  }
  // 不传 primary：模拟原生助手缺失或读屏失败
  const d = diffWindows(base, after, { isOurs: () => true })
  assert.equal(d.addedOnScreen.length, 0, '判不了就不能说在屏内')
  assert.equal(d.addedOffscreen.length, 0, '判不了也不能说在屏外')
  assert.equal(d.addedElsewhere.length, 1, '要单独列出来，不混进任何一边')
  assert.match(d.verdict, /无法判定/)
})

test('readScreens 能读出真实主屏与工作区', () => {
  const s = readScreens()
  assert.equal(s.available, true, '原生助手必须提供 screens 命令')
  assert.ok(s.primary, 'must report a primary monitor')
  const f = s.primary.full
  const w = s.primary.work
  assert.ok(f && f.w > 0 && f.h > 0, 'primary monitor must have a real size')
  assert.ok(w && w.w > 0 && w.h > 0, 'primary work area must have a real size')
  // 工作区不会比整屏更大 —— 任务栏只会占掉一块
  assert.ok(w.h <= f.h, `work area height ${w.h} must not exceed screen height ${f.h}`)
  assert.ok(w.w <= f.w, `work area width ${w.w} must not exceed screen width ${f.w}`)
  assert.ok(s.monitors.length >= 1)
  // 主屏原点应在 0,0 —— 不是的话说明坐标系理解有误
  assert.equal(f.x, 0, 'primary monitor should start at x=0')
  assert.equal(f.y, 0, 'primary monitor should start at y=0')
})

// 这条是防回归的守门用例，不是功能用例。
//
// 出过一次真事故：原生助手里的注释写着「SetProcessDPIAware is called in Main」，
// 但 Main 里根本没有这一步 —— 注释骗了自己，于是 150% 的屏读成 2560 宽，
// 而窗口矩形是 3840 宽，同一窗口在 2798 位置被判「右侧出界」。
// 光看代码看不出来，所以这里直接拿系统给的三个数互相印证。
test('原生助手必须做 DPI 感知，且自报坐标空间', () => {
  const s = readScreens()
  assert.equal(s.available, true)
  assert.equal(s.dpiAware, true, '助手必须做 DPI 感知，否则屏幕几何与窗口矩形不是同一把尺')
  assert.equal(s.space, 'physical', `坐标空间必须是 physical，实际 ${s.space}`)

  // deviceCaps 是第三方证据：不靠助手自称，直接看显示驱动给的分辨率
  const caps = s.deviceCaps
  assert.ok(caps, 'must report deviceCaps so the coordinate space can be cross-checked')
  // DESKTOPHORZRES（desktopW）在感知与否两种情况下都一样，是物理分辨率的可靠来源
  assert.equal(caps.desktopW, s.primary.full.w,
    `物理宽 ${caps.desktopW} 必须与主屏宽 ${s.primary.full.w} 一致——不一致说明屏幕几何被缩放过`)
  assert.equal(caps.desktopH, s.primary.full.h,
    `物理高 ${caps.desktopH} 必须与主屏高 ${s.primary.full.h} 一致`)
  // 感知生效时 HORZRES 等于 DESKTOPHORZRES；不生效时 HORZRES 会被缩成逻辑尺寸
  assert.equal(caps.horzRes, caps.desktopW,
    `horzRes ${caps.horzRes} 与 desktopW ${caps.desktopW} 不等——这正是没做 DPI 感知的症状`)
  assert.equal(caps.vertRes, caps.desktopH,
    `vertRes ${caps.vertRes} 与 desktopH ${caps.desktopH} 不等`)
})

test('monitor 命令能问出窗口属于哪块屏，并与中心点判定互证', () => {
  // 用一个真实存在的窗口问，而不是编一个句柄 —— 编的句柄系统答不上来，
  // 只会退回 rect 计算，测不到 MonitorFromWindow 这条路。
  const snap = snapshotWindows()
  assert.equal(snap.available, true)
  const real = snap.windows.find((w) => Number(w.hwnd) > 0 && Number(w.width) > 0 && Number(w.height) > 0)
  if (!real) {
    console.log('    （没有可用的真实窗口，跳过 monitor 交叉验证）')
    return
  }
  const m = monitorOf(real.hwnd)
  assert.equal(m.answered, true, `系统必须能回答窗口 ${real.hwnd} 属于哪块屏`)
  assert.equal(typeof m.primary, 'boolean')
  assert.ok(m.full && m.full.w > 0, 'must report the monitor full geometry')
  assert.ok(m.work && m.work.w > 0, 'must report the monitor work area')
  // 中心点判定与句柄判定必须一致，除非窗口横跨两块屏
  if (m.centerAgrees !== null) {
    assert.equal(m.centerAgrees, true,
      `窗口 ${real.hwnd} 的句柄判定与中心点判定不一致，说明它横跨两块屏——这条用例假设不是`)
  }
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
  const d = diffWindows(base, after, { isOurs: () => false, ...SCREENS })
  const added = d.added.find((w) => w.hwnd === 9)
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