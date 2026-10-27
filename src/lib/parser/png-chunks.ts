import type { PngChunkLike } from './png-parser'

/*
 * 写侧 chunk 小工具。编辑器的写回与清除工具共用 —— 两份手搓 tEXt 的实现迟早会在
 * 编码上分叉(一边 UTF-8、一边 Latin-1),而读侧只认一种。
 */

export function isTextLikeChunk(name: string): boolean {
  return name === 'tEXt' || name === 'iTXt' || name === 'zTXt'
}

/** tEXt / iTXt / zTXt 都以 `keyword\0` 开头,所以一个实现够用 */
export function extractKeyword(data: Uint8Array): string {
  let keywordEnd = data.length
  for (let i = 0; i < data.length; i++) {
    if (data[i] === 0x00) {
      keywordEnd = i
      break
    }
  }
  return new TextDecoder().decode(data.slice(0, keywordEnd))
}

/** 手搓 tEXt:`keyword\0content`。正文写 UTF-8,与读侧「严格 UTF-8 优先」对齐 */
export function createTextChunk(keyword: string, content: string): PngChunkLike {
  const keywordBytes = new TextEncoder().encode(keyword)
  const contentBytes = new TextEncoder().encode(content)
  const data = new Uint8Array(keywordBytes.length + 1 + contentBytes.length)
  data.set(keywordBytes, 0)
  data[keywordBytes.length] = 0
  data.set(contentBytes, keywordBytes.length + 1)
  return { name: 'tEXt', data }
}
