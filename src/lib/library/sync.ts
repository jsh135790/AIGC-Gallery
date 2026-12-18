import type { LibraryDatabase, MetaEntry } from '@/lib/db'
import type { AIGCFolder, AIGCImage, Artist, ArtistPage, Canvas, MediaRecord, Tag } from '@/types'
import { EMPTY_THUMB, safeThumbnail, type Thumbnailer } from './media'
import { mapPool } from './pool'
import { FolderError, FolderLibrary, RECORD_TABLES, type LibraryMarker, type RecordTable, type TagInfo } from './folder'
import { parseDirtyKey, WHOLE_TABLE } from './tracking'

/** 文件夹写入并发数:第 0 步实测 16 路时 50 个文件约 1 s */
const POOL = 16
/** 一轮写回最多处理的脏键数。一轮持锁一次、提交一次修订号,大批导入不会长时间挡住其他写入 */
const ROUND = 200
/** 删原图时不知道扩展名(媒体信息文件也可能缺失)就逐个试;找不到的忽略 */
const KNOWN_EXTENSIONS = ['png', 'jpg', 'webp', 'avif', 'gif', 'bin']

export interface FlushOptions {
  libraryId: string
  /** 工作副本记得的文件夹修订号;与盘上的对不上 = 别处写过,停写 */
  expectedRevision: number
  writer: string
  appVersion: string
  limit?: number
}

export interface FlushResult {
  revision: number
  processed: number
  remaining: number
}

async function assertWritable(folder: FolderLibrary, options: FlushOptions): Promise<LibraryMarker> {
  const marker = await folder.readMarker()
  if (!marker) throw new FolderError('not-a-library')
  if (marker.kind !== 'library') throw new FolderError('snapshot')
  if (marker.libraryId !== options.libraryId) throw new FolderError('wrong-library')
  // 修订号对不上但最后提交者是自己(这份工作副本):上次提交成功、没来得及记下新修订号
  // (标签页恰好关了或提交后出错)。脏键在提交后才清,所以接着写一遍即可,不算冲突。
  if (marker.revision !== options.expectedRevision && marker.lastWriter !== options.writer) {
    throw new FolderError('conflict', [String(marker.revision), String(options.expectedRevision)])
  }
  return marker
}

/**
 * 写回一轮。调用方持有库的独占锁(期间不会有新的行改动),并在成功后记下新修订号。
 *
 * 顺序有讲究:
 *   1. 媒体信息与缩略图 —— 先于引用它们的记录,任何时刻盘上的记录都不会指向不存在的媒体信息
 *   2. 记录文件(写或删)与标签
 *   3. 标记文件 revision+1 —— 提交点
 *   4. 提交之后才删不再被引用的原图;提交前删,中途崩溃就留下指向已删原图的记录
 *   5. 清掉这一轮处理过的脏键
 * 每一步都按「当前状态」写,重复执行无害:任何一步失败,下次从头再来一遍即可。
 */
export async function flushRound(db: LibraryDatabase, folder: FolderLibrary, options: FlushOptions): Promise<FlushResult> {
  const all = await db.dirty.toCollection().primaryKeys()
  if (!all.length) return { revision: options.expectedRevision, processed: 0, remaining: 0 }
  const marker = await assertWritable(folder, options)

  /*
   * 分轮时的顺序:新增/仍在用的媒体 → 记录与标签 → 已释放的媒体。
   * 前一半保证引用新媒体的记录不会比媒体信息先提交;后一半保证被释放的媒体只在
   * 引用它的记录删除都落盘(同一轮或更早的轮次)之后才删 —— 一轮里出现已释放的媒体,
   * 说明排在它前面的记录键都已经在这一轮或之前处理完了。
   */
  const dirtyMedia = all.filter(key => key.startsWith('media:'))
  const mediaRows = await db.media.bulkGet(dirtyMedia.map(key => parseDirtyKey(key).key))
  const isWhole = (key: string) => parseDirtyKey(key).key === WHOLE_TABLE
  const liveMedia = dirtyMedia.filter((key, index) => mediaRows[index] || isWhole(key))
  const releasedMedia = dirtyMedia.filter((key, index) => !mediaRows[index] && !isWhole(key))
  const ordered = [...liveMedia, ...all.filter(key => !key.startsWith('media:')), ...releasedMedia]
  const keys = ordered.slice(0, options.limit ?? ROUND)

  const byTable = new Map<string, Set<string>>()
  for (const entry of keys) {
    const { table, key } = parseDirtyKey(entry)
    if (!byTable.has(table)) byTable.set(table, new Set())
    byTable.get(table)!.add(key)
  }

  // 1. 媒体
  const goneMedia: string[] = []
  const mediaKeys = byTable.get('media')
  if (mediaKeys) {
    const hashes = mediaKeys.has(WHOLE_TABLE)
      ? [...new Set([...(await db.media.toCollection().primaryKeys()), ...(await folder.listMediaHashes())])]
      : [...mediaKeys]
    const rows = await db.media.bulkGet(hashes)
    await mapPool(hashes, POOL, async (hash, index) => {
      const row = rows[index]
      if (!row) { goneMedia.push(hash); return }
      const { thumb, blob: _blob, ...info } = row
      await folder.writeMediaInfo(info)
      if (thumb.size) await folder.writeThumb(hash, thumb)
    })
  }

  // 2. 记录与标签
  for (const table of RECORD_TABLES) {
    const ids = byTable.get(table)
    if (!ids) continue
    const targets = ids.has(WHOLE_TABLE)
      ? [...new Set([...(await db.table(table).toCollection().primaryKeys()).map(Number), ...(await folder.listRecordIds(table)).map(Number)])]
      : [...ids].map(Number)
    const rows = await db.table(table).bulkGet(targets)
    await mapPool(targets, POOL, (id, index) => rows[index]
      ? folder.writeRecord(table, id, rows[index])
      : folder.deleteRecord(table, id))
  }
  if (byTable.has('tags')) await folder.writeTagsIfChanged(await db.tags.toArray())

  // 3. 提交
  const next: LibraryMarker = {
    ...marker,
    revision: marker.revision + 1,
    appVersion: options.appVersion,
    updatedAt: new Date().toISOString(),
    lastWriter: options.writer,
  }
  await folder.writeMarker(next)

  // 4. 提交后删无人引用的媒体。失败不回滚提交:多留几个文件只占地方,不会让库出错
  await mapPool(goneMedia, POOL, async hash => {
    try {
      const ext = await folder.readMediaInfo(hash).then(info => info?.ext ?? null, () => null)
      for (const candidate of ext ? [ext] : KNOWN_EXTENSIONS) await folder.deleteOriginal(hash, candidate)
      await folder.deleteThumb(hash)
      await folder.deleteMediaInfo(hash)
    } catch (error) {
      console.warn('[Folder] Could not remove media after commit:', hash, error)
    }
  })

  // 5.
  await db.dirty.bulkDelete(keys)
  return { revision: next.revision, processed: keys.length, remaining: await db.dirty.count() }
}

// ===== 从文件夹重建工作副本 =====

export interface FolderSnapshot {
  marker: LibraryMarker
  artistPages: ArtistPage[]
  aigcFolders: AIGCFolder[]
  artists: Artist[]
  aigcImages: AIGCImage[]
  canvases: Canvas[]
  media: MediaRecord[]
  tags: TagInfo[]
}

export interface ReadProgress { done: number; total: number }
export type FolderContents = Omit<FolderSnapshot, 'marker'>
export interface ReadOptions { thumbnailer?: Thumbnailer; onProgress?: (progress: ReadProgress) => void }

export async function readFolderSnapshot(folder: FolderLibrary, options: ReadOptions = {}): Promise<FolderSnapshot> {
  const marker = await folder.readMarker()
  if (!marker) throw new FolderError('not-a-library')
  return { marker, ...await readFolderContents(folder, options) }
}

/**
 * 读出文件夹里的全部记录与媒体信息,不看标记文件(备份导出时标记最后才写,写之前要先读回核对)。
 * 只读:缩略图缺了在内存里重新生成,不写回去 —— 备份快照是用只读权限打开的。
 */
export async function readFolderContents(folder: FolderLibrary, options: ReadOptions = {}): Promise<FolderContents> {
  const ids = new Map<RecordTable, string[]>()
  for (const table of RECORD_TABLES) ids.set(table, await folder.listRecordIds(table))
  const hashes = await folder.listMediaHashes()
  const total = [...ids.values()].reduce((sum, list) => sum + list.length, 0) + hashes.length
  let done = 0
  const tick = () => options.onProgress?.({ done: ++done, total })

  // 内容坏了(不是合法 JSON)的文件记下路径,读完一起报:界面要能告诉用户是哪几个文件
  const broken: string[] = []
  const parsed = async <T>(path: string, read: () => Promise<T | null>) => {
    try { return await read() } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      broken.push(path)
      return null
    }
  }
  const tables = {} as Record<RecordTable, unknown[]>
  for (const table of RECORD_TABLES) {
    const rows = await mapPool(ids.get(table)!, POOL, async id => {
      const row = await parsed(`records/${table}/${id}.json`, () => folder.readRecord<Record<string, unknown>>(table, id))
      tick()
      return row
    })
    tables[table] = rows.filter(row => row !== null)
  }

  const read = await mapPool(hashes, POOL, async hash => {
    const info = await parsed(`records/media/${hash}.json`, () => folder.readMediaInfo(hash))
    if (!info) { tick(); return null }
    let thumb: Blob | null = await folder.readThumb(hash)
    if (!thumb && options.thumbnailer) {
      // 缩略图文件丢了就从原图重新生成;原图也读不到就给空缩略图,网格里显示占位
      const original = await folder.originalFile(hash, info.ext)
      thumb = original ? await safeThumbnail(options.thumbnailer, original) : null
    }
    tick()
    return { ...info, thumb: thumb ?? EMPTY_THUMB() } as MediaRecord
  })
  const media = read.filter(record => record !== null)

  // 引用必须完整:写回保证媒体信息先于引用它的记录落盘,缺了说明文件夹被外部改过
  const known = new Set(media.map(record => record.hash))
  const missing: string[] = []
  for (const row of tables.aigcImages as AIGCImage[]) if (!known.has(row.mediaHash)) missing.push(`aigcImages/${row.id}`)
  for (const row of tables.artists as Artist[]) for (const hash of row.mediaHashes ?? []) if (!known.has(hash)) missing.push(`artists/${row.id}`)
  if (broken.length || missing.length) throw new FolderError('missing-file', [...broken, ...missing])

  return {
    artistPages: tables.artistPages as ArtistPage[],
    aigcFolders: tables.aigcFolders as AIGCFolder[],
    artists: tables.artists as Artist[],
    aigcImages: tables.aigcImages as AIGCImage[],
    canvases: tables.canvases as Canvas[],
    media,
    tags: await folder.readTags(),
  }
}

/**
 * 用文件夹快照整体替换工作副本,一个事务做完。标签计数按图片重算(与 reconcileTagsFromImages
 * 同语义:零引用的标签不保留),类型以文件夹里的 tags.json 为准。
 * 同一事务最后清空脏键 —— 刚从文件夹读进来的东西不需要写回去。
 *
 * meta(库编号、修订号、模式)与行在同一事务里换:否则中途失败会留下「行是旧库的、
 * 编号是新库的」工作副本,下次打开还会被当成已同步。
 */
export async function replaceWorkingCopy(db: LibraryDatabase, snapshot: FolderSnapshot, meta: MetaEntry[] = []) {
  const counts = new Map<string, number>()
  for (const image of snapshot.aigcImages) for (const tag of new Set(image.tags)) counts.set(tag, (counts.get(tag) ?? 0) + 1)
  const types = new Map(snapshot.tags.map(tag => [tag.name, tag.type]))
  const tags: Tag[] = [...counts].map(([name, count]) => ({ name, count, type: types.get(name) ?? 'auto' }) as Tag)

  await db.transaction('rw', [db.artists, db.artistPages, db.aigcImages, db.aigcFolders, db.tags, db.media, db.canvases, db.dirty, db.meta], async () => {
    await Promise.all([db.artists.clear(), db.artistPages.clear(), db.aigcImages.clear(), db.aigcFolders.clear(), db.tags.clear(), db.media.clear(), db.canvases.clear()])
    await db.artistPages.bulkAdd(snapshot.artistPages)
    await db.aigcFolders.bulkAdd(snapshot.aigcFolders)
    await db.media.bulkAdd(snapshot.media)
    await db.artists.bulkAdd(snapshot.artists)
    await db.aigcImages.bulkAdd(snapshot.aigcImages)
    await db.tags.bulkAdd(tags)
    await db.canvases.bulkAdd(snapshot.canvases)
    await db.dirty.clear()
    if (meta.length) await db.meta.bulkPut(meta)
  })
}

/**
 * 把整个工作副本标记为待写回(浏览器库迁到文件夹、新建文件夹库时用):
 * 之后照常 flush,写回路径只有一条。调用方的事务须包含全部记录表、media、tags 与 dirty。
 */
export async function markAllDirty(db: LibraryDatabase) {
  const entries: { key: string }[] = []
  for (const table of [...RECORD_TABLES, 'media'] as const) {
    for (const key of await db.table(table).toCollection().primaryKeys()) entries.push({ key: `${table}:${String(key)}` })
  }
  entries.push({ key: `tags:${WHOLE_TABLE}` })
  await db.dirty.bulkPut(entries)
}
