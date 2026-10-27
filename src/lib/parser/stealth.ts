import pako from 'pako'
import type { ParseReport } from '@/types'
import type { PngChunkLike } from './png-parser'
import { decodeRgba8 } from './png-pixels'

/*
 * LSB 隐写的唯一实现。读侧、编辑器写侧、清除工具、查看器全部走这里 —— 魔数表或位序
 * 只要有两份,就会出现「查看器说没有隐写、清除工具也没抹、文件里其实还在」的错位。
 *
 * 位流格式(NAI 与 A1111 stealth-pnginfo 插件相同):
 *   15 字节魔数 + 32 位大端「载荷位长」+ 载荷
 * 按**列优先**取位:x 外层、y 内层。alpha 模式每像素 1 位(A 的最低位),
 * RGB 模式每像素 3 位(依次 R、G、B 的最低位),位流跨像素连续。
 * `*comp` 魔数的载荷是 gzip,`*info` 是裸 UTF-8。
 *
 * 一条非显然的事实:NAI 原生 PNG **同时**带文本块和 alpha 隐写,两份内容相同。
 * 只换文本块的写回 / 只删文本块的清除,都会把原始元数据原封不动留在 alpha 里。
 */

export type StealthChannel = 'alpha' | 'rgb'

/** 接受 canvas 的 Uint8ClampedArray,也接受纯 JS 解码的 Uint8Array */
type PixelBuffer = Uint8Array | Uint8ClampedArray

export interface StealthHit {
  channel: StealthChannel
  compressed: boolean
  /** 头里声明的载荷位数 */
  bitLength: number
  /** 声明长度越界时为 null —— 魔数对上了,所以仍算「有隐写」 */
  payload: Uint8Array | null
}

/** 解开后的载荷。NAI 是 JSON 外壳,A1111 插件是 parameters 纯文本 */
export type StealthContent =
  | { kind: 'nai-json'; json: Record<string, unknown> }
  | { kind: 'text'; text: string }

const MAGIC_LENGTH = 15
const HEADER_BITS = MAGIC_LENGTH * 8 + 32

const MAGICS: Record<string, { channel: StealthChannel; compressed: boolean }> = {
  stealth_pngcomp: { channel: 'alpha', compressed: true },
  stealth_pnginfo: { channel: 'alpha', compressed: false },
  stealth_rgbcomp: { channel: 'rgb', compressed: true },
  stealth_rgbinfo: { channel: 'rgb', compressed: false },
}

function magicFor(channel: StealthChannel, compressed: boolean): string {
  return Object.entries(MAGICS).find(([, spec]) => spec.channel === channel && spec.compressed === compressed)![0]
}

function capacity(width: number, height: number, channel: StealthChannel): number {
  return width * height * (channel === 'alpha' ? 1 : 3)
}

/** 第 i 个位落在像素缓冲区的哪个字节上 */
function bitOffset(i: number, width: number, height: number, channel: StealthChannel): number {
  if (channel === 'alpha') {
    const x = Math.floor(i / height)
    const y = i - x * height
    return (y * width + x) * 4 + 3
  }
  const pixel = Math.floor(i / 3)
  const x = Math.floor(pixel / height)
  const y = pixel - x * height
  return (y * width + x) * 4 + (i - pixel * 3)
}

function readBytes(
  pixels: PixelBuffer, width: number, height: number, channel: StealthChannel,
  startBit: number, count: number
): Uint8Array {
  const out = new Uint8Array(count)
  for (let n = 0; n < count; n++) {
    let byte = 0
    for (let b = 0; b < 8; b++) {
      byte = (byte << 1) | (pixels[bitOffset(startBit + n * 8 + b, width, height, channel)] & 1)
    }
    out[n] = byte
  }
  return out
}

/** 依次试 alpha 与 RGB 两种模式的魔数。都没对上返回 null */
export function detectStealth(pixels: PixelBuffer, width: number, height: number): StealthHit | null {
  for (const channel of ['alpha', 'rgb'] as const) {
    const cap = capacity(width, height, channel)
    if (cap < HEADER_BITS) continue

    const magic = String.fromCharCode(...readBytes(pixels, width, height, channel, 0, MAGIC_LENGTH))
    const spec = MAGICS[magic]
    if (!spec || spec.channel !== channel) continue

    const lengthBytes = readBytes(pixels, width, height, channel, MAGIC_LENGTH * 8, 4)
    const bitLength = new DataView(lengthBytes.buffer).getUint32(0, false)
    /*
     * 位长按规范是 8 的倍数,现实里见过不对齐的。向上取整读,不对齐由调用方报出来 ——
     * 旧实现读小数个字节,越界的位静默贡献 0,末字节被写坏,对外表现成「没有元数据」。
     */
    const fits = bitLength > 0 && HEADER_BITS + Math.ceil(bitLength / 8) * 8 <= cap
    return {
      channel,
      compressed: spec.compressed,
      bitLength,
      payload: fits ? readBytes(pixels, width, height, channel, HEADER_BITS, Math.ceil(bitLength / 8)) : null,
    }
  }
  return null
}

/**
 * 整条通道的最低位置 1。不只抹声明长度那一段 —— 头若被写坏,声明长度本身就不可信。
 * alpha 模式下 NAI 原图的 alpha 只有 254/255,抹完全是 255,肉眼无差别。
 */
export function wipeStealth(pixels: PixelBuffer, channel: StealthChannel): void {
  for (let i = 0; i < pixels.length; i += 4) {
    if (channel === 'alpha') {
      pixels[i + 3] |= 1
    } else {
      pixels[i] |= 1
      pixels[i + 1] |= 1
      pixels[i + 2] |= 1
    }
  }
}

/** 先整条通道抹干净再写 —— 新载荷比旧的短时,旧载荷的尾巴不能留在后面 */
export function writeStealth(
  pixels: PixelBuffer, width: number, height: number,
  channel: StealthChannel, compressed: boolean, payload: Uint8Array
): void {
  const bitLength = payload.length * 8
  if (HEADER_BITS + bitLength > capacity(width, height, channel)) {
    throw new Error('Stealth payload does not fit in the image')
  }
  wipeStealth(pixels, channel)

  const header = new Uint8Array(MAGIC_LENGTH + 4)
  const magic = magicFor(channel, compressed)
  for (let i = 0; i < MAGIC_LENGTH; i++) header[i] = magic.charCodeAt(i)
  new DataView(header.buffer).setUint32(MAGIC_LENGTH, bitLength, false)

  let bit = 0
  for (const bytes of [header, payload]) {
    for (const byte of bytes) {
      for (let b = 7; b >= 0; b--) {
        const offset = bitOffset(bit++, width, height, channel)
        pixels[offset] = (pixels[offset] & 0xfe) | ((byte >> b) & 1)
      }
    }
  }
}

/** 载荷 → 内容。gzip 解不开或空返回 null(魔数对上了,所以调用方该报「读坏了」而不是「没有」) */
export function decodeStealthPayload(hit: StealthHit): StealthContent | null {
  if (!hit.payload) return null
  let bytes: Uint8Array
  try {
    bytes = hit.compressed ? pako.ungzip(hit.payload) : hit.payload
  } catch {
    return null
  }
  const text = new TextDecoder('utf-8').decode(bytes).replace(/\0+$/, '')
  if (!text) return null
  try {
    const parsed: unknown = JSON.parse(text)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { kind: 'nai-json', json: parsed as Record<string, unknown> }
    }
  } catch {
    // 不是 JSON:A1111 插件写的是 parameters 纯文本
  }
  return { kind: 'text', text }
}

export function encodeStealthPayload(content: StealthContent, compressed: boolean): Uint8Array {
  const text = content.kind === 'nai-json' ? JSON.stringify(content.json) : content.text
  const bytes = new TextEncoder().encode(text)
  return compressed ? pako.gzip(bytes) : bytes
}

// ===== 两条取像素的路 =====

/**
 * 纯 JS 路:只适用 8-bit RGBA 非隔行。返回 `unsupported` 表示布局不支持 ——
 * 这时**不能**当作「没有隐写」,调用方要改走 canvas 路或拒绝。
 */
export function probeStealthInChunks(chunks: PngChunkLike[]): StealthHit | null | 'unsupported' {
  const image = decodeRgba8(chunks)
  if (!image) return 'unsupported'
  return detectStealth(image.pixels, image.width, image.height)
}

/**
 * canvas 路:任意布局都能读(浏览器解码),只用于**读**,从不用来改写像素。
 * 魔数对上但解不开时经 `report` 报出来,而不是伪装成「没有元数据」。
 */
export async function readStealthFromImage(
  imageSrc: string,
  report?: ParseReport
): Promise<{ hit: StealthHit; content: StealthContent | null } | null> {
  const hit = await detectStealthFromImage(imageSrc)
  if (!hit) return null
  if (hit.bitLength % 8 !== 0) {
    report?.unconsumedKeys.push(`stealth:bit-length-unaligned:${hit.bitLength}`)
  }
  const content = decodeStealthPayload(hit)
  if (!content) report?.unconsumedKeys.push('stealth:decode-failed')
  return { hit, content }
}

export async function detectStealthFromImage(imageSrc: string): Promise<StealthHit | null> {
  const img = new Image()
  img.src = imageSrc
  try {
    await img.decode()
  } catch {
    return null
  }

  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d', { willReadFrequently: true, alpha: true })
  if (!ctx) return null
  canvas.width = img.width
  canvas.height = img.height
  ctx.drawImage(img, 0, 0)
  const imageData = ctx.getImageData(0, 0, img.width, img.height)
  return detectStealth(imageData.data, img.width, img.height)
}
