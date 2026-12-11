// 空帧检测的单元测试：解码要正确，判空要准，不能误伤真实页面。
import assert from 'node:assert/strict'
import { deflateSync } from 'node:zlib'
import { samplePng, judgeEmpty } from '../lib/png-sample.js'

// ---- 造一张 PNG（8 位 RGBA，filter 0），用来喂给解码器 ----
function crc32(buf) {
  let c
  const table = []
  for (let n = 0; n < 256; n++) {
    c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i++) crc = table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, crc])
}

/** pixelAt(x,y) 返回 [r,g,b,a] */
function makePng(width, height, pixelAt) {
  const raw = Buffer.alloc((width * 4 + 1) * height)
  let p = 0
  for (let y = 0; y < height; y++) {
    raw[p++] = 0 // filter None
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = pixelAt(x, y)
      raw[p++] = r; raw[p++] = g; raw[p++] = b; raw[p++] = a
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8   // bit depth
  ihdr[9] = 6   // colour type RGBA
  ihdr[10] = 0  // compression
  ihdr[11] = 0  // filter
  ihdr[12] = 0  // interlace
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

const results = []
function check(name, fn) {
  try { fn(); results.push(['ok  ', name]) } catch (e) { results.push(['FAIL', `${name}: ${e.message}`]) }
}

// ---- 解码正确性 ----
check('纯白图：采样出的就是白', () => {
  const png = makePng(120, 80, () => [255, 255, 255, 255])
  const s = samplePng(png)
  assert.equal(s.ok, true)
  assert.equal(s.width, 120)
  assert.equal(s.height, 80)
  assert.equal(s.meanLuma, 255)
  assert.equal(s.nonWhiteRatio, 0)
  assert.equal(s.dominantRatio, 1)
})

check('左黑右白图：非白比例约一半', () => {
  const png = makePng(200, 100, (x) => (x < 100 ? [0, 0, 0, 255] : [255, 255, 255, 255]))
  const s = samplePng(png, { maxSamples: 100000 })
  assert.equal(s.ok, true)
  assert.ok(Math.abs(s.nonWhiteRatio - 0.5) < 0.02, `nonWhiteRatio=${s.nonWhiteRatio}`)
  assert.equal(s.distinctColors, 2) // 量化后黑与白各一档
})

check('四个象限四色：distinctColors 是 4', () => {
  const png = makePng(100, 100, (x, y) => {
    if (x < 50 && y < 50) return [255, 0, 0, 255]
    if (x >= 50 && y < 50) return [0, 255, 0, 255]
    if (x < 50 && y >= 50) return [0, 0, 255, 255]
    return [0, 0, 0, 255]
  })
  const s = samplePng(png, { maxSamples: 100000 })
  assert.equal(s.distinctColors, 4)
  assert.equal(s.dominantRatio, 0.25)
})

check('全透明图按白算（opacity(0) 那种）', () => {
  const png = makePng(80, 60, () => [0, 0, 0, 0])
  const s = samplePng(png)
  assert.equal(s.nonWhiteRatio, 0)
  assert.equal(s.meanLuma, 255)
})

// filter 1-4 必须也能解
check('filter Sub（1）解码正确', () => {
  const w = 64, h = 16
  const raw = Buffer.alloc((w * 4 + 1) * h)
  let p = 0
  for (let y = 0; y < h; y++) {
    raw[p++] = 1
    for (let x = 0; x < w; x++) {
      // Sub 的原始字节就是「当前 - 左」的差
      raw[p++] = 0; raw[p++] = 0; raw[p++] = 0; raw[p++] = 0
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8; ihdr[9] = 6
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ])
  const s = samplePng(png)
  assert.equal(s.ok, true)
  assert.equal(s.nonWhiteRatio, 0) // 全 0 alpha=0 → 按白
})

// ---- 判空 ----
check('纯白图判空', () => {
  const s = samplePng(makePng(120, 80, () => [255, 255, 255, 255]))
  const j = judgeEmpty(s)
  assert.equal(j.empty, true)
  assert.ok(j.reasons.length >= 2, j.reasons.join('; '))
})

check('纯单色（非白）也判空', () => {
  const s = samplePng(makePng(100, 100, () => [30, 41, 59, 255]))
  const j = judgeEmpty(s)
  assert.equal(j.empty, true, j.reasons.join('; '))
})

check('真实页面那种图不判空', () => {
  // 白底 + 一些深色块和一些彩色块，模拟有内容的页面
  const s = samplePng(makePng(400, 300, (x, y) => {
    if (x > 40 && x < 360 && y > 40 && y < 90) return [17, 24, 39, 255]
    if (x > 40 && x < 200 && y > 120 && y < 260) return [59, 130, 246, 255]
    if (x > 220 && x < 360 && y > 120 && y < 260) return [16, 185, 129, 255]
    return [255, 255, 255, 255]
  }), { maxSamples: 100000 })
  const j = judgeEmpty(s)
  assert.equal(j.empty, false, j.reasons.join('; '))
})

check('白底一行黑字（极简页面）不判空', () => {
  const s = samplePng(makePng(600, 200, (x, y) => {
    // 一条 6px 高的黑线，占 3%
    if (y > 90 && y < 96 && x > 20 && x < 580) return [0, 0, 0, 255]
    return [255, 255, 255, 255]
  }), { maxSamples: 100000 })
  const j = judgeEmpty(s)
  assert.equal(j.empty, false, `不该判空：${j.reasons.join('; ')}`)
})

check('采样不出来时不判空（宁可放过，不误杀）', () => {
  const j = judgeEmpty({ ok: false, error: 'boom' })
  assert.equal(j.empty, false)
})

check('非 PNG 输入不抛，返回 ok:false', () => {
  const s = samplePng(Buffer.from('not a png at all'))
  assert.equal(s.ok, false)
  assert.ok(s.error)
})

// ---- 输出 ----
let fail = 0
for (const [tag, line] of results) {
  console.log(`  ${tag} ${line}`)
  if (tag === 'FAIL') fail++
}
console.log(`\nPASS ${results.length - fail} / FAIL ${fail}`)
process.exit(fail === 0 ? 0 : 1)
