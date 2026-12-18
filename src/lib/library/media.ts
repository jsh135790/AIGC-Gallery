import type { LibraryDatabase } from '@/lib/db'
import type { MediaRecord } from '@/types'
import { sniffContainer } from '@/lib/parser/png-parser'
import { hashBlob } from './hash'
import { mapPool } from './pool'

export interface ThumbnailResult { blob: Blob; width: number; height: number }
export type Thumbnailer = (blob: Blob) => Promise<ThumbnailResult>

export type MediaErrorCode = 'missing-original' | 'missing-media' | 'not-connected'
export class MediaError extends Error {
  constructor(public code: MediaErrorCode, public hash = '') {
    super(hash ? `${code}: ${hash}` : code)
    this.name = 'MediaError'
  }
}

/**
 * 原图放在哪。浏览器模式:原图跟着 media 行存进 IndexedDB;文件夹模式:写进库文件夹,
 * 行里只留缩略图。缩略图两种模式下都在 media 行里(未连接文件夹也要能显示网格)。
 */
export interface OriginalsBackend {
  readonly kind: 'browser' | 'folder'
  /** 落盘原图。返回值是要存进 media 行 `blob` 列的内容;文件夹模式返回 undefined */
  store(record: MediaRecord, blob: Blob): Promise<Blob | undefined>
  read(record: MediaRecord): Promise<Blob>
  /** 不再被引用后删除原图。浏览器模式随 media 行一起删,这里什么都不用做 */
  remove(record: MediaRecord): Promise<void>
}

export const browserOriginals: OriginalsBackend = {
  kind: 'browser',
  async store(_record, blob) { return blob },
  async read(record) {
    if (!(record.blob instanceof Blob)) throw new MediaError('missing-original', record.hash)
    return record.blob
  },
  async remove() {},
}

/** 扩展名按魔数判断,不信 MIME(拖拽来源常常不带或带错) */
export async function mediaExtension(blob: Blob) {
  const head = new Uint8Array(await blob.slice(0, 32).arrayBuffer())
  const kind = sniffContainer(head)
  if (kind !== 'unknown') return kind === 'jpeg' ? 'jpg' : kind
  if (String.fromCharCode(...head.slice(0, 3)) === 'GIF') return 'gif'
  return ({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/avif': 'avif', 'image/gif': 'gif' } as Record<string, string>)[blob.type] ?? 'bin'
}

/** 解码不了的图给一个空缩略图,界面按「无缩略图」显示占位 —— 不能让一张坏图卡住整个导入或升级 */
export const EMPTY_THUMB = () => new Blob([], { type: 'image/webp' })

export async function safeThumbnail(thumbnailer: Thumbnailer, blob: Blob): Promise<Blob> {
  try { return (await thumbnailer(blob)).blob } catch { return EMPTY_THUMB() }
}

/** 已算好哈希、还没落盘的一份媒体。`source` 是调用方手里的原 Blob */
export interface PreparedMedia {
  record: MediaRecord
  source: Blob
}

export interface PrepareOptions {
  /** 调用方已经生成过缩略图时直接用(导入时顺带拿了原图尺寸) */
  thumbnail?: Blob
  thumbnailer?: Thumbnailer
  /** 已知哈希时跳过重算(v1 备份清单里逐文件带着 SHA-256,且刚校验过) */
  hash?: string
}

/**
 * 在锁**外**做慢活:哈希、缩略图。库里已有同一份内容时复用它的缩略图。
 *
 * 这里刻意不返回「是否重复」:media 行存在只说明这份字节被**某处**用过(可能是画师样图),
 * 不等于图库里已有这张图。重复导入的判断看 aigcImages.mediaHash,见 findImagesByHash。
 */
export async function prepareMedia(db: LibraryDatabase, blob: Blob, options: PrepareOptions = {}): Promise<PreparedMedia> {
  const hash = options.hash ?? await hashBlob(blob)
  const existing = await db.media.get(hash)
  const thumb = existing?.thumb
    ?? options.thumbnail
    ?? (options.thumbnailer ? await safeThumbnail(options.thumbnailer, blob) : EMPTY_THUMB())
  const record: MediaRecord = {
    hash, type: blob.type, size: blob.size, ext: existing?.ext ?? await mediaExtension(blob), thumb,
    ...(blob instanceof File ? { name: blob.name, lastModified: blob.lastModified } : {}),
  }
  return { record, source: blob }
}

/**
 * 必须在库写锁内、行事务**之前**调用:把库里还没有的媒体落盘,返回要在行事务里补进
 * media 表的记录。准备和提交之间别处可能刚释放了同一份媒体,所以这里重新查一次,
 * 而不是相信 prepareMedia 当时看到的状态。
 */
export async function materializeMedia(
  db: LibraryDatabase, backend: OriginalsBackend, prepared: PreparedMedia[],
): Promise<MediaRecord[]> {
  const unique = new Map<string, PreparedMedia>()
  for (const item of prepared) if (!unique.has(item.record.hash)) unique.set(item.record.hash, item)
  const hashes = [...unique.keys()]
  const present = await db.media.bulkGet(hashes)
  const missing = hashes.filter((_, index) => !present[index])
  // 文件夹写入单个文件约 60 ms,一批导入要并发落盘;浏览器模式 store 是同步返回,并发无害
  return mapPool(missing, 16, async hash => {
    const { record, source } = unique.get(hash)!
    const stored = await backend.store(record, source)
    return stored ? { ...record, blob: stored } : record
  })
}

/** 在行事务里调用:只补缺的,已有的媒体行(含它的缩略图和原图)保持原样 */
export async function addMissingMedia(db: LibraryDatabase, records: MediaRecord[]) {
  if (!records.length) return
  const present = await db.media.bulkGet(records.map(record => record.hash))
  const missing = records.filter((_, index) => !present[index])
  if (missing.length) await db.media.bulkAdd(missing)
}

/** 图库里已经用着这些哈希的图片(每个哈希取一张),给重复导入的提示用 */
export async function findImagesByHash(db: LibraryDatabase, hashes: string[]) {
  const found = new Map<string, { id: number; folderId: number | null; filename: string }>()
  if (!hashes.length) return found
  await db.aigcImages.where('mediaHash').anyOf(hashes).each(image => {
    if (!found.has(image.mediaHash)) found.set(image.mediaHash, { id: image.id!, folderId: image.folderId, filename: image.filename })
  })
  return found
}

/**
 * 删掉不再被任何行引用的媒体行,返回被删的记录(调用方在事务提交后交给 removeReleased)。
 * 必须在包含 aigcImages / artists / media 三张表的读写事务里调用 ——
 * 画师样图与图库图片可能是同一份内容,只看一边会误删另一边还在用的原图。
 */
export async function releaseUnreferenced(db: LibraryDatabase, hashes: Iterable<string>): Promise<MediaRecord[]> {
  const released: MediaRecord[] = []
  for (const hash of new Set(hashes)) {
    if (!hash) continue
    const [images, artists] = await Promise.all([
      db.aigcImages.where('mediaHash').equals(hash).count(),
      db.artists.where('mediaHashes').equals(hash).count(),
    ])
    if (images || artists) continue
    const record = await db.media.get(hash)
    if (!record) continue
    await db.media.delete(hash)
    released.push(record)
  }
  return released
}

export async function removeReleased(backend: OriginalsBackend, records: MediaRecord[]) {
  // 行已经提交,原图删不掉只会多占一点空间,不能让它把已经成功的操作报成失败
  for (const record of records) {
    try { await backend.remove(record) } catch (error) { console.warn('[Media] Could not remove original:', record.hash, error) }
  }
}

export async function readOriginal(db: LibraryDatabase, backend: OriginalsBackend, hash: string): Promise<Blob> {
  const record = await db.media.get(hash)
  if (!record) throw new MediaError('missing-media', hash)
  return backend.read(record)
}

export async function readThumbnail(db: LibraryDatabase, hash: string): Promise<Blob | undefined> {
  const thumb = (await db.media.get(hash))?.thumb
  return thumb && thumb.size > 0 ? thumb : undefined
}
