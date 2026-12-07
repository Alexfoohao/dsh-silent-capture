// Qt 路线实跑：目标应用自带抓图参数 → 挪屏外 → 出图 → 三样都还原。
// 目标路径用环境变量给，脚本里不留任何具体项目路径。
import path from 'node:path'
import { readFileSync } from 'node:fs'
import { captureQt } from '../lib/qt.js'
import { describePng } from '../lib/png.js'
import { readForeground, judgeForeground, describeNode } from '../lib/foreground.js'

const exe = process.env.DSH_SILENT_CAPTURE_QT_EXE
if (!exe) {
  console.error('set DSH_SILENT_CAPTURE_QT_EXE=<qt app exe> (optional: DSH_SILENT_CAPTURE_QT_CWD / QT_ENV_PATH / QT_REG_KEY)')
  process.exit(2)
}

const outDir = path.join(process.env.TEMP, 'sc-qt-module-' + Date.now())

const fgBefore = readForeground()
console.log(`foreground: before = ${describeNode(fgBefore)}`)

const res = await captureQt({
  executablePath: exe,
  grabArgs: `${process.env.QT_GRAB_ARGS || '--grab-no-focus'} --grab-prefix ${outDir}\\qt-`,
  workDir: process.env.DSH_SILENT_CAPTURE_QT_CWD,
  outDir,
  tag: 'qt',
  envPath: process.env.QT_ENV_PATH,
  registryKey: process.env.QT_REG_KEY,
  registryValue: 'dark',
  timeoutMs: 60000,
})

const fgAfter = readForeground()
const verdict = judgeForeground(fgBefore, fgAfter, [process.pid])

console.log(`ok        : ${res.ok}`)
console.log(`moved     : ${JSON.stringify(res.moved)}`)
console.log(`restored  : move=${res.restoredMove} registry=${res.registry?.restored}`)
console.log(`registry  : ${res.registry?.name} before=${res.registry?.before} (${res.registry?.kind}) restored=${res.registry?.restored}`)
console.log(`samples   : ${res.samples}  elapsed=${res.elapsedMs}ms  targetExit=${res.exitCode}`)
console.log(`stole     : ${res.stoleForeground}  restoredFg=${res.restoredForeground}`)
if (res.notes?.length) console.log(`notes     : ${res.notes.join(' | ')}`)

for (const im of res.images || []) {
  const buf = readFileSync(im.file)
  const d = describePng(buf, im.file)
  console.log(`png       : ${d.file}`)
  console.log(`size      : ${d.width}x${d.height}  ${d.bytes} B  sha256_16=${d.sha256_16}`)
}

console.log(`foreground: after  = ${describeNode(fgAfter)}`)
console.log(`verdict   : stole=${verdict.stole} attributable=${verdict.attributable} changedByOthers=${verdict.changedByOthers}`)
