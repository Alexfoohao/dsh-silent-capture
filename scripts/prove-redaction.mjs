// 用磁盘上的真实代码走一遍 sidecar 组装：读一次真前台 → 判定 → 收窄 → 落盘。
// 目的：证明 sidecar 里不再出现窗口标题（真前台此刻是一个带文件名的文档窗口）。
import { readForeground, judgeForeground, foregroundReport } from '../lib/foreground.js'
import { redactForegroundSample, writeSidecar } from '../lib/evidence.js'
import { readFileSync, rmSync } from 'node:fs'
import path from 'node:path'

const before = readForeground()
const after = readForeground()
const verdict = judgeForeground(before, after, [process.pid])
const fg = foregroundReport(before, after, verdict, [process.pid])

const png = path.resolve(import.meta.dirname, '..', '.runs', 'redact-proof.png')
const p = writeSidecar(png, {
  route: 'proof',
  foreground: {
    before: redactForegroundSample(before),
    after: redactForegroundSample(after),
    verdict,
    ourPids: [process.pid],
  },
})

const raw = readFileSync(p, 'utf8')
const titles = [...raw.matchAll(/"title"\s*:\s*"([^"]*)"/g)].map((m) => m[1])

console.log('前台自检：', `${fg.before} -> ${fg.after}`)
console.log('结论：', fg.conclusion)
console.log('真实的原始标题（只在内存里，不落盘）：', JSON.stringify(after.title || '(空)'))
console.log('sidecar:', p)
console.log('sidecar 中 "title" 出现次数：', titles.length)
console.log('sidecar 中残留的标题值：', titles.length ? JSON.stringify(titles) : '(无)')
console.log('sidecar 里 foreground.before 的字段：', Object.keys(JSON.parse(raw).foreground.before).join(', '))
rmSync(p, { force: true })
console.log(titles.length === 0 ? 'PASS 标题未落盘' : 'FAIL 标题仍在盘上')
if (titles.length) process.exit(1)
