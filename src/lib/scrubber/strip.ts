import extract from 'png-chunks-extract'
import encode from 'png-chunks-encode'
import { sniffContainer } from '@/lib/parser/png-parser'
import type { PngChunkLike } from '@/lib/parser/png-parser'
import { extractKeyword, isTextLikeChunk } from '@/lib/parser/png-chunks'
import { decodeRgba8, encodeRgba8 } from '@/lib/parser/png-pixels'
import { detectStealth, detectStealthFromImage, wipeStealth } from '@/lib/parser/stealth'
import { VP8X_EXIF_FLAG, VP8X_XMP_FLAG, readRiffChunks, writeRiff } from '@/lib/parser/riff'

/*
 * 「全部清除」:字节级手术,只改元数据所在的块/段,像素数据原样不动(隐写除外)。
 *
 * 用**白名单**而不是黑名单:只留渲染必需的块,C2PA(caBX)、各家私有块、将来新出的
 * 元数据块默认就清掉。隐私工具宁可多清。
 */

export type ScrubbableContainer = 'png' | 'webp' | 'jpeg'

export type ScrubErrorCode =
  | 'unsupported-container'
  /** 文件结构坏了,读不出块表 */
  | 'corrupt'
  /** 像素里有隐写,但像素布局纯 JS 改不了 —— 绝不输出一张还带着隐写的图 */
  | 'stealth-unsupported-layout'
  /** 字段级清除只支持 SD / NAI 的 PNG */
  | 'unsupported-format'

export class ScrubError extends Error {
  constructor(public readonly code: ScrubErrorCode, message: string) {
    super(message)
    this.name = 'ScrubError'
  }
}

export type ScrubWarning = 'orientation-dropped'

export interface ScrubOutput {
  blob: Blob
  container: ScrubbableContainer
  /** 被删掉的块 / 段 / 字段,给结果列表看 */
  removed: string[]
  stealthWiped: boolean
  warnings: ScrubWarning[]
}

/** 只在 8-bit RGBA 之外的布局才用得上:浏览器解码后读 LSB。测试里注入替身 */
export type StealthProbe = (blob: Blob) => Promise<boolean>

export const canvasStealthProbe: StealthProbe = async blob => {
  const url = URL.createObjectURL(blob)
  try {
    return Boolean(await detectStealthFromImage(url))
  } finally {
    URL.revokeObjectURL(url)
  }
}

export async function containerOf(blob: Blob): Promise<ScrubbableContainer | null> {
  const kind = sniffContainer(new Uint8Array(await blob.slice(0, 16).arrayBuffer()))
  return kind === 'png' || kind === 'webp' || kind === 'jpeg' ? kind : null
}

export async function stripAllMetadata(blob: Blob, probe: StealthProbe = canvasStealthProbe): Promise<ScrubOutput> {
  const container = await containerOf(blob)
  const bytes = new Uint8Array(await blob.arrayBuffer())
  if (container === 'png') return stripPng(bytes, blob, probe)
  if (container === 'webp') return stripWebp(bytes, blob, probe)
  if (container === 'jpeg') return stripJpeg(bytes, blob)
  throw new ScrubError('unsupported-container', 'Only PNG, WebP and JPEG can be scrubbed')
}

// ===== PNG =====

/** 渲染必需的块。APNG 的三个块也在内,动画图清完还是动画 */
export const PNG_KEEP = new Set([
  'IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND', 'gAMA', 'cHRM', 'sRGB', 'iCCP', 'sBIT', 'pHYs', 'acTL', 'fcTL', 'fdAT',
])

export function readPngChunks(bytes: Uint8Array): PngChunkLike[] {
  try {
    return extract(bytes) as PngChunkLike[]
  } catch {
    throw new ScrubError('corrupt', 'PNG chunk table could not be read')
  }
}

export function describePngChunk(chunk: PngChunkLike): string {
  return isTextLikeChunk(chunk.name) ? `${chunk.name} · ${extractKeyword(chunk.data)}` : chunk.name
}

/**
 * 抹掉像素里的隐写。8-bit RGBA 直接改 LSB;其他布局纯 JS 改不了,只能靠浏览器读一遍 ——
 * 有就拒绝,没有才放行。返回新的 chunk 表与是否抹过。
 */
export async function scrubPngStealth(
  chunks: PngChunkLike[],
  original: Blob,
  probe: StealthProbe
): Promise<{ chunks: PngChunkLike[]; wiped: boolean }> {
  const image = decodeRgba8(chunks)
  if (!image) {
    if (await probe(original)) {
      throw new ScrubError('stealth-unsupported-layout', 'Hidden metadata found in a pixel layout that cannot be rewritten')
    }
    return { chunks, wiped: false }
  }
  const hit = detectStealth(image.pixels, image.width, image.height)
  if (!hit) return { chunks, wiped: false }
  wipeStealth(image.pixels, hit.channel)
  return { chunks: encodeRgba8(chunks, image), wiped: true }
}

export function encodePng(chunks: PngChunkLike[]): Blob {
  return new Blob([new Uint8Array(encode(chunks))], { type: 'image/png' })
}

async function stripPng(bytes: Uint8Array, original: Blob, probe: StealthProbe): Promise<ScrubOutput> {
  const chunks = readPngChunks(bytes)
  const kept = chunks.filter(chunk => PNG_KEEP.has(chunk.name))
  const removed = chunks.filter(chunk => !PNG_KEEP.has(chunk.name)).map(describePngChunk)
  const stealth = await scrubPngStealth(kept, original, probe)
  return {
    blob: encodePng(stealth.chunks),
    container: 'png',
    removed,
    stealthWiped: stealth.wiped,
    warnings: [],
  }
}

// ===== WebP =====

/** 图像与渲染所需的块。EXIF / XMP 以及认不出的块一律不留 */
export const WEBP_KEEP = new Set(['VP8 ', 'VP8L', 'VP8X', 'ALPH', 'ANIM', 'ANMF', 'ICCP'])

async function stripWebp(bytes: Uint8Array, original: Blob, probe: StealthProbe): Promise<ScrubOutput> {
  let chunks
  try {
    chunks = readRiffChunks(bytes)
  } catch (err) {
    throw new ScrubError('corrupt', err instanceof Error ? err.message : 'RIFF chunk table could not be read')
  }
  const kept = chunks.filter(chunk => WEBP_KEEP.has(chunk.fourcc)).map(chunk => {
    if (chunk.fourcc !== 'VP8X' || chunk.data.length === 0) return chunk
    const data = chunk.data.slice()
    // 块删了标志还亮着,部分解码器会去找不存在的块
    data[0] &= ~(VP8X_EXIF_FLAG | VP8X_XMP_FLAG)
    return { fourcc: chunk.fourcc, data }
  })
  /*
   * 无损 WebP(VP8L)也能带 LSB 隐写,而纯 JS 解不了 VP8L —— 检测到就拒绝。
   * 有损 VP8 存不住最低位,浏览器读出来对不上魔数,不会误报。
   */
  if (await probe(original)) {
    throw new ScrubError('stealth-unsupported-layout', 'Hidden metadata found in WebP pixels')
  }
  return {
    blob: new Blob([writeRiff(kept)], { type: 'image/webp' }),
    container: 'webp',
    removed: chunks.filter(chunk => !WEBP_KEEP.has(chunk.fourcc)).map(chunk => chunk.fourcc.trim()),
    stealthWiped: false,
    warnings: [],
  }
}

// ===== JPEG =====

function startsWithAscii(bytes: Uint8Array, offset: number, text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (bytes[offset + i] !== text.charCodeAt(i)) return false
  }
  return true
}

/**
 * 留哪些 APPn:APP0 的 JFIF 头、APP2 的 ICC 色彩配置、APP14 的 Adobe 色彩变换标记 ——
 * 后两个删了会改颜色。其余 APPn(Exif / XMP / IPTC / MPF 缩略图……)和 COM 注释一律删。
 */
function keepJpegSegment(marker: number, bytes: Uint8Array, payload: number): boolean {
  if (marker === 0xe0) return startsWithAscii(bytes, payload, 'JFIF\0')
  if (marker === 0xe2) return startsWithAscii(bytes, payload, 'ICC_PROFILE\0')
  if (marker === 0xee) return startsWithAscii(bytes, payload, 'Adobe')
  if (marker >= 0xe1 && marker <= 0xef) return false
  return marker !== 0xfe
}

function describeJpegSegment(marker: number, bytes: Uint8Array, payload: number): string {
  if (marker === 0xfe) return 'COM'
  const name = `APP${marker - 0xe0}`
  if (marker === 0xe1) {
    if (startsWithAscii(bytes, payload, 'Exif\0')) return `${name} · Exif`
    if (startsWithAscii(bytes, payload, 'http://ns.adobe.com/xap/')) return `${name} · XMP`
  }
  return name
}

async function stripJpeg(bytes: Uint8Array, original: Blob): Promise<ScrubOutput> {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) throw new ScrubError('corrupt', 'Missing JPEG SOI')

  const parts: Uint8Array<ArrayBuffer>[] = [bytes.slice(0, 2)]
  const removed: string[] = []
  let offset = 2
  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) throw new ScrubError('corrupt', 'Expected a JPEG marker')
    // 标记前可以有任意个 0xFF 填充
    let markerAt = offset + 1
    while (bytes[markerAt] === 0xff) markerAt++
    const marker = bytes[markerAt]

    // SOS 之后是熵编码数据,不再按段解析,整段原样搬
    if (marker === 0xda || marker === 0xd9) {
      parts.push(bytes.slice(offset))
      break
    }
    // 无长度的独立标记(TEM / RSTn)
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      parts.push(bytes.slice(offset, markerAt + 1))
      offset = markerAt + 1
      continue
    }

    const length = (bytes[markerAt + 1] << 8) | bytes[markerAt + 2]
    const segmentEnd = markerAt + 1 + length
    if (length < 2 || segmentEnd > bytes.length) throw new ScrubError('corrupt', 'Truncated JPEG segment')
    const payload = markerAt + 3
    if (keepJpegSegment(marker, bytes, payload)) parts.push(bytes.slice(offset, segmentEnd))
    else removed.push(describeJpegSegment(marker, bytes, payload))
    offset = segmentEnd
  }

  return {
    blob: new Blob(parts, { type: 'image/jpeg' }),
    container: 'jpeg',
    removed,
    stealthWiped: false,
    warnings: (await readOrientation(original)) > 1 ? ['orientation-dropped'] : [],
  }
}

/**
 * Exif 段删掉后 Orientation 也没了:靠它转正的相机照片会歪。AI 图几乎不带这个标签,
 * 所以只警告,不为它保留一个最小 Exif。
 */
async function readOrientation(blob: Blob): Promise<number> {
  try {
    const ExifReader = await import('exifreader')
    const tags = ExifReader.load(await blob.arrayBuffer()) as Record<string, { value?: unknown }>
    const value = tags.Orientation?.value
    return typeof value === 'number' ? value : 1
  } catch {
    return 1
  }
}
