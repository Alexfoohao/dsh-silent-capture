// 端到端工具调用：用假 ctx 走真实 apply，然后真调 execute。
// 这跟 Bot 调工具走的是同一条代码路径（含 defineTool 的参数校验与结果渲染）。
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { startFixture } from '../scripts/fixture-server.mjs'

const pluginRoot = path.resolve(import.meta.dirname, '..')
const mod = await import(pathToFileURL(path.join(pluginRoot, 'index.js')).href)

const tools = new Map()
const ctx = {
  systemPrompt: { section() {}, getSectionOrder: () => 100 },
  tools: { register(t) { tools.set(t.name, t); return t } },
}
mod.apply(ctx, {})

const route = process.argv[2] || 'web'
const shot = tools.get('silent_screenshot')
if (!shot) throw new Error('silent_screenshot not registered')

const caps = tools.get('silent_screenshot_capabilities')
console.log('=== capabilities ===')
const capValue = await caps.execute({}, {})
console.log(caps.output.render({}, capValue)[0].text)

let args
let fixture = null
if (route === 'web') {
  // 自己起测试页，省得外部先跑一个服务
  fixture = await startFixture(0)
  console.log(`\nfixture: ${fixture.url}`)
  args = { route: 'web', url: fixture.url, width: 1440, height: 900, waitMs: 900 }
} else if (route === 'electron') {
  args = {
    route: 'electron',
    executablePath: process.argv[3],
    appArgs: [process.argv[4]],
    waitMs: 20000,
  }
} else {
  args = {
    route: 'qt',
    executablePath: process.argv[3],
    grabArgs: process.argv[4],
    cwd: process.argv[5],
    envPath: process.env.QT_ENV_PATH,
    registryKey: process.env.QT_REG_KEY,
    timeoutMs: 60000,
  }
}

console.log(`\n=== silent_screenshot ${route} ===`)
console.log(`args: ${JSON.stringify(args)}`)

const t0 = Date.now()
let value
try {
  value = await shot.execute(args, {})
} catch (e) {
  console.log(`THREW: ${e.message}`)
  if (e.value) console.log(shot.output.render(args, e.value)[0].text)
  process.exit(1)
}
console.log(`\n--- rendered (what the model sees) ---`)
console.log(shot.output.render(args, value)[0].text)

console.log(`\n--- structured ---`)
console.log(JSON.stringify(value, null, 2))

console.log(`\n--- presentation ---`)
console.log(JSON.stringify(shot.presentResult(args, value)))

// 用 defineTool 的 renderer 反证 schema 合规：字段都填上了
const need = ['ok', 'route', 'png', 'foreground', 'windows', 'timeline', 'actions', 'detail']
for (const k of need) if (value[k] === undefined) throw new Error(`output missing ${k}`)
for (const k of ['file', 'width', 'height', 'bytes', 'sha256_16', 'elapsedMs', 'evidence']) {
  if (value.png[k] === undefined) throw new Error(`png missing ${k}`)
}
for (const k of ['before', 'after', 'chain', 'attributable', 'stole', 'changedByOthers', 'restored', 'restoredBy', 'conclusion']) {
  if (value.foreground[k] === undefined) throw new Error(`foreground missing ${k}`)
}
for (const k of ['comparable', 'before', 'after', 'addedOnScreen', 'addedOffscreen', 'verdict']) {
  if (value.windows[k] === undefined) throw new Error(`windows missing ${k}`)
}
for (const k of ['samples', 'spanMs', 'oursMs', 'verdict']) {
  if (value.timeline[k] === undefined) throw new Error(`timeline missing ${k}`)
}

// 证据层真的在跑：时间线必须采到样，sidecar 必须真的落盘
if (!(value.timeline.samples > 0)) throw new Error('timeline captured no samples — evidence layer is not running')
if (!existsSync(value.png.evidence)) throw new Error(`evidence sidecar missing at ${value.png.evidence}`)
const sidecar = JSON.parse(readFileSync(value.png.evidence, 'utf8'))
if (sidecar.disturbed !== false) throw new Error(`sidecar says disturbed=${sidecar.disturbed}, expected false`)
if (!Array.isArray(sidecar.windows?.added)) throw new Error('sidecar must record the window diff')

console.log(`\nOK —— ${route} 路线全字段齐备（含证据层 ${value.timeline.samples} 次采样、sidecar 已落盘），总耗时 ${Date.now() - t0}ms`)
if (fixture) await fixture.close()
