/*
 * EXIF 的 TIFF 结构,只认 IFD0 + ExifIFD 两层 —— NAI gallery webp 的 EXIF 就是这个形状。
 *
 * 改写走「重排」:每个标签的类型、个数、值字节原样搬,只有偏移重新排。于是改过的值不会在
 * 旧位置留下残骸(旧提示词还躺在文件里就白改了),重复导出也不会让文件越写越大。
 *
 * 代价是偏移会变,所以值里本身带着文件内偏移的结构挪了就指错:缩略图 IFD1、MakerNote、
 * GPS / Interop 子 IFD、SubIFDs、条带偏移……遇到一律拒绝,不去猜它们的内部格式。
 */

export interface TiffEntry {
  tag: number
  type: number
  count: number
  /** 值的原始字节,保持文件原字节序;内联字段里的填充不算 */
  value: Uint8Array
}

export interface TiffDocument {
  littleEndian: boolean
  ifd0: TiffEntry[]
  /** ExifIFD 的条目。IFD0 里没有 ExifIFD 指针时为 null */
  exif: TiffEntry[] | null
}

export class TiffLayoutError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TiffLayoutError'
  }
}

export const TAG_IMAGE_DESCRIPTION = 0x010e
export const TAG_EXIF_IFD = 0x8769
export const TAG_USER_COMMENT = 0x9286

export const TIFF_ASCII = 2

/** 每种类型一个单元的字节数。13 = IFD 指针,只允许出现在 ExifIFD 指针上 */
const TYPE_SIZE: Record<number, number> = {
  1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 13: 4,
}

/** 值里带文件内偏移、重排之后就失效的标签 */
const OFFSET_TAGS = new Set([
  0x0111, 0x0144, 0x0201, // StripOffsets / TileOffsets / JPEGInterchangeFormat
  0x014a,                 // SubIFDs
  0x8825, 0xa005,         // GPS IFD / Interop IFD
  0x927c,                 // MakerNote:各家私有结构,常带相对偏移
])

function hex(tag: number): string {
  return `0x${tag.toString(16).padStart(4, '0')}`
}

export function parseTiff(bytes: Uint8Array): TiffDocument {
  if (bytes.length < 8) throw new TiffLayoutError('TIFF header truncated')
  const order = String.fromCharCode(bytes[0], bytes[1])
  if (order !== 'II' && order !== 'MM') throw new TiffLayoutError('Unknown TIFF byte order')
  const littleEndian = order === 'II'
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (view.getUint16(2, littleEndian) !== 42) throw new TiffLayoutError('Bad TIFF magic')

  const ifd0 = readIfd(bytes, view, view.getUint32(4, littleEndian), littleEndian)
  if (ifd0.next !== 0) throw new TiffLayoutError('IFD1 (thumbnail) is not supported')

  const pointer = ifd0.entries.find(entry => entry.tag === TAG_EXIF_IFD)
  if (!pointer) return { littleEndian, ifd0: ifd0.entries, exif: null }

  const offset = new DataView(pointer.value.buffer, pointer.value.byteOffset, 4).getUint32(0, littleEndian)
  const exif = readIfd(bytes, view, offset, littleEndian)
  if (exif.next !== 0) throw new TiffLayoutError('ExifIFD links to another IFD')
  if (exif.entries.some(entry => entry.tag === TAG_EXIF_IFD)) throw new TiffLayoutError('Nested ExifIFD pointer')
  return { littleEndian, ifd0: ifd0.entries, exif: exif.entries }
}

function readIfd(
  bytes: Uint8Array,
  view: DataView,
  offset: number,
  littleEndian: boolean
): { entries: TiffEntry[]; next: number } {
  if (offset + 2 > bytes.length) throw new TiffLayoutError('IFD offset out of range')
  const count = view.getUint16(offset, littleEndian)
  if (offset + 2 + count * 12 + 4 > bytes.length) throw new TiffLayoutError('IFD truncated')

  const entries: TiffEntry[] = []
  for (let i = 0; i < count; i++) {
    const at = offset + 2 + i * 12
    const tag = view.getUint16(at, littleEndian)
    const type = view.getUint16(at + 2, littleEndian)
    const n = view.getUint32(at + 4, littleEndian)
    const unit = TYPE_SIZE[type]
    if (!unit || (type === 13 && tag !== TAG_EXIF_IFD)) {
      throw new TiffLayoutError(`Unsupported TIFF type ${type} on tag ${hex(tag)}`)
    }
    if (OFFSET_TAGS.has(tag)) throw new TiffLayoutError(`Tag ${hex(tag)} carries file offsets`)
    if (tag === TAG_EXIF_IFD && n !== 1) throw new TiffLayoutError('Malformed ExifIFD pointer')

    const size = unit * n
    const valueAt = size <= 4 ? at + 8 : view.getUint32(at + 8, littleEndian)
    if (valueAt + size > bytes.length) throw new TiffLayoutError(`Value of tag ${hex(tag)} out of range`)
    entries.push({ tag, type, count: n, value: bytes.slice(valueAt, valueAt + size) })
  }
  return { entries, next: view.getUint32(offset + 2 + count * 12, littleEndian) }
}

/** 换掉某个标签的值。标签不存在时什么都不做 —— 只改原本就有的,不新增 */
export function replaceTiffValue(entries: TiffEntry[] | null, tag: number, type: number, value: Uint8Array): boolean {
  const entry = entries?.find(item => item.tag === tag)
  if (!entry) return false
  entry.type = type
  entry.count = value.length / TYPE_SIZE[type]
  entry.value = value
  return true
}

/**
 * 固定布局:头 → IFD0 → ExifIFD → 值区(按条目顺序,各自对齐到偶数偏移)。
 * 同一份 TiffDocument 序列化结果恒定,所以「导出 → 再导出」字节不变。
 */
export function serializeTiff(doc: TiffDocument): Uint8Array<ArrayBuffer> {
  const { littleEndian } = doc
  const exifAt = 8 + 2 + doc.ifd0.length * 12 + 4
  const dataStart = exifAt + (doc.exif ? 2 + doc.exif.length * 12 + 4 : 0)

  let cursor = dataStart
  const place = (entries: TiffEntry[]) => entries.map(entry => {
    if (entry.value.length <= 4) return -1
    const at = cursor
    cursor += entry.value.length + (entry.value.length & 1)
    return at
  })
  const ifd0Offsets = place(doc.ifd0)
  const exifOffsets = doc.exif ? place(doc.exif) : []

  const out = new Uint8Array(cursor)
  const view = new DataView(out.buffer)
  out[0] = out[1] = littleEndian ? 0x49 : 0x4d
  view.setUint16(2, 42, littleEndian)
  view.setUint32(4, 8, littleEndian)

  const writeIfd = (offset: number, entries: TiffEntry[], offsets: number[]) => {
    view.setUint16(offset, entries.length, littleEndian)
    entries.forEach((entry, i) => {
      const at = offset + 2 + i * 12
      view.setUint16(at, entry.tag, littleEndian)
      view.setUint16(at + 2, entry.type, littleEndian)
      view.setUint32(at + 4, entry.count, littleEndian)
      if (entry.tag === TAG_EXIF_IFD) view.setUint32(at + 8, exifAt, littleEndian)
      else if (offsets[i] === -1) out.set(entry.value, at + 8)
      else {
        view.setUint32(at + 8, offsets[i], littleEndian)
        out.set(entry.value, offsets[i])
      }
    })
    view.setUint32(offset + 2 + entries.length * 12, 0, littleEndian)
  }

  writeIfd(8, doc.ifd0, ifd0Offsets)
  if (doc.exif) writeIfd(exifAt, doc.exif, exifOffsets)
  return out
}
