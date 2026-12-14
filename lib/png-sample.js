/**
 * PNG 像素采样 —— 判断一张图是不是「空帧」（白屏 / 纯色 / 骨架还没长出来）。
 *
 * 为什么自己解码而不是装图像库：插件要能在任何装了 DSH 的机器上跑，
 * sharp / canvas 都得编译原生依赖。而 PNG 的像素数据就是 deflate 压缩的扫描线，
 * Node 自带 zlib，解开 + 反滤波（filter 0~4）总共不到一百行，零依赖。
 *
 * 为什么需要这个：抓图最容易骗人的失败模式不是报错，是「成功返回一张白图」。
 * Electron 在某些姿态下 capturePage 会给出空 buffer（那是 0 字节，好判），
 * 但 Qt 抓图、以及页面还没渲染完就下手，都会给出一张尺寸正常、内容全白或
 * 几乎纯色的图。这种图字节数不为 0，光看大小判不出来。
 *
 * 采样而不是全量：一张 2560x1440 的图有 370 万像素，全扫一遍没必要。
 * 按步长跳着取（默认最多 2 万个像素），统计量足够稳定，耗时在毫秒级。
 */

import { inflateSync } from 'node:zlib'

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** 每种 colorType 的通道数 */
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }

/** 读 IHDR 与 IDAT 块。 */
function parseChunks(buf) {
  if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('not a PNG')
  }
  let width = 0
  let height = 0
  let bitDepth = 8
  let colorType = 6
  let interlace = 0
  const idat = []
  let off = 8

  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off)
    const type = buf.toString('ascii', off + 4, off + 8)
    const dataStart = off + 8
    const dataEnd = dataStart + len
    if (dataEnd > buf.length) break

    if (type === 'IHDR') {
      width = buf.readUInt32BE(dataStart)
      height = buf.readUInt32BE(dataStart + 4)
      bitDepth = buf[dataStart + 8]
      colorType = buf[dataStart + 9]
      interlace = buf[dataStart + 12]
    } else if (type === 'IDAT') {
      idat.push(buf.subarray(dataStart, dataEnd))
    } else if (type === 'IEND') {
      break
    }
    off = dataEnd + 4 // 跳过 CRC
  }
  return { width, height, bitDepth, colorType, interlace, idat: Buffer.concat(idat) }
}

function paeth(a, b, c) {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  if (pb <= pc) return b
  return c
}

/**
 * 反滤波，返回未压缩的原始扫描线数据。
 *
 * 五种 filter 是 PNG 规范定的，每条扫描线第一个字节是类型，后面才是像素：
 *   0 None / 1 Sub / 2 Up / 3 Average / 4 Paeth
 * 少做一步后续全是花屏，但「花屏」在统计上仍可判空（颜色会爆炸式增多），
 * 所以这里追求正确而非极限速度。
 */
function unfilter(raw, width, height, channels) {
  const stride = width * channels
  const out = Buffer.alloc(stride * height)
  let pos = 0
  for (let y = 0; y < height; y++) {
    const filter = raw[pos]
    pos++
    const rowStart = y * stride
    const prevStart = (y - 1) * stride
    for (let x = 0; x < stride; x++) {
      const rawByte = raw[pos + x]
      const left = x >= channels ? out[rowStart + x - channels] : 0
      const up = y > 0 ? out[prevStart + x] : 0
      const upLeft = (y > 0 && x >= channels) ? out[prevStart + x - channels] : 0
      let val
      switch (filter) {
        case 0: val = rawByte; break
        case 1: val = rawByte + left; break
        case 2: val = rawByte + up; break
        case 3: val = rawByte + ((left + up) >> 1); break
        case 4: val = rawByte + paeth(left, up, upLeft); break
        default: val = rawByte // 未知 filter：按 None 处理，统计仍可用
      }
      out[rowStart + x] = val & 0xff
    }
    pos += stride
  }
  return out
}

/**
 * 采样一张 PNG，给出判断空帧要用的统计量。
 *
 * @param {Buffer} buf PNG 字节
 * @param {object} [opts]
 * @param {number} [opts.maxSamples] 最多看多少个像素（默认 20000）
 * @returns {{
 *   ok: boolean, width: number, height: number,
 *   sampled: number, distinctColors: number,
 *   nonWhiteRatio: number, dominantRatio: number, meanLuma: number,
 *   corners?: object,
 *   error?: string
 * }}
 */
export function samplePng(buf, opts = {}) {
  const maxSamples = Math.max(200, opts.maxSamples || 20000)
  const fail = (error) => ({
    ok: false, width: 0, height: 0, sampled: 0, distinctColors: 0,
    nonWhiteRatio: 0, dominantRatio: 1, meanLuma: 255, error,
  })

  try {
    const { width, height, bitDepth, colorType, interlace, idat } = parseChunks(buf)
    if (!width || !height) return fail('IHDR carries no size')
    if (bitDepth !== 8) return fail(`unsupported bit depth ${bitDepth} (only 8-bit is sampled)`)
    if (interlace) return fail('interlaced PNG is not sampled')
    const channels = CHANNELS[colorType]
    if (!channels) return fail(`unsupported colour type ${colorType}`)
    if (colorType === 3) return fail('palette PNG is not sampled')

    const raw = inflateSync(idat)
    const pixels = unfilter(raw, width, height, channels)

    // 四角覆盖率 —— 用来抓「画面只占了画布一部分」这种失败。
    //
    // 为什么需要它：画布尺寸写成物理像素（960x630）而 PrintWindow 只画逻辑像素
    // （640x420）时，图右下是一整块纯白，但整图统计仍然「有内容」：distinctColors
    // 正常、非白比例也有 40% 以上，judgeEmpty 判不出来。这不是空帧，是装错框。
    // 量四个角有没有被画到，才能把这种错和「真的画了一片白底界面」分开 ——
    // 判据是右下角必须有内容，因为窗口边框一定在那里。
    function covered(x0, y0, x1, y1) {
      let seen = 0
      let ink = 0
      const strideX = Math.max(1, Math.floor((x1 - x0) / 24))
      const strideY = Math.max(1, Math.floor((y1 - y0) / 24))
      for (let y = y0; y < y1; y += strideY) {
        for (let x = x0; x < x1; x += strideX) {
          const p = (y * width + x) * channels
          if (p + 2 >= pixels.length) continue
          const r = pixels[p]
          const g = channels >= 3 ? pixels[p + 1] : r
          const b = channels >= 3 ? pixels[p + 2] : r
          const a = channels === 4 ? pixels[p + 3] : channels === 2 ? pixels[p + 1] : 255
          seen++
          // 透明也算没画：opacity(0) 的窗口通透区视觉上就是空白
          if (a !== 0 && !(r > 248 && g > 248 && b > 248)) ink++
        }
      }
      return seen ? ink / seen : 0
    }

    const cw = Math.max(1, Math.floor(width / 4))
    const chh = Math.max(1, Math.floor(height / 4))
    const corners = {
      topLeft: covered(0, 0, cw, chh),
      topRight: covered(width - cw, 0, width, chh),
      bottomLeft: covered(0, height - chh, cw, height),
      bottomRight: covered(width - cw, height - chh, width, height),
    }

    // 跳着采样：像素总数除以预算，得到步长；至少 1
    const total = width * height
    const step = Math.max(1, Math.floor(total / maxSamples))
    const colors = new Set()
    let sampled = 0
    let nonWhite = 0
    let lumaSum = 0
    const counts = new Map()

    for (let i = 0; i < total; i += step) {
      const p = i * channels
      const r = pixels[p]
      const g = channels >= 3 ? pixels[p + 1] : r
      const b = channels >= 3 ? pixels[p + 2] : r
      const a = channels === 4 ? pixels[p + 3] : channels === 2 ? pixels[p + 1] : 255
      // 透明像素按白算：opacity(0) 抓到的窗口若真没画东西，通透区在视觉上就是白
      const rr = a === 0 ? 255 : r
      const gg = a === 0 ? 255 : g
      const bb = a === 0 ? 255 : b
      sampled++
      lumaSum += (rr * 299 + gg * 587 + bb * 114) / 1000
      if (!(rr > 248 && gg > 248 && bb > 248)) nonWhite++
      // 颜色量化到 5 位一档，避免抗锯齿把「同一个底色」算成上万种
      const key = ((rr >> 3) << 10) | ((gg >> 3) << 5) | (bb >> 3)
      colors.add(key)
      counts.set(key, (counts.get(key) || 0) + 1)
    }

    let top = 0
    for (const c of counts.values()) if (c > top) top = c

    return {
      ok: true,
      width,
      height,
      sampled,
      distinctColors: colors.size,
      nonWhiteRatio: sampled ? nonWhite / sampled : 0,
      dominantRatio: sampled ? top / sampled : 1,
      meanLuma: sampled ? Math.round(lumaSum / sampled) : 255,
      corners,
    }
  } catch (e) {
    return fail(String(e.message || e))
  }
}

/**
 * 这张图算不算空。
 *
 * 判据不是「像不像白纸」，而是「有没有结构」：
 *   - distinctColors 太少 → 一两个色块铺满，页面没长出来
 *   - dominantRatio 太高 → 单一颜色占比压倒性，同上
 *   - nonWhiteRatio 太低 → 几乎全白
 *   - 均为空 → 视为有内容
 *
 * 三项里任意两项成立就判空。只靠一项会误伤真实的极简页面
 * （纯白背景 + 一行黑字，distinctColors 天然很少，但 dominantRatio 有黑字压下来）。
 *
 * @param {object} stats samplePng 的返回
 * @returns {{empty: boolean, reasons: string[]}}
 */
export function judgeEmpty(stats) {
  const reasons = []
  if (!stats || !stats.ok) return { empty: false, reasons: ['could not sample pixels'] }
  if (stats.sampled < 50) return { empty: false, reasons: ['too few sampled pixels to judge'] }

  const fewColors = stats.distinctColors <= 3
  const oneColor = stats.dominantRatio >= 0.995
  const allWhite = stats.nonWhiteRatio <= 0.002

  if (fewColors) reasons.push(`${stats.distinctColors} distinct colours`)
  if (oneColor) reasons.push(`${(stats.dominantRatio * 100).toFixed(1)}% is a single colour`)
  if (allWhite) reasons.push(`${((1 - stats.nonWhiteRatio) * 100).toFixed(1)}% is white`)

  const votes = [fewColors, oneColor, allWhite].filter(Boolean).length
  return { empty: votes >= 2, reasons }
}

/**
 * 画面有没有填满画布 —— 抓「画布口径写错」这种失败。
 *
 * 与 judgeEmpty 是两类问题：
 *   judgeEmpty 问「窗口有没有画东西」
 *   这个问「画的东西有没有铺满给它的画布」
 *
 * 实测的错法：画布用物理矩形 960x630，PrintWindow 只画逻辑像素 640x420，
 * 于是右下四分之一是纯白。整图 statistics 一切正常（distinctColors 1766、
 * 非白 40%+），judgeEmpty 说「有内容」，看不出框错了。
 *
 * 判据用右下角：Windows 窗口有边框，右下角一定落在边框上，那里必然是深色。
 * 右下角几乎没有墨 → 画面没到那里 → 画布比内容大。
 *
 * @param {object} stats samplePng 的返回
 * @param {number} [opts.minInk] 右下角最低墨量，默认 0.02（2%）
 * @returns {{mismatch: boolean, reasons: string[]}}
 */
export function judgeCanvasFill(stats, opts = {}) {
  const minInk = opts.minInk === undefined ? 0.02 : opts.minInk
  if (!stats || !stats.ok || !stats.corners) {
    return { mismatch: false, reasons: ['no corner data to judge'] }
  }
  const reasons = []
  const br = stats.corners.bottomRight
  const tr = stats.corners.topRight
  if (br < minInk) reasons.push(`bottom-right corner is ${(br * 100).toFixed(1)}% ink`)
  if (tr < minInk) reasons.push(`top-right corner is ${(tr * 100).toFixed(1)}% ink`)
  return { mismatch: reasons.length > 0, reasons }
}
