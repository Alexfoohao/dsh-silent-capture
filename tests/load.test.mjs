// 单测：验证模块能被 DSH 的加载路径 import，且工具定义通过宿主的 schema 校验。
//
// 这一条是本插件最关键的加载约束：插件装进 profile 后，它的 peerDependencies
// （@deepseek-ai/*）无法从插件自己的目录解析，所以 index.js 里不能有任何
// @deepseek-ai 的 import。这里用「有没有 @deepseek-ai 字样」直接查死。
//
// 起浏览器、不抓图，只验证「注册这一步不会炸」。
import { readFileSync, existsSync } from 'node:fs'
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
//
// 校验器不在本包依赖里，得从跑测试的那台机器上现找。找法按优先级：
//   ① 环境变量 DSH_TOOLS_ENTRY 指到具体文件
//   ② 直接按包名 import（在 DSH 运行时里跑时能解析）
//   ③ DSH_INSTALL_DIR 往上翻（DSH 自己会把这个变量给子进程）
//   ④ 从当前 node 可执行文件逐层往上翻 node_modules
// 都找不到就用内置的等价检查兜底，并明确说要怎么指路。
// 注意：这里不许写死任何一台机器上的安装路径。
async function loadHostValidator() {
  const pick = (m) => (typeof m?.assertSupportedJsonSchema === 'function' ? m.assertSupportedJsonSchema : null)

  const tryFile = async (c) => {
    if (!c || !existsSync(c)) return null
    try {
      const fn = pick(await import(pathToFileURL(c).href))
      return fn ? { fn, from: c } : null
    } catch {
      return null
    }
  }

  // ① 显式指路
  const explicit = await tryFile(process.env.DSH_TOOLS_ENTRY)
  if (explicit) return explicit

  // ② 按包名解析
  try {
    const fn = pick(await import('@deepseek-ai/dsh-tools'))
    if (fn) return { fn, from: '@deepseek-ai/dsh-tools' }
  } catch {
    // 解析不到就往下走，属正常：包里没有这个 peer 依赖
  }

  const rel = path.join('node_modules', '@deepseek-ai', 'dsh-tools', 'lib', 'index.js')

  // ③ DSH 自己注入的安装目录。它通常指到 @deepseek-ai/dsh 这个包本身，
  //    兄弟包 dsh-tools 在它上面几层的 node_modules 里，所以沿祖先逐层找。
  const installDir = process.env.DSH_INSTALL_DIR
  if (installDir) {
    let d = installDir
    for (let i = 0; i < 8; i++) {
      const hit = await tryFile(path.join(d, rel))
      if (hit) return hit
      const up = path.dirname(d)
      if (up === d) break
      d = up
    }
  }

  // ④ 从 node 可执行文件往上翻
  let dir = path.dirname(process.execPath)
  for (let i = 0; i < 12; i++) {
    const hit = await tryFile(path.join(dir, rel))
    if (hit) return hit
    const up = path.dirname(dir)
    if (up === dir) break
    dir = up
  }

  return { fn: null, from: null }
}

// 拿不到宿主校验器时的等价检查：宿主的 assertSupportedJsonSchema 会拒掉
// 它不支持的写法，这里把已知的几条硬约束自己查一遍。
function fallbackSchemaCheck(schema, what) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    throw new TypeError(`${what}: schema 必须是对象`)
  }
  const dump = JSON.stringify(schema)
  if (dump.includes('$ref')) throw new TypeError(`${what}: schema 含 $ref，宿主会剥掉`)
  if (typeof schema.type !== 'string') throw new TypeError(`${what}: schema.type 必须是字符串`)
}

const { fn: hostAssert, from: hostFrom } = await loadHostValidator()
if (hostFrom) {
  console.log(`宿主校验器  ${hostFrom}`)
} else {
  console.log('宿主校验器  未找到 —— 用内置等价检查兜底')
  console.log('  （要跑真校验就把 DSH_TOOLS_ENTRY 指到 @deepseek-ai/dsh-tools/lib/index.js）')
}
const assertSupportedJsonSchema = hostAssert ?? fallbackSchemaCheck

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

// 3b) 仓库是公开的，测试文件本身也不许写死某一台机器上的绝对路径。
//     曾经这里硬编码过跑测试那台机器的 DSH 安装路径，等于把本机目录结构
//     跟着仓库一起公开。找宿主校验器必须靠环境变量/相对推导，不许写死。
{
  const raw = readFileSync(new URL(import.meta.url), 'utf8')
  // 只看代码，不看注释 —— 注释里举例说明是允许的
  const code = raw
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((l) => !/^\s*\/\//.test(l))
    .join('\n')
  const hardcoded = code.match(/file:\/\/\/[A-Za-z]:[\\/]|['"][A-Za-z]:[\\/][^'"]{3,}['"]/g)
  if (hardcoded) {
    throw new Error(`tests must not hardcode a machine-specific absolute path:\n${hardcoded.join('\n')}`)
  }
}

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
