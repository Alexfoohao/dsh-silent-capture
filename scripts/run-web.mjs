// 网页路线实跑：起本地测试页 → 无头浏览器截图 → 落盘并打印读数。
import { writeFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { captureWeb, findBrowser } from '../lib/web.js'
import { describePng } from '../lib/png.js'
import { startFixture } from './fixture-server.mjs'
import { readForeground, judgeForeground, describeNode } from '../lib/foreground.js'

const outDir = path.resolve(import.meta.dirname, '..', '.runs')
mkdirSync(outDir, { recursive: true })

const fx = await startFixture(0)
console.log(`fixture   : ${fx.url}`)
console.log(`browser   : ${findBrowser()}`)

const fgBefore = readForeground()
console.log(`foreground: before = ${describeNode(fgBefore)}`)

const t0 = Date.now()
let res
try {
  res = await captureWeb({ url: fx.url, width: 1440, height: 900, waitMs: 900 })
} catch (e) {
  console.log(`CAPTURE FAILED: ${e.message}`)
  await fx.close()
  process.exit(1)
}
const elapsed = Date.now() - t0

const file = path.join(outDir, 'web-fixture.png')
writeFileSync(file, res.buffer)
const d = describePng(res.buffer, file)

const fgAfter = readForeground()
const verdict = judgeForeground(fgBefore, fgAfter, [process.pid])

console.log(`page.title: ${res.page.title}`)
console.log(`page.view : ${res.page.w}x${res.page.h}`)
console.log(`png       : ${d.file}`)
console.log(`size      : ${d.width}x${d.height}  ${d.bytes} B  sha256_16=${d.sha256_16}`)
console.log(`elapsed   : ${elapsed}ms`)
console.log(`foreground: after  = ${describeNode(fgAfter)}`)
console.log(`verdict   : stole=${verdict.stole} attributable=${verdict.attributable} changedByOthers=${verdict.changedByOthers}`)
if (res.logs.length) console.log(`console   : ${res.logs.slice(0, 5).join(' | ')}`)

await fx.close()
