/*
 * WebP 的 RIFF 容器:`RIFF` + 小端 u32 长度 + `WEBP` + 若干块(fourcc + 小端 u32 长度 + 数据,
 * 奇数长度补一个 0 字节)。清除工具删块、编辑器换 EXIF 块,共用这一套读写。
 */

export interface RiffChunk {
  fourcc: string
  data: Uint8Array
}

/** VP8X 首字节的标志位:EXIF 0x08、XMP 0x04。块删了标志还亮着,部分解码器会去找不存在的块 */
export const VP8X_EXIF_FLAG = 0x08
export const VP8X_XMP_FLAG = 0x04

function latin1(bytes: Uint8Array): string {
  let out = ''
  for (const byte of bytes) out += String.fromCharCode(byte)
  return out
}

/** 结构坏了直接抛错 —— 调用方各自换成自己的错误码 */
export function readRiffChunks(bytes: Uint8Array): RiffChunk[] {
  if (latin1(bytes.slice(0, 4)) !== 'RIFF' || latin1(bytes.slice(8, 12)) !== 'WEBP') {
    throw new Error('Not a RIFF/WEBP file')
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const end = Math.min(bytes.length, 8 + view.getUint32(4, true))
  const chunks: RiffChunk[] = []
  let offset = 12
  while (offset + 8 <= end) {
    const fourcc = latin1(bytes.slice(offset, offset + 4))
    const size = view.getUint32(offset + 4, true)
    if (offset + 8 + size > end) throw new Error(`Truncated ${fourcc} chunk`)
    chunks.push({ fourcc, data: bytes.slice(offset + 8, offset + 8 + size) })
    offset += 8 + size + (size & 1)
  }
  return chunks
}

export function writeRiff(chunks: RiffChunk[]): Uint8Array<ArrayBuffer> {
  const size = 4 + chunks.reduce((sum, chunk) => sum + 8 + chunk.data.length + (chunk.data.length & 1), 0)
  const out = new Uint8Array(8 + size)
  const view = new DataView(out.buffer)
  out.set([0x52, 0x49, 0x46, 0x46], 0)
  view.setUint32(4, size, true)
  out.set([0x57, 0x45, 0x42, 0x50], 8)
  let offset = 12
  for (const chunk of chunks) {
    for (let i = 0; i < 4; i++) out[offset + i] = chunk.fourcc.charCodeAt(i)
    view.setUint32(offset + 4, chunk.data.length, true)
    out.set(chunk.data, offset + 8)
    offset += 8 + chunk.data.length + (chunk.data.length & 1)
  }
  return out
}
