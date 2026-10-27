import type { ParsedMetadata } from '@/types'
import { MetadataWriteError, assertNAIContent, buildNAIComment } from './png-writer'
import { parseNaiEnvelope } from './nai-parser'
import { decodeUserComment } from './png-parser'
import { readRiffChunks, writeRiff } from './riff'
import type { RiffChunk } from './riff'
import {
  TAG_IMAGE_DESCRIPTION,
  TAG_USER_COMMENT,
  TIFF_ASCII,
  parseTiff,
  replaceTiffValue,
  serializeTiff,
} from './tiff'
import type { TiffDocument } from './tiff'

/*
 * NovelAI gallery webp 的写回。元数据全在 EXIF 块里:
 *   ExifIFD UserComment = 8 字节指示符 + JSON 外壳 {Comment, Description, Software, Source, Title, …}
 *   IFD0 ImageDescription = prompt 的抄写;Software = 模型串;DocumentName = "NovelAI generated image"
 *
 * 规矩与 PNG 的 NAI 路径一致:外壳只换 Description 与 Comment 两个键,Comment 只换改过的字段
 * (同一个 buildNAIComment),外壳没有的键不新增。ImageDescription 跟着换 —— 留着旧值,
 * 导出图里就还藏着原提示词。Software / DocumentName 原样。
 *
 * 不加追踪块:webp 里只能塞私有 RIFF 块,没有任何读取方看它,反倒改了 NAI 原文件的形状。
 * 也不碰像素:gallery webp 的 ALPH 只有几十字节,装不下隐写副本。
 */

/** 规范说 EXIF 块直接放 TIFF,但有的写入器还带着 JPEG APP1 的 `Exif\0\0` 头 —— 原样保留 */
const EXIF_HEADER = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00]

const DESIGNATOR_UNICODE = 'UNICODE\0'
const DESIGNATOR_UTF8 = new Set(['ASCII\0\0\0', '\0\0\0\0\0\0\0\0'])

export async function writeNAIWebPMetadata(imageBlob: Blob, metadata: ParsedMetadata): Promise<Blob> {
  let chunks: RiffChunk[]
  try {
    chunks = readRiffChunks(new Uint8Array(await imageBlob.arrayBuffer()))
  } catch (err) {
    throw new MetadataWriteError('unsupported-layout', err instanceof Error ? err.message : 'Unreadable WebP')
  }

  const exifIndex = chunks.findIndex(chunk => chunk.fourcc === 'EXIF')
  if (exifIndex === -1) throw new MetadataWriteError('unsupported-source', 'WebP has no EXIF chunk')
  const exif = chunks[exifIndex].data
  const headerLength = EXIF_HEADER.every((byte, i) => exif[i] === byte) ? EXIF_HEADER.length : 0

  let doc: TiffDocument
  try {
    doc = parseTiff(exif.subarray(headerLength))
  } catch (err) {
    throw new MetadataWriteError('unsupported-layout', err instanceof Error ? err.message : 'Unreadable EXIF')
  }

  const original = doc.exif?.find(entry => entry.tag === TAG_USER_COMMENT)?.value
  const envelope = original ? parseNaiEnvelope(decodeUserComment(original).text) : null
  if (!original || !envelope) {
    throw new MetadataWriteError('unsupported-source', 'WebP EXIF carries no NovelAI envelope')
  }

  const comment = buildNAIComment(metadata)
  assertNAIContent(metadata, comment)

  // 键序照旧,只换原本就有的两个键
  const nextEnvelope: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(envelope)) {
    if (key === 'Description') nextEnvelope[key] = metadata.prompt || ''
    else if (key === 'Comment') nextEnvelope[key] = JSON.stringify(comment)
    else nextEnvelope[key] = value
  }

  replaceTiffValue(doc.exif, TAG_USER_COMMENT, 7, encodeUserComment(original, JSON.stringify(nextEnvelope)))
  replaceTiffValue(doc.ifd0, TAG_IMAGE_DESCRIPTION, TIFF_ASCII, asciiValue(metadata.prompt || ''))

  const tiff = serializeTiff(doc)
  const data = new Uint8Array(headerLength + tiff.length)
  data.set(exif.subarray(0, headerLength))
  data.set(tiff, headerLength)
  chunks[exifIndex] = { fourcc: 'EXIF', data }
  // EXIF 块还在,VP8X 的 EXIF 标志位不用动;RIFF 总长由 writeRiff 重算
  return new Blob([writeRiff(chunks)], { type: 'image/webp' })
}

function latin1(bytes: Uint8Array): string {
  let out = ''
  for (const byte of bytes) out += String.fromCharCode(byte)
  return out
}

function concat(head: Uint8Array, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(head.length + body.length)
  out.set(head)
  out.set(body, head.length)
  return out
}

/**
 * 沿用原指示符。NAI 写的是 `ASCII\0\0\0` + 直接 UTF-8(非 ASCII 也不转义),照这个形状写回;
 * UNICODE 按 EXIF 规范写 UTF-16BE。原文件没有指示符(读侧当裸正文认出来的)就仍写裸正文。
 */
function encodeUserComment(original: Uint8Array, text: string): Uint8Array {
  const designator = original.slice(0, 8)
  const head = latin1(designator)
  if (head === DESIGNATOR_UNICODE) return concat(designator, utf16be(text))
  if (DESIGNATOR_UTF8.has(head)) return concat(designator, new TextEncoder().encode(text))
  return new TextEncoder().encode(text)
}

function utf16be(text: string): Uint8Array {
  const out = new Uint8Array(text.length * 2)
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i)
    out[i * 2] = unit >> 8
    out[i * 2 + 1] = unit & 0xff
  }
  return out
}

/** ASCII 型标签以 NUL 结尾。读侧(exifreader)按 UTF-8 解,所以中文 prompt 也照 UTF-8 写 */
function asciiValue(text: string): Uint8Array {
  return concat(new TextEncoder().encode(text), new Uint8Array([0]))
}
