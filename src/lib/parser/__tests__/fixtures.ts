import encode from 'png-chunks-encode'
import pako from 'pako'

/*
 * 现造 PNG fixture,不往仓库里塞二进制。
 *
 * 一张最小合法 PNG = 签名 + IHDR + IDAT + IEND,png-chunks-encode 负责签名与 CRC。
 * 之所以要自己拼:测试要覆盖的正是"读取器对不同 chunk 类型 / 压缩标志 / 文本编码
 * 的处理",这些差异没法靠现成图片稳定复现。
 */

export interface ChunkLike {
  name: string
  data: Uint8Array
}

function u32(value: number): number[] {
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]
}

/** 1x1 RGBA,足够让任何 PNG 解析器认为这是张真图 */
function ihdr(): ChunkLike {
  return {
    name: 'IHDR',
    data: new Uint8Array([...u32(1), ...u32(1), 8, 6, 0, 0, 0]),
  }
}

function idat(): ChunkLike {
  // 一行扫描线:过滤器字节 0 + RGBA 四字节
  return { name: 'IDAT', data: pako.deflate(new Uint8Array([0, 0, 0, 0, 0])) }
}

export function latin1Bytes(text: string): Uint8Array {
  return Uint8Array.from([...text].map(ch => ch.charCodeAt(0) & 0xff))
}

export function utf8Bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text)
}

function concat(...parts: Array<Uint8Array | number[]>): Uint8Array {
  const arrays = parts.map(part => (part instanceof Uint8Array ? part : new Uint8Array(part)))
  const total = arrays.reduce((sum, a) => sum + a.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const a of arrays) {
    out.set(a, offset)
    offset += a.length
  }
  return out
}

/** tEXt: `keyword\0text`。encoding 决定正文字节,用来复现读写编码不对称 */
export function tEXt(keyword: string, text: string, encoding: 'utf8' | 'latin1' = 'utf8'): ChunkLike {
  const body = encoding === 'utf8' ? utf8Bytes(text) : latin1Bytes(text)
  return { name: 'tEXt', data: concat(latin1Bytes(keyword), [0], body) }
}

/** zTXt: `keyword\0` + 压缩方法(1) + zlib 正文 */
export function zTXt(keyword: string, text: string): ChunkLike {
  return { name: 'zTXt', data: concat(latin1Bytes(keyword), [0, 0], pako.deflate(utf8Bytes(text))) }
}

/**
 * iTXt: `keyword\0` + 压缩标志(1) + 压缩方法(1) + `语言标签\0` + `翻译关键字\0` + 正文
 * 正文在 compressed 时是 zlib 流。
 */
export function iTXt(
  keyword: string,
  text: string,
  options: { compressed?: boolean; languageTag?: string; translatedKeyword?: string } = {}
): ChunkLike {
  const { compressed = false, languageTag = '', translatedKeyword = '' } = options
  const body = compressed ? pako.deflate(utf8Bytes(text)) : utf8Bytes(text)
  return {
    name: 'iTXt',
    data: concat(
      latin1Bytes(keyword),
      [0, compressed ? 1 : 0, 0],
      latin1Bytes(languageTag),
      [0],
      utf8Bytes(translatedKeyword),
      [0],
      body
    ),
  }
}

/** 把文本 chunk 夹进 IHDR / IDAT / IEND 之间,产出可交给解析器的字节 */
export function pngBytes(textChunks: ChunkLike[]): Uint8Array<ArrayBuffer> {
  const encoded = encode([ihdr(), ...textChunks, idat(), { name: 'IEND', data: new Uint8Array(0) }])
  // png-chunks-encode 无类型声明,过一遍 from 拿到确定持有 ArrayBuffer 的视图
  return Uint8Array.from(encoded as Iterable<number>)
}

/**
 * 造 File。注意第三个参数刻意可省:`type` 为空正是需要覆盖的场景之一
 * (某些拖拽源不带 MIME,旧实现会因此一个字段都不解析)。
 */
export function pngFile(textChunks: ChunkLike[], name = 'fixture.png', type = 'image/png'): File {
  return new File([pngBytes(textChunks)], name, type ? { type } : {})
}

export function pngBlob(textChunks: ChunkLike[]): Blob {
  return new Blob([pngBytes(textChunks)], { type: 'image/png' })
}

// ===== 常用样本 =====

/** A1111 的 parameters 文本。prompt 换行 + Negative prompt 行 + Steps 参数行 */
export function sdParametersText(options: {
  prompt?: string
  negative?: string
  tail?: string
} = {}): string {
  const {
    prompt = 'masterpiece, best quality, 1girl',
    negative = 'lowres, bad anatomy',
    tail = 'Steps: 28, Sampler: DPM++ 2M Karras, CFG scale: 7, Seed: 12345, Size: 832x1216, Model hash: abc123, Model: someModel, Version: v1.9.4',
  } = options
  return `${prompt}\nNegative prompt: ${negative}\n${tail}`
}

/** NAI Comment JSON。extra 用来验证白名单之外的键是否被透传 */
export function naiCommentJson(extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    prompt: '1girl, best quality',
    uc: 'lowres',
    steps: 28,
    sampler: 'k_euler_ancestral',
    scale: 5,
    seed: 987654321,
    width: 832,
    height: 1216,
    noise_schedule: 'karras',
    ...extra,
  })
}

/** 编辑痕迹 chunk 的内容,形状跟 png-writer 的 createTraceChunk 一致 */
export function traceChunkText(): string {
  return JSON.stringify({ editedAt: new Date().toISOString(), tool: 'AIGC Gallery 2.0.0' })
}

// ===== 像素与隐写 =====

/** 有纹理的不透明 RGBA(alpha 255)。纯色图的每种滤波都退化成 0,测不出反滤波写错 */
export function texturedPixels(width: number, height: number): Uint8Array {
  const pixels = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4
      pixels[i] = (x * 7 + y * 3) & 0xff
      pixels[i + 1] = (x * y + 11) & 0xff
      pixels[i + 2] = (x ^ y) * 5 & 0xff
      pixels[i + 3] = 255
    }
  }
  return pixels
}

/**
 * 用给定像素造 8-bit RGBA 非隔行 PNG。每行滤波类型按 0..4 轮换。
 * 滤波在这里**独立实现一遍**,不借被测的 png-pixels —— 否则编码写错时解码会跟着错得一致。
 */
export function rgbaPngBytes(
  width: number, height: number, pixels: Uint8Array, textChunks: ChunkLike[] = []
): Uint8Array<ArrayBuffer> {
  const stride = width * 4
  const raw = new Uint8Array(height * (stride + 1))
  const at = (x: number, y: number) => (x < 0 || y < 0 ? 0 : pixels[y * stride + x])
  for (let y = 0; y < height; y++) {
    const filter = y % 5
    raw[y * (stride + 1)] = filter
    for (let x = 0; x < stride; x++) {
      const a = at(x - 4, y)
      const b = at(x, y - 1)
      const c = at(x - 4, y - 1)
      const p = a + b - c
      const paeth = Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c)
        ? a
        : Math.abs(p - b) <= Math.abs(p - c) ? b : c
      const predictor = [0, a, b, (a + b) >> 1, paeth][filter]
      raw[y * (stride + 1) + 1 + x] = (pixels[y * stride + x] - predictor) & 0xff
    }
  }
  const header: ChunkLike = { name: 'IHDR', data: new Uint8Array([...u32(width), ...u32(height), 8, 6, 0, 0, 0]) }
  const encoded = encode([
    header,
    ...textChunks,
    { name: 'IDAT', data: pako.deflate(raw) },
    { name: 'IEND', data: new Uint8Array(0) },
  ])
  return Uint8Array.from(encoded as Iterable<number>)
}

/** NAI 隐写里那份 JSON 外壳的形状(没有 Title —— 真实样本就是这样) */
export function naiStealthEnvelope(description: string, comment: string): Record<string, string> {
  return {
    Description: description,
    Software: 'NovelAI',
    Source: 'NovelAI Diffusion V5 0ADF9AB7',
    'Generation time': '2.5',
    Comment: comment,
  }
}

// ===== EXIF / WebP =====

/**
 * 大端 TIFF:IFD0 若干 ASCII 标签 + 指向 ExifIFD 的指针,ExifIFD 里一个 UserComment。
 * 与 NAI gallery webp 的 EXIF 块同构。
 */
export function tiffExif(options: { ifd0?: Array<[number, string]>; userComment?: Uint8Array }): Uint8Array {
  const ifd0 = options.ifd0 ?? []
  const comment = options.userComment
  const ifd0Count = ifd0.length + (comment ? 1 : 0)
  const ifd0Size = 2 + ifd0Count * 12 + 4
  const exifIfdOffset = 8 + ifd0Size
  const exifIfdSize = comment ? 2 + 12 + 4 : 0
  let dataOffset = exifIfdOffset + exifIfdSize

  const head: number[] = [0x4d, 0x4d, 0x00, 0x2a, ...u32(8)]
  const entries: number[] = [(ifd0Count >> 8) & 0xff, ifd0Count & 0xff]
  const data: Uint8Array[] = []
  const u16 = (v: number) => [(v >> 8) & 0xff, v & 0xff]

  for (const [tag, text] of ifd0) {
    const bytes = concat(utf8Bytes(text), [0])
    entries.push(...u16(tag), ...u16(2), ...u32(bytes.length), ...u32(dataOffset))
    data.push(bytes)
    dataOffset += bytes.length
  }
  const exifIfd: number[] = []
  if (comment) {
    entries.push(...u16(0x8769), ...u16(4), ...u32(1), ...u32(exifIfdOffset))
    exifIfd.push(...u16(1), ...u16(0x9286), ...u16(7), ...u32(comment.length), ...u32(dataOffset), ...u32(0))
    data.push(comment)
  }
  entries.push(...u32(0))
  return concat(head, entries, exifIfd, ...data)
}

/** UserComment 原始字节:8 字节 ASCII 指示符 + UTF-8 正文(NAI 就这么写,哪怕正文不是 ASCII) */
export function asciiUserComment(text: string): Uint8Array {
  return concat([0x41, 0x53, 0x43, 0x49, 0x49, 0, 0, 0], utf8Bytes(text))
}

export interface RiffChunk {
  fourcc: string
  data: Uint8Array
}

function le32(value: number): number[] {
  return [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff]
}

/** 扩展格式 WebP:VP8X(标志位按块自动置)+ 给定块。图像数据用占位字节,解析器不看它 */
export function webpBytes(chunks: RiffChunk[], width = 832, height = 1216): Uint8Array<ArrayBuffer> {
  const has = (fourcc: string) => chunks.some(chunk => chunk.fourcc === fourcc)
  const flags = (has('ICCP') ? 0x20 : 0) | (has('ALPH') ? 0x10 : 0) | (has('EXIF') ? 0x08 : 0) | (has('XMP ') ? 0x04 : 0)
  const w = width - 1
  const h = height - 1
  const vp8x: RiffChunk = {
    fourcc: 'VP8X',
    data: new Uint8Array([flags, 0, 0, 0, w & 0xff, (w >> 8) & 0xff, (w >> 16) & 0xff, h & 0xff, (h >> 8) & 0xff, (h >> 16) & 0xff]),
  }
  const body: Array<Uint8Array | number[]> = [latin1Bytes('WEBP')]
  for (const chunk of [vp8x, ...chunks]) {
    body.push(latin1Bytes(chunk.fourcc), le32(chunk.data.length), chunk.data)
    if (chunk.data.length % 2) body.push([0])
  }
  const payload = concat(...body)
  return Uint8Array.from(concat(latin1Bytes('RIFF'), le32(payload.length), payload))
}

/** 占位的有损图像块。内容无意义,只要求清除时逐字节保留 */
export function vp8Chunk(): RiffChunk {
  return { fourcc: 'VP8 ', data: Uint8Array.from({ length: 31 }, (_, i) => (i * 37) & 0xff) }
}
