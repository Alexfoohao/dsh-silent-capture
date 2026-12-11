// targets 筛选与路线推断的测试。
//
// 用假数据，不碰真实桌面 —— 这个模块的价值就是「把一屏窗口筛成几个可抓目标」，
// 用真窗口测会随用户当时开着什么而飘。
import assert from 'node:assert/strict'
import { pickTargets, classify, looksElectron, looksQt } from '../lib/targets.js'

let pass = 0
let fail = 0
const cases = []

function test(name, fn) {
  cases.push({ name, fn })
}

function win(over = {}) {
  return {
    hwnd: 1001, pid: 4000, proc: 'app', title: 'Some App', path: 'C:\\Apps\\app.exe',
    class: 'AppWindowClass', x: 100, y: 100, width: 800, height: 600, minimized: false,
    ...over,
  }
}

// ---- 路线推断 ----

test('浏览器走 web 路线，并提示不必动用户那扇窗', () => {
  const c = classify(win({ proc: 'chrome', path: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' }))
  assert.equal(c.route, 'web')
  assert.equal(c.usable, true)
  assert.match(c.reason, /无头浏览器/)
})

test('electron 进程名识别为 electron，但标记为现在不可抓', () => {
  const c = classify(win({ proc: 'electron', path: 'C:\\x\\electron.exe', class: 'Chrome_WidgetWin_1' }))
  assert.equal(c.route, 'electron')
  // 已在运行 = 不可抓：单例锁会把现有窗口顶到前台
  assert.equal(c.usable, false)
  assert.match(c.reason, /单例锁/)
})

test('Chrome_WidgetWin_1 但进程名不是浏览器 → electron', () => {
  const c = classify(win({ proc: 'Eagle', path: 'D:\\Eagle\\Eagle.exe', class: 'Chrome_WidgetWin_1' }))
  assert.equal(c.route, 'electron')
})

test('Chrome_WidgetWin_1 且进程名是浏览器 → web 优先，不误判 electron', () => {
  const c = classify(win({ proc: 'msedge', path: 'C:\\Edge\\msedge.exe', class: 'Chrome_WidgetWin_1' }))
  assert.equal(c.route, 'web')
})

test('Qt 窗口类名 Qt51514QWindowIcon（微信真实类名）→ qt', () => {
  const c = classify(win({ proc: 'Weixin', path: 'D:\\WeChat\\Weixin.exe', class: 'Qt51514QWindowIcon' }))
  assert.equal(c.route, 'qt')
  assert.equal(c.usable, false)
})

test('Qt5QWindowIcon（WPS 真实类名）→ qt', () => {
  const c = classify(win({ proc: 'wps', path: 'C:\\WPS\\wps.exe', class: 'Qt5QWindowIcon' }))
  assert.equal(c.route, 'qt')
})

test('路径带 \\Qt6 也算 qt', () => {
  assert.equal(looksQt('Whatever', 'myapp', 'C:\\Tools\\Qt6\\bin\\myapp.exe'), true)
})

test('普通 Win32 窗口 → native 且不可抓', () => {
  const c = classify(win({ proc: 'Illustrator', path: 'C:\\AI\\Illustrator.exe', class: 'Illustrator' }))
  assert.equal(c.route, 'native')
  assert.equal(c.usable, false)
})

test('looksElectron：electron.exe 结尾的路径直接认', () => {
  assert.equal(looksElectron('SomeClass', 'weird', 'C:\\proj\\node_modules\\electron\\dist\\electron.exe'), true)
})

// ---- 筛选 ----

test('过滤系统外壳窗口（explorer 的托盘/桌面层）', () => {
  const list = pickTargets([
    win({ proc: 'explorer', title: 'Program Manager', class: 'Progman', width: 2560, height: 1440 }),
    win({ proc: 'explorer', title: '任务栏', class: 'Shell_TrayWnd', width: 2560, height: 48 }),
    win({ hwnd: 2, pid: 5000, proc: 'chrome', title: '真实网页窗口' }),
  ])
  assert.equal(list.length, 1)
  assert.equal(list[0].title, '真实网页窗口')
})

test('过滤过小的窗口（1x1 外壳、小浮层）', () => {
  const list = pickTargets([
    win({ title: 'tiny', width: 1, height: 1 }),
    win({ hwnd: 2, pid: 5001, title: 'ghost', width: 100, height: 80 }),
    win({ hwnd: 3, pid: 5002, title: 'real', width: 800, height: 600 }),
  ])
  assert.equal(list.length, 1)
  assert.equal(list[0].title, 'real')
})

test('过滤无标题窗口', () => {
  const list = pickTargets([
    win({ title: '' }),
    win({ hwnd: 2, pid: 5003, title: '   ' }),
    win({ hwnd: 3, pid: 5004, title: '有标题' }),
  ])
  assert.equal(list.length, 1)
})

test('最小化窗口默认排除，includeMinimized 才收', () => {
  const data = [win({ title: 'min', minimized: true }), win({ hwnd: 2, pid: 5005, title: 'normal' })]
  assert.equal(pickTargets(data).length, 1)
  assert.equal(pickTargets(data, { includeMinimized: true }).length, 2)
})

test('可抓的目标排在前面，大窗口优先', () => {
  const list = pickTargets([
    win({ hwnd: 1, pid: 6001, proc: 'Illustrator', path: 'C:\\AI\\Illustrator.exe', class: 'AI', title: '大但不可抓', width: 2000, height: 1500 }),
    win({ hwnd: 2, pid: 6002, proc: 'chrome', path: 'C:\\Chrome\\chrome.exe', class: 'Chrome_WidgetWin_1', title: '能抓', width: 900, height: 700 }),
    win({ hwnd: 3, pid: 6003, proc: 'chrome', path: 'C:\\Chrome\\chrome.exe', class: 'Chrome_WidgetWin_1', title: '能抓且大', width: 1500, height: 1000 }),
  ])
  assert.equal(list[0].title, '能抓且大', '最大的可抓目标应排第一')
  assert.equal(list[1].title, '能抓')
  assert.equal(list[2].title, '大但不可抓', '不可抓的即使更大也排后面')
})

test('已运行的 electron 排在可抓目标之后', () => {
  const list = pickTargets([
    win({ hwnd: 1, pid: 7001, proc: 'Eagle', path: 'D:\\Eagle\\Eagle.exe', class: 'Chrome_WidgetWin_1', title: 'Eagle 在跑', width: 1600, height: 1200 }),
    win({ hwnd: 2, pid: 7002, proc: 'chrome', path: 'C:\\Chrome\\chrome.exe', class: 'Chrome_WidgetWin_1', title: '浏览器', width: 800, height: 600 }),
  ])
  assert.equal(list[0].title, '浏览器')
  assert.equal(list[0].usable, true)
  assert.equal(list[1].running, true)
  assert.equal(list[1].usable, false)
})

test('输出字段齐全且类型正确', () => {
  const [t] = pickTargets([win({ proc: 'chrome', title: ' X ', path: 'C:\\c\\chrome.exe' })])
  assert.equal(t.title, 'X', '标题要 trim')
  assert.equal(typeof t.pid, 'number')
  assert.equal(typeof t.capturable === 'boolean' || typeof t.usable === 'boolean', true)
  assert.equal(t.size, undefined, 'size 由 index.js 拼，不在 lib 里')
  assert.equal(t.rect, '100,100 800x600')
})

test('空输入与脏输入不抛', () => {
  assert.deepEqual(pickTargets([]), [])
  assert.deepEqual(pickTargets(null), [])
  assert.deepEqual(pickTargets([null, undefined, {}]), [])
})

test('includeShell 仍不放出系统托盘类窗口', () => {
  const list = pickTargets([
    win({ proc: 'explorer', title: '任务栏', class: 'Shell_TrayWnd' }),
    win({ hwnd: 2, pid: 8001, proc: 'explorer', title: '文件资源管理器', class: 'CabinetWClass' }),
  ], { includeShell: true })
  // Shell_TrayWnd 属 JUNK_CLASS，永远排除；CabinetWClass 是真的资源管理器窗口
  assert.equal(list.length, 1)
  assert.equal(list[0].title, '文件资源管理器')
})

for (const c of cases) {
  try {
    c.fn()
    pass++
    console.log(`  ok   ${c.name}`)
  } catch (e) {
    fail++
    console.log(`  FAIL ${c.name}`)
    console.log(`       ${e.message}`)
  }
}

console.log(`\nPASS ${pass} / FAIL ${fail}`)
process.exit(fail === 0 ? 0 : 1)
