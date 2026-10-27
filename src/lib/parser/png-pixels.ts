import pako from 'pako'
import type { PngChunkLike } from './png-parser'

/*
 * 只为 LSB 隐写服务的 PNG 像素编解码,范围刻意收窄到 8-bit RGBA 非隔行 —— NAI 与 A1111
 * stealth 插件出图唯一使用的布局。
 *
 * 为什么不用 canvas:预乘 alpha 会让半透明像素的 RGB 取整漂移,色彩管理可能改色并丢掉 iCCP,
 * 而且 Vitest 的 node 环境没有 canvas —— 改像素的路径就成了一段测不到的代码。
 * 纯 JS 解 → 改 LSB → 按每行**原滤波类型**重新滤波 → 压缩,除被改的位以外逐字节不变。
 */

export interface Rgba8Image {
  width: number
  height: number
  /** 行优先 RGBA,长度 width * height * 4 */
  pixels: Uint8Array
  /** 每行原来的滤波类型,重编码时沿用,压缩率才不会因为改了几个位而大幅变化 */
  filters: Uint8Array
}

const BPP = 4

function readU32(data: Uint8Array, offset: number): number {
  return ((data[offset] << 24) | (data[offset + 1] << 16) | (data[offset + 2] << 8) | data[offset + 3]) >>> 0
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  return pb <= pc ? b : c
}

/** 不是 8-bit RGBA 非隔行(或数据损坏)时返回 null,调用方据此决定退路 */
export function decodeRgba8(chunks: PngChunkLike[]): Rgba8Image | null {
  const ihdr = chunks.find(chunk => chunk.name === 'IHDR')
  if (!ihdr || ihdr.data.length < 13) return null
  const width = readU32(ihdr.data, 0)
  const height = readU32(ihdr.data, 4)
  const bitDepth = ihdr.data[8]
  const colorType = ihdr.data[9]
  const interlace = ihdr.data[12]
  if (bitDepth !== 8 || colorType !== 6 || interlace !== 0 || width === 0 || height === 0) return null

  const idats = chunks.filter(chunk => chunk.name === 'IDAT')
  const total = idats.reduce((sum, chunk) => sum + chunk.data.length, 0)
  const compressed = new Uint8Array(total)
  let offset = 0
  for (const chunk of idats) {
    compressed.set(chunk.data, offset)
    offset += chunk.data.length
  }

  let raw: Uint8Array
  try {
    raw = pako.inflate(compressed)
  } catch {
    return null
  }

  const stride = width * BPP
  if (raw.length < height * (stride + 1)) return null

  const pixels = new Uint8Array(height * stride)
  const filters = new Uint8Array(height)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]
    if (filter > 4) return null
    filters[y] = filter
    const src = y * (stride + 1) + 1
    const row = y * stride
    const prev = row - stride
    for (let x = 0; x < stride; x++) {
      const a = x >= BPP ? pixels[row + x - BPP] : 0
      const b = y > 0 ? pixels[prev + x] : 0
      const c = x >= BPP && y > 0 ? pixels[prev + x - BPP] : 0
      let predictor = 0
      if (filter === 1) predictor = a
      else if (filter === 2) predictor = b
      else if (filter === 3) predictor = (a + b) >> 1
      else if (filter === 4) predictor = paeth(a, b, c)
      pixels[row + x] = (raw[src + x] + predictor) & 0xff
    }
  }

  return { width, height, pixels, filters }
}

/**
 * 用改过的像素替换 IDAT。全部 IDAT 合成一个,放在原第一个 IDAT 的位置;其余 chunk 原样保留。
 * 返回新数组,不改入参。
 */
export function encodeRgba8(chunks: PngChunkLike[], image: Rgba8Image): PngChunkLike[] {
  const { width, height, pixels, filters } = image
  const stride = width * BPP
  const raw = new Uint8Array(height * (stride + 1))

  for (let y = 0; y < height; y++) {
    const filter = filters[y]
    const dst = y * (stride + 1)
    raw[dst] = filter
    const row = y * stride
    const prev = row - stride
    for (let x = 0; x < stride; x++) {
      const a = x >= BPP ? pixels[row + x - BPP] : 0
      const b = y > 0 ? pixels[prev + x] : 0
      const c = x >= BPP && y > 0 ? pixels[prev + x - BPP] : 0
      let predictor = 0
      if (filter === 1) predictor = a
      else if (filter === 2) predictor = b
      else if (filter === 3) predictor = (a + b) >> 1
      else if (filter === 4) predictor = paeth(a, b, c)
      raw[dst + 1 + x] = (pixels[row + x] - predictor) & 0xff
    }
  }

  const idat: PngChunkLike = { name: 'IDAT', data: pako.deflate(raw) }
  const out: PngChunkLike[] = []
  let placed = false
  for (const chunk of chunks) {
    if (chunk.name !== 'IDAT') {
      out.push(chunk)
      continue
    }
    if (!placed) {
      out.push(idat)
      placed = true
    }
  }
  return out
}
