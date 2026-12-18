import { createSHA256 } from 'hash-wasm'

/*
 * 媒体按标准 SHA-256 命名,文件夹里的文件可以用 certutil / sha256sum 独立核对。
 *
 * crypto.subtle.digest 只收整块输入,几 GB 的视频得整个读进内存;这里改成按块增量算。
 * 每块之间的 `await arrayBuffer()` 本身就让出主线程,导入大文件时界面不会冻住。
 */
const CHUNK_SIZE = 4 * 1024 * 1024

export async function hashBlob(blob: Blob, onProgress?: (done: number, total: number) => void): Promise<string> {
  const hasher = await createSHA256()
  hasher.init()
  for (let offset = 0; offset < blob.size; offset += CHUNK_SIZE) {
    const end = Math.min(offset + CHUNK_SIZE, blob.size)
    hasher.update(new Uint8Array(await blob.slice(offset, end).arrayBuffer()))
    onProgress?.(end, blob.size)
  }
  return hasher.digest('hex')
}

export function isSha256(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
}
