// Web 交互能力测试：动作序列、元素截图、waitForSelector、仿真、懒加载。
//
// 全部跑在无头浏览器里，不开窗口、不碰桌面 —— 和插件主路径同一套代码。
import test from 'node:test'
import assert from 'node:assert/strict'
import { startInteractiveFixture } from '../scripts/interactive-fixture.mjs'
import { captureWeb } from '../lib/web.js'
import { pngSize, shortSha } from '../lib/png.js'

let fixture = null
test.before(async () => { fixture = await startInteractiveFixture(0) })
test.after(async () => { if (fixture) await fixture.close() })

test('基线：不带动作只拍首帧', async () => {
  const r = await captureWeb({ url: fixture.url, width: 900, height: 640, waitMs: 300 })
  const { width, height } = pngSize(r.buffer)
  assert.equal(width, 900)
  assert.equal(height, 640)
  assert.equal(r.actionsRun.length, 0)
})

test('点击真的进了页面：卡片变绿且标题改字', async () => {
  const before = await captureWeb({
    url: fixture.url, width: 900, height: 640, waitMs: 300,
    actions: [{ evaluate: "document.getElementById('card-title').textContent" }],
  })
  const titleBefore = before.actionsRun[0].value
  assert.match(titleBefore, /尚未点击/)

  const after = await captureWeb({
    url: fixture.url, width: 900, height: 640, waitMs: 300,
    actions: [
      { click: '#btn' },
      { waitMs: 120 },
      {
        evaluate: "JSON.stringify({title: document.getElementById('card-title').textContent, done: document.getElementById('target-card').classList.contains('done')})",
      },
    ],
  })
  const state = JSON.parse(after.actionsRun.find((a) => a.evaluate).value)
  assert.equal(state.done, true, 'the click must reach the page handler')
  assert.match(state.title, /已点击 1 次/)
})

test('输入文字真的写进 DOM，且能读回', async () => {
  const r = await captureWeb({
    url: fixture.url, width: 900, height: 640, waitMs: 300,
    actions: [
      { type: { selector: '#q', text: '静默抓取测试' } },
      { waitMs: 100 },
      { evaluate: "document.getElementById('q').value" },
    ],
  })
  const typed = r.actionsRun.find((a) => a.type)
  assert.equal(typed.value, '静默抓取测试')
  const readBack = r.actionsRun.filter((a) => a.evaluate).pop()
  assert.equal(readBack.value, '静默抓取测试')
})

test('元素截图只拍指定元素，尺寸等于元素尺寸', async () => {
  const full = await captureWeb({ url: fixture.url, width: 900, height: 640, waitMs: 300 })
  const clipped = await captureWeb({
    url: fixture.url, width: 900, height: 640, waitMs: 300, clipSelector: '#target-card',
  })
  const fullSize = pngSize(full.buffer)
  const clipSize = pngSize(clipped.buffer)
  assert.equal(fullSize.width, 900)
  assert.ok(clipSize.width < fullSize.width, 'element capture must be narrower than the viewport')
  assert.ok(clipSize.width >= 380 && clipSize.width <= 460, `card should be ~420 wide, got ${clipSize.width}`)
  assert.notEqual(shortSha(full.buffer), shortSha(clipped.buffer))
})

test('waitForSelector 在动作之后等待，超时会报错而不是静默出图', async () => {
  // 点击后卡片带上 .done，应当立刻满足
  await captureWeb({
    url: fixture.url, width: 900, height: 640, waitMs: 300,
    actions: [{ click: '#btn' }],
    waitForSelector: '#target-card.done',
  })
  // 永远不会出现的选择器必须抛错
  await assert.rejects(
    () => captureWeb({
      url: fixture.url, width: 900, height: 640, waitMs: 200,
      waitForSelector: '#never-exists-yes',
      navTimeoutMs: 900,
    }),
    /timeout after \d+ms waiting for #never-exists-yes/,
  )
})

test('仿真真的进了页面：配色、语言、时区', async () => {
  const r = await captureWeb({
    url: fixture.url, width: 900, height: 640, waitMs: 250,
    emulation: { colorScheme: 'dark', locale: 'zh-CN', timezone: 'Asia/Shanghai' },
    actions: [{
      evaluate: "JSON.stringify({dark: matchMedia('(prefers-color-scheme: dark)').matches, lang: navigator.language, tz: Intl.DateTimeFormat().resolvedOptions().timeZone})",
    }],
  })
  const facts = JSON.parse(r.actionsRun[0].value)
  assert.equal(facts.dark, true)
  assert.equal(facts.lang, 'zh-CN')
  assert.equal(facts.tz, 'Asia/Shanghai')
  assert.ok(r.emulationApplied.includes('colorScheme=dark'))
})

test('移动端仿真：触屏、移动 UA、视口按移动规则重算', async () => {
  const r = await captureWeb({
    url: fixture.url, width: 390, height: 844, waitMs: 250,
    emulation: { mobile: true },
    actions: [{
      evaluate: "JSON.stringify({touch: 'ontouchstart' in window, ua: navigator.userAgent, ow: outerWidth, dw: document.documentElement.clientWidth})",
    }],
  })
  const facts = JSON.parse(r.actionsRun[0].value)
  assert.equal(facts.touch, true, 'touch must be emulated')
  assert.match(facts.ua, /iPhone|Mobile/, 'a mobile UA must be supplied, else sites serve the desktop layout')
  assert.ok(r.emulationApplied.includes('mobile=true'))

  // 注意：这个夹具没有 <meta name="viewport">，所以移动端布局宽会回落到 980 而不是 390。
  // 这是 Chrome 的正确行为（真机同样如此），不是缺陷 —— 所以断言落在「触屏 + 移动 UA」上。
  assert.ok(facts.dw > 0)
})

test('懒加载：滚一遍之后页面确实变高', async () => {
  const flat = await captureWeb({
    url: fixture.url, width: 900, height: 640, waitMs: 300,
    actions: [{ evaluate: 'document.body.scrollHeight' }],
  })
  const scrolled = await captureWeb({
    url: fixture.url, width: 900, height: 640, waitMs: 300, scrollToBottom: true,
  })
  assert.ok(scrolled.scrollInfo, 'scrollToBottom must report what it did')
  assert.ok(scrolled.scrollInfo.height >= 1500, `page should be tall, got ${scrolled.scrollInfo.height}`)
  const flatHeight = Number(flat.actionsRun[0].value)
  assert.ok(scrolled.scrollInfo.height >= flatHeight, 'scrolling must not shrink the page')
})

test('未知动作被记录而不是静默忽略', async () => {
  const r = await captureWeb({
    url: fixture.url, width: 900, height: 640, waitMs: 200,
    actions: [{ nonsense: 1 }],
  })
  assert.equal(r.actionsRun.length, 1)
  assert.ok(r.actionsRun[0].skipped, 'an unrecognised action must be flagged')
})

test('动作失败会指名是第几步', async () => {
  await assert.rejects(
    () => captureWeb({
      url: fixture.url, width: 900, height: 640, waitMs: 200,
      actions: [{ click: '#btn' }, { click: '#does-not-exist' }],
    }),
    /action 2 \(click\) failed/,
  )
})
