// 前台自检的样本规整与判定 —— 这两条决定工具会不会把「读不到」说成「没抢」。
//
// 现场缺陷（2026-12-07 16:26 实测撞到）：Qt 目标 exit 0 之后屏幕上已没有前台窗口，
// 原生助手仍回 ok:true 但 pid=0，plugin 把 after 当成「读到了 pid 0 的另一个程序」，
// 于是结论写成「前台换过，但换到的是别的程序自己切的，与本次抓图无关」。
// 这是最坏的一类错话：把「无法自证」说成了「与我无关」。
import test from 'node:test'
import assert from 'node:assert/strict'

import { normalizeForegroundSample, judgeForeground, describeNode } from '../lib/foreground.js'

test('pid=0 的应答必须判成「读不到」，不能当成读到了另一个程序', () => {
  const s = normalizeForegroundSample({ ok: true, hwnd: 0, pid: 0, name: '', title: '', chain: [] })
  assert.equal(s.available, false, 'a pid-0 sample means no foreground window, not a window with pid 0')
  assert.match(s.error, /no foreground window/i)
})

test('pid=0 的 after 必须让判定变成 attributable=false', () => {
  const before = {
    available: true, hwnd: 100, pid: 17688, name: 'AppA', title: '', chain: [17688, 1],
  }
  const after = normalizeForegroundSample({ ok: true, hwnd: 0, pid: 0 })
  const v = judgeForeground(before, after, [999])
  assert.equal(v.attributable, false, 'unreadable after-state must not be reported as attributable')
  assert.equal(v.changedByOthers, false, 'unreadable must never be explained away as "another app did it"')
  assert.equal(v.stole, false, 'unreadable must not be claimed as a steal either')
})

test('正常应答照旧被规整成可用样本', () => {
  const s = normalizeForegroundSample({
    ok: true, hwnd: 133620, pid: 17688, name: 'AppA', title: 't', chain: [17688, 11256, 1460],
  })
  assert.equal(s.available, true)
  assert.equal(s.pid, 17688)
  assert.equal(s.hwnd, 133620)
  assert.deepEqual(s.chain, [17688, 11256, 1460])
  assert.equal(describeNode(s), 'AppA(17688)')
})

test('读不到的样本描述里写清「无法读取」，不写成 ?(0)', () => {
  const s = normalizeForegroundSample({ ok: true, pid: 0 })
  assert.match(describeNode(s), /无法读取前台/)
  assert.doesNotMatch(describeNode(s), /\?\(0\)/, 'must not render as a real window named "?" with pid 0')
})

test('前后同一个 pid 仍是「没动过」', () => {
  const a = { available: true, hwnd: 1, pid: 10, name: 'A', title: '', chain: [10] }
  const b = { available: true, hwnd: 1, pid: 10, name: 'A', title: '', chain: [10] }
  const v = judgeForeground(a, b, [99])
  assert.equal(v.attributable, true)
  assert.equal(v.stole, false)
  assert.equal(v.changedByOthers, false)
  assert.equal(v.restoredBy, 'not-needed')
})

test('变了但新前台不在我方进程树 → changedByOthers（别人的账）', () => {
  const a = { available: true, hwnd: 1, pid: 10, name: 'A', title: '', chain: [10] }
  const b = { available: true, hwnd: 2, pid: 20, name: 'B', title: '', chain: [20, 30] }
  const v = judgeForeground(a, b, [99])
  assert.equal(v.stole, false)
  assert.equal(v.changedByOthers, true)
})

test('变了且新前台在我方进程树 → stole（如实报出）', () => {
  const a = { available: true, hwnd: 1, pid: 10, name: 'A', title: '', chain: [10] }
  const b = { available: true, hwnd: 2, pid: 20, name: 'B', title: '', chain: [20, 99] }
  const v = judgeForeground(a, b, [99])
  assert.equal(v.stole, true)
  assert.equal(v.attributable, true)
})

test('Electron renderer 子进程抢前台：只登记主进程也必须能追出来', () => {
  // 这是真实形态：Electron 主进程 5000 拉起 renderer 5001、GPU 5002，
  // 真正拿到前台的往往是 renderer，不是主进程本身。
  // ourPids 里只有主进程 5000，也必须靠 chain 把它认成我方 ——
  // 否则明明我方抢了前台，结论却写成「别的程序切走的」。
  const a = { available: true, hwnd: 1, pid: 10, name: 'UserApp', title: '', chain: [10, 4] }
  const b = {
    available: true, hwnd: 2, pid: 5001, name: 'electron', title: '',
    chain: [5001, 5000, 9000],   // renderer → 主进程 → shell
  }
  const v = judgeForeground(a, b, [5000])   // 只登记主进程
  assert.equal(v.stole, true, 'renderer 抢前台必须算成我方抢的')
  assert.equal(v.attributable, true)
  assert.notEqual(v.changedByOthers, true, '不能推给「别的程序」')
})

test('孙进程抢前台（三层深）也要追得出来', () => {
  const a = { available: true, hwnd: 1, pid: 10, name: 'User', title: '', chain: [10] }
  const b = {
    available: true, hwnd: 3, pid: 7003, name: 'x', title: '',
    chain: [7003, 7002, 7001, 7000],   // 七千号孙进程，7000 才是我们
  }
  const v = judgeForeground(a, b, [7000])
  assert.equal(v.stole, true)
  assert.equal(v.attributable, true)
})

test('chain 里没有我方 pid → 不能算成我方，仍归为别人切的', () => {
  // 反向守一下：追溯不能太宽，别把无关进程也算到头上
  const a = { available: true, hwnd: 1, pid: 10, name: 'A', title: '', chain: [10] }
  const b = { available: true, hwnd: 2, pid: 20, name: 'B', title: '', chain: [20, 30, 40] }
  const v = judgeForeground(a, b, [99])
  assert.equal(v.stole, false)
  assert.equal(v.changedByOthers, true)
})

test('锚点之上的宿主祖先不许收进我方 —— 否则用户自己开的终端会被误报', () => {
  // 真实形态：本进程就是 DSH 主进程（比如 872），
  // 用户在这个 DSH 里开了终端 9001，终端又起了编辑器 9002。
  // 若以「本进程」为锚点无限制吸收祖先链，9001/9002 全被判成我方 ——
  // 用户只是自己开了个终端，自检就喊「我方抢了前台」，假警报。
  //
  // index.js 的补全因此只收「新进程 → 本次抓图创建的子进程」这一段，
  // 锚点之上的宿主祖先一律不收。这里用 chain 模拟这条边界。
  const hostPid = 872            // DSH 主进程 = 插件的 process.pid
  const ourElectron = 5000       // 本次抓图起的 electron 主进程（锚点）
  const renderer = 5001          // 它的 renderer 子进程
  const userTerminal = 9001      // 用户在同一个 DSH 里自己开的终端
  const userEditor = 9002        // 终端里起的编辑器

  // renderer 的链：自己 → 锚点（到这就停）
  const rendererChain = [renderer, ourElectron, hostPid, 1]
  // 用户终端的链：自己 → 宿主（锚点之下没有我们的抓图进程）
  const userChain = [userEditor, userTerminal, hostPid, 1]

  const anchorPids = [ourElectron]

  // 复现 index.js 的判定：从自己往上找第一个锚点
  const collect = (pid, chain) => {
    const hitIdx = chain.findIndex((c) => anchorPids.includes(c))
    if (hitIdx < 0) return { pid, ours: false }
    const between = chain.slice(0, hitIdx)
    return { pid, ours: true, between }
  }

  const r1 = collect(renderer, rendererChain)
  assert.equal(r1.ours, true, 'renderer 在锚点之下，必须算我方')
  assert.ok(!r1.between.includes(hostPid), '不许把宿主 pid 收进我方')

  const r2 = collect(userEditor, userChain)
  assert.equal(r2.ours, false, '用户自己的终端不在锚点之下，不能被算成我方')
  assert.equal(r2.pid, userEditor)
})

test('拿本进程当锚点时（web 路线无自建进程）仍能追出子进程', () => {
  // web 路线不建窗口，退出兜底用本进程。此时 chain 里命中本进程就算我方。
  const self = 872
  const helper = 9100
  const chain = [helper, self, 1]
  const anchorPids = [self]
  const hitIdx = chain.findIndex((c) => anchorPids.includes(c))
  assert.ok(hitIdx > 0, 'must find the anchor above the process itself')
  assert.equal(chain[hitIdx], self)
  const between = chain.slice(0, hitIdx)
  assert.deepEqual(between, [helper], 'only the segment below the anchor belongs to us')
})
