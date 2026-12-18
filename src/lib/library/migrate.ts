import type { LibraryDatabase } from '@/lib/db'
import type { MediaRecord } from '@/types'
import { hashBlob } from './hash'
import { mapPool } from './pool'
import type { FolderLibrary } from './folder'

/*
 * 浏览器库 ↔ 文件夹库之间搬原图。两个方向都「写一张、读回来重算哈希核对一张」,
 * 全部通过之前不切模式、不删任何一边 —— 中途失败或取消,原来的库原样可用,
 * 已经复制过去的文件按哈希命名,下次续迁时直接复用。
 */

export type MigrationErrorCode = 'missing-original' | 'verify-failed' | 'insufficient-space'
export class MigrationError extends Error {
  constructor(public code: MigrationErrorCode, public details: string[] = []) {
    super([code, ...details].join(': '))
    this.name = 'MigrationError'
  }
}

export interface MigrationProgress { done: number; total: number }
export interface MigrationOptions {
  signal?: AbortSignal
  onProgress?: (progress: MigrationProgress) => void
}

/** 原图读写比较重(整文件读回再哈希),并发不宜高 */
const POOL = 4

/** 浏览器 → 文件夹:每份原图落盘并核对。调用方持有独占锁 */
export async function copyOriginalsToFolder(db: LibraryDatabase, folder: FolderLibrary, options: MigrationOptions = {}) {
  const hashes = await db.media.toCollection().primaryKeys()
  let done = 0
  options.onProgress?.({ done, total: hashes.length })
  await mapPool(hashes, POOL, async hash => {
    options.signal?.throwIfAborted()
    const row = await db.media.get(hash)
    if (!row) return
    if (!(row.blob instanceof Blob)) throw new MigrationError('missing-original', [hash])
    const existing = await folder.originalFile(hash, row.ext)
    if (!existing || existing.size !== row.size) await folder.writeOriginal(hash, row.ext, row.blob)
    const written = await folder.originalFile(hash, row.ext)
    if (!written || await hashBlob(written) !== hash) throw new MigrationError('verify-failed', [hash])
    options.onProgress?.({ done: ++done, total: hashes.length })
  })
}

/** 迁回浏览器需要多少空间:还不在浏览器里的原图总大小 */
export async function browserBytesNeeded(db: LibraryDatabase) {
  let bytes = 0
  await db.media.each(row => { if (!(row.blob instanceof Blob)) bytes += row.size })
  return bytes
}

/** 文件夹 → 浏览器:每份原图读进 IndexedDB 并核对。调用方持有独占锁;不动文件夹 */
export async function copyOriginalsToBrowser(db: LibraryDatabase, folder: FolderLibrary, options: MigrationOptions = {}) {
  const missing: MediaRecord[] = []
  await db.media.each(row => { if (!(row.blob instanceof Blob)) missing.push(row) })
  let done = 0
  options.onProgress?.({ done, total: missing.length })
  await mapPool(missing, POOL, async row => {
    options.signal?.throwIfAborted()
    const file = await folder.originalFile(row.hash, row.ext)
    if (!file) throw new MigrationError('missing-original', [row.hash])
    if (await hashBlob(file) !== row.hash) throw new MigrationError('verify-failed', [row.hash])
    const blob = new File([file], row.name ?? file.name, { type: row.type, lastModified: row.lastModified ?? file.lastModified })
    // 显式带上 dirty 表:这些更新不记账(马上就离开文件夹模式了,不需要写回)
    await db.transaction('rw', db.media, db.dirty, () => db.media.update(row.hash, { blob }))
    options.onProgress?.({ done: ++done, total: missing.length })
  })
}
