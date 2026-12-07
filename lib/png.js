/**
 * PNG 读数 —— 只读文件头里的 IHDR，不解码像素。
 *
 * 为什么不用图像库：插件要能在任何一台装上 DSH 的机器上跑，装图像库意味着
 * 多一层原生依赖（sharp / canvas 都得编译）。截图本来就只关心三个数：
 * 宽、高、字节数。PNG 规范把宽高固定写在 IHDR 里（偏移 16/20，大端 32 位），
 * 读 24 个字节就够，零依赖。
 */

import { createHash } from 'node:crypto'

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** 文件是不是 PNG（前 8 字节签名）。 */
export function isPng(buf) {
  return buf.length >= 24 && buf.subarray(0, 8).equals(PNG_SIGNATURE)
}

/**
 * 从 PNG 字节里取宽高。
 *
 * @param {Buffer} buf
 * @returns {{width: number, height: number}} 宽高；不是 PNG 时抛错而不是猜数
 */
export function pngSize(buf) {
  if (!isPng(buf)) throw new Error('not a PNG (bad signature or shorter than 24 bytes)')
  const width = buf.readUInt32BE(16)
  const height = buf.readUInt32BE(20)
  if (width <= 0 || height <= 0) throw new Error(`PNG IHDR carries an impossible size ${width}x${height}`)
  return { width, height }
}

/** sha256 前 16 位十六进制 —— 逐版比对截图的短指纹。 */
export function shortSha(buf) {
  return createHash('sha256').update(buf).digest('hex').slice(0, 16)
}

/**
 * 一张图的全套读数。三类目标共用同一种返回形状，调用方不必按路线分支。
 *
 * @param {Buffer} buf PNG 字节
 * @param {string} file 落盘路径
 * @returns {{file: string, width: number, height: number, bytes: number, sha256_16: string}}
 */
export function describePng(buf, file) {
  const { width, height } = pngSize(buf)
  return { file, width, height, bytes: buf.length, sha256_16: shortSha(buf) }
}
