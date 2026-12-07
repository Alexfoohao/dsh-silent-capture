// Electron 路线实跑：起隐藏窗口的 fixture → hook 注入 → capturePage → 落盘。
import { writeFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { captureElectron, findElectron } from '../lib/electron.js'
import { describePng } from '../lib/png.js'
import { readForeground, judgeForeground, describeNode } from '../lib/foreground.js'

const HERE = import.meta.dirname
const outDir = path.resolve(HERE, '..', '.runs')
mkdirSync(outDir, { recursive: true })

// electron.exe 只从环境变量取，脚本里不留任何具体机器路径
const exe = process.env.DSH_SILENT_CAPTURE_ELECTRON
if (!exe) {
  console.error('set DSH_SILENT_CAPTURE_ELECTRON=<path to electron.exe>')
  process.exit(2)
}
const appEntry = path.join(HERE, 'fixture-electron', 'main.cjs')

console.log(`electron  : ${exe}`)
console.log(`app entry : ${appEntry}`)
console.log(`hook      : ${findElectron() || '(env)'}`)

const fgBefore = readForeground()
console.log(`foreground: before = ${describeNode(fgBefore)}`)

let res
try {
  res = await captureElectron({
    executablePath: exe,
    appArgs: [appEntry],
    cwd: path.join(HERE, 'fixture-electron'),
    waitMs: 20000,
    settleMs: 1500,
  })
} catch (e) {
  console.log(`CAPTURE FAILED: ${e.message}`)
  process.exit(1)
}

const file = path.join(outDir, 'electron-fixture.png')
writeFileSync(file, res.buffer)
const d = describePng(res.buffer, file)

const fgAfter = readForeground()
const verdict = judgeForeground(fgBefore, fgAfter, [process.pid])

console.log(`page.title: ${res.title}`)
console.log(`page.url  : ${res.url}`)
console.log(`png       : ${d.file}`)
console.log(`size      : ${d.width}x${d.height}  ${d.bytes} B  sha256_16=${d.sha256_16}`)
console.log(`window    : visible=${res.windowState.visible} focused=${res.windowState.focused} size=${res.windowState.size}`)
console.log(`electron  : v${res.electron}`)
console.log(`elapsed   : ${res.elapsedMs}ms`)
console.log(`foreground: after  = ${describeNode(fgAfter)}`)
console.log(`verdict   : stole=${verdict.stole} attributable=${verdict.attributable} changedByOthers=${verdict.changedByOthers}`)
