// 单测：验证模块能被 DSH 的加载路径 import，且工具定义通过宿主的 schema 校验。
//
// 这一条是本插件最关键的加载约束：插件装进 profile 后，它的 peerDependencies
// （@deepseek-ai/*）无法从插件自己的目录解析，所以 index.js 里不能有任何
// @deepseek-ai 的 import。这里用「有没有 @deepseek-ai 字样」直接查死。
//
// 起浏览器、不抓图，只验证「注册这一步不会炸」。
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import path from 'node:path'

const pluginRoot = path.resolve(import.meta.dirname, '..')
const entry = path.join(pluginRoot, 'index.js')

// 1) 源码里不许有 @deepseek-ai 依赖
const src = readFileSync(entry, 'utf8')
const imports = src.split('\n').filter((l) => /^\s*import\b/.test(l)).join('\n')
if (imports.includes('@deepseek-ai')) {
  throw new Error(`index.js must not import @deepseek-ai/* (profile peer deps do not resolve):\n${imports}`)
}
console.log('零 @deepseek-ai 依赖  OK')

console.log(`import ${entry}`)
const mod = await import(pathToFileURL(entry).href)

console.log(`name    = ${mod.name}`)
console.log(`inject  = ${JSON.stringify(mod.inject)}`)
console.log(`apply   = ${typeof mod.apply}`)

if (!mod.name) throw new Error('missing named export: name')
if (!Array.isArray(mod.inject)) throw new Error('missing named export: inject')
if (typeof mod.apply !== 'function') throw new Error('missing named export: apply')

// 2) 走一遍 apply，用宿主的真实校验器检查 schema
const { assertSupportedJsonSchema } = await import(
  'file:///<安装目录>/node_modules/@deepseek-ai/dsh-tools/lib/index.js'
)

const registered = []
const sections = []
const ctx = {
  systemPrompt: {
    section(s) { sections.push(s) },
    getSectionOrder() { return 100 },
  },
  tools: {
    register(tool) {
      // 照宿主 register() 的实际前置检查做一遍
      const out = tool.output
      if (!out || typeof out !== 'object' || typeof out.render !== 'function') {
        throw new TypeError(`tool "${tool.name}" must declare output { schema, render }`)
      }
      assertSupportedJsonSchema(out.schema)
      assertSupportedJsonSchema(tool.parameters)
      registered.push(tool)
      return tool
    },
  },
}

mod.apply(ctx, {})

console.log(`\nregistered ${registered.length} tool(s):`)
for (const t of registered) {
  const props = Object.keys(t.parameters?.properties ?? {})
  console.log(`  ${t.name}`)
  console.log(`    params:   ${props.join(', ') || '(none)'}`)
  console.log(`    required: ${JSON.stringify(t.parameters?.required ?? [])}`)
  console.log(`    timeoutMs: ${t.timeoutMs}`)
  console.log(`    hasRender: ${typeof t.output?.render === 'function'}`)
}
console.log(`\nsystemPrompt sections: ${sections.map((s) => s.name).join(', ')}`)

// 3) 参数 schema 里不能出现 $ref（plainToolSchema 会剥掉）
const dump = JSON.stringify(registered.map((t) => [t.parameters, t.output.schema]))
if (dump.includes('$ref')) throw new Error('schema contains $ref, which plainToolSchema strips')

// 4) render 必须能在不带图的情况下正常产出文本（假值也要不炸）
for (const t of registered) {
  const fake = t.name === 'silent_screenshot'
    ? {
        ok: true, route: 'web', detail: 'x',
        png: { file: 'f', width: 1, height: 1, bytes: 1, sha256_16: 'a', elapsedMs: 1 },
        foreground: {
          before: 'a', after: 'a', chain: 'a', attributable: true, stole: false,
          changedByOthers: false, restored: false, restoredBy: 'not-needed', conclusion: 'c',
        },
      }
    : {
        platform: 'win32', foregroundProbe: true, web: true, browser: 'b',
        electron: true, qt: true, shotsDir: 'd',
      }
  const out = t.output.render({}, fake)
  if (!Array.isArray(out) || out[0]?.type !== 'text' || !out[0].text) {
    throw new Error(`tool "${t.name}" render did not produce text`)
  }
}

console.log('\nOK —— 模块可加载，工具可注册，schema 通过宿主校验，render 可用')
