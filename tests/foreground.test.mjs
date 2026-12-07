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
