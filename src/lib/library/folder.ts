import type { BackupDirectory } from '@/lib/storage/directory'
import { writeFile } from '@/lib/storage/directory'
import type { MediaRecord, Tag } from '@/types'
import type { OriginalsBackend } from './media'
import { isSha256 } from './hash'

/*
 * 文件夹库的磁盘布局。文件夹是事实来源,IndexedDB 只是工作副本:
 *
 *   aigc-gallery-library.json      标记文件 + 修订号;写回最后写它,它就是提交点
 *   records/<table>/<id>.json      每条记录一个文件,改一条写一条
 *   records/media/<hash>.json      媒体的 MIME / 原文件名 / lastModified(文件本身只有字节)
 *   records/tags.json              标签名与类型;计数不存,由图片推导
 *   media/<前两位>/<hash>.<ext>    原图,标准 SHA-256 命名,可以用 sha256sum 独立核对
 *   thumbs/<前两位>/<hash>.webp    缩略图(IndexedDB 里也有一份,重建时不必重新生成)
 */

export const MARKER_FILE = 'aigc-gallery-library.json'
export const LIBRARY_FORMAT = 'aigc-gallery-library'
export const LIBRARY_VERSION = 2
/*
 * 画布排在最后:它引用画师与图片的 id。随 4.0.0 首发,所以没升 LIBRARY_VERSION;
 * 若推迟到已发布的格式之后再加,旧版会静默丢掉 records/canvases/,必须升版本号。
 */
export const RECORD_TABLES = ['artistPages', 'aigcFolders', 'artists', 'aigcImages', 'canvases'] as const
export type RecordTable = typeof RECORD_TABLES[number]

export interface LibraryMarker {
  format: typeof LIBRARY_FORMAT
  version: number
  /** snapshot = 备份导出的快照,不能当活库打开改写 */
  kind: 'library' | 'snapshot'
  libraryId: string
  revision: number
  appVersion: string
  updatedAt: string
  /** 最后一次提交者(每个浏览器工作副本一个编号),用来认出「提交了但没来得及记下修订号」的是自己 */
  lastWriter: string
  /** 只有备份快照有:导出时的清点数与设置 */
  snapshot?: SnapshotInfo
}

/**
 * 备份快照的清点数。记录是一条一个文件,少了一个文件读的时候察觉不到(活库里删记录就是删文件),
 * 所以导出时记下每张表有几条,导入时对数;媒体还有内容寻址兜底(文件名就是哈希)。
 */
export type SnapshotCounts = Record<RecordTable | 'media', number>
export interface SnapshotInfo {
  createdAt: string
  counts: SnapshotCounts
  /** SETTING_KEYS 那份设置。读回时逐项校验,不认识或不合法的项丢掉,不让整份备份恢复失败 */
  settings: Record<string, unknown>
}

export type MediaInfo = Omit<MediaRecord, 'thumb' | 'blob'>
export type TagInfo = Pick<Tag, 'name' | 'type'>

/** 浏览器 FileSystemDirectoryHandle 的最小结构子集(与备份目录同一个);测试里用内存实现 */
export type LibraryDirectory = BackupDirectory

export type FolderErrorCode = 'invalid-marker' | 'newer-format' | 'snapshot' | 'wrong-library' | 'conflict' | 'not-a-library' | 'missing-file' | 'occupied'
export class FolderError extends Error {
  constructor(public code: FolderErrorCode, public details: string[] = []) {
    super([code, ...details].join(': '))
    this.name = 'FolderError'
  }
}

const isNotFound = (error: unknown) => (error as { name?: string } | null)?.name === 'NotFoundError'
const shard = (hash: string) => hash.slice(0, 2)

/** JSON 里的日期是 ISO 字符串;记录里只有这两个日期字段 */
function reviveDates<T>(row: T): T {
  const value = row as Record<string, unknown>
  for (const key of ['createdAt', 'updatedAt']) {
    if (typeof value[key] === 'string') value[key] = new Date(value[key] as string)
  }
  return row
}

export function validateMarker(value: unknown): LibraryMarker {
  const marker = value as Partial<LibraryMarker> | null
  if (!marker || typeof marker !== 'object' || marker.format !== LIBRARY_FORMAT) throw new FolderError('invalid-marker')
  if (typeof marker.version !== 'number') throw new FolderError('invalid-marker', ['version'])
  // 更新的格式:旧版本看不懂就不碰,免得按旧规则改写把新数据写坏
  if (marker.version > LIBRARY_VERSION) throw new FolderError('newer-format', [String(marker.version)])
  if (marker.kind !== 'library' && marker.kind !== 'snapshot') throw new FolderError('invalid-marker', ['kind'])
  if (typeof marker.libraryId !== 'string' || !marker.libraryId) throw new FolderError('invalid-marker', ['libraryId'])
  if (!Number.isInteger(marker.revision) || marker.revision! < 0) throw new FolderError('invalid-marker', ['revision'])
  return marker as LibraryMarker
}

export class FolderLibrary {
  constructor(readonly root: LibraryDirectory) {}

  get name() { return this.root.name }

  private async dir(path: string[], create: boolean) {
    let current = this.root
    for (const part of path) current = await current.getDirectoryHandle(part, { create })
    return current
  }

  private async readText(path: string[], name: string): Promise<string | null> {
    try {
      const file = await (await (await this.dir(path, false)).getFileHandle(name)).getFile()
      return await file.text()
    } catch (error) {
      if (isNotFound(error)) return null
      throw error
    }
  }

  /**
   * 读 JSON 文件;不存在或是空文件都返回 null。空文件 = 新建时写入中断:getFileHandle({create})
   * 当场就在盘上建了一个 0 字节文件,内容要等 close 才原子替换进去。覆盖已有文件中断时
   * 旧内容原样保留,所以只有「从没写成功过」的文件会是空的,当它不存在是对的。
   */
  private async readJson<T>(path: string[], name: string): Promise<T | null> {
    const text = await this.readText(path, name)
    return text === null || !text.trim() ? null : JSON.parse(text) as T
  }

  private async write(path: string[], name: string, data: Blob | string) {
    await writeFile(await (await this.dir(path, true)).getFileHandle(name, { create: true }), data)
  }

  private async remove(path: string[], name: string) {
    try {
      await (await this.dir(path, false)).removeEntry(name)
    } catch (error) {
      if (!isNotFound(error)) throw error
    }
  }

  private async list(path: string[]): Promise<string[]> {
    let directory: LibraryDirectory
    try { directory = await this.dir(path, false) } catch (error) {
      if (isNotFound(error)) return []
      throw error
    }
    const names: string[] = []
    for await (const name of directory.keys()) names.push(name)
    return names
  }

  // ===== 标记文件 =====

  async readMarker(): Promise<LibraryMarker | null> {
    const text = await this.readText([], MARKER_FILE)
    // 建库时写标记中断:这个文件夹还不算库
    if (text === null || !text.trim()) return null
    let parsed: unknown
    try { parsed = JSON.parse(text) } catch { throw new FolderError('invalid-marker', ['json']) }
    return validateMarker(parsed)
  }

  async writeMarker(marker: LibraryMarker) {
    await this.write([], MARKER_FILE, JSON.stringify(marker, null, 2))
  }

  /** 文件夹是否为空(忽略系统生成的隐藏文件),决定「新建库」是直接用还是建子文件夹 */
  async isEmpty() {
    const names = await this.list([])
    return names.every(name => name.startsWith('.') || name === 'desktop.ini' || name === 'Thumbs.db')
  }

  async hasEntry(name: string) {
    return (await this.list([])).includes(name)
  }

  async child(name: string, create: boolean) {
    return new FolderLibrary(await this.root.getDirectoryHandle(name, { create }))
  }

  // ===== 记录 =====

  async writeRecord(table: RecordTable, id: number | string, row: unknown) {
    await this.write(['records', table], `${id}.json`, JSON.stringify(row))
  }

  async deleteRecord(table: RecordTable, id: number | string) {
    await this.remove(['records', table], `${id}.json`)
  }

  async listRecordIds(table: RecordTable): Promise<string[]> {
    return (await this.list(['records', table])).filter(name => name.endsWith('.json')).map(name => name.slice(0, -5))
  }

  /** 列表里有、读出来是空的(新建中断)返回 null,调用方当它不存在 */
  async readRecord<T>(table: RecordTable, id: string): Promise<T | null> {
    const row = await this.readJson<T>(['records', table], `${id}.json`)
    return row === null ? null : reviveDates(row)
  }

  // ===== 媒体 =====

  async writeMediaInfo(info: MediaInfo) {
    await this.write(['records', 'media'], `${info.hash}.json`, JSON.stringify(info))
  }

  async deleteMediaInfo(hash: string) {
    await this.remove(['records', 'media'], `${hash}.json`)
  }

  async listMediaHashes(): Promise<string[]> {
    return (await this.list(['records', 'media'])).filter(name => name.endsWith('.json')).map(name => name.slice(0, -5)).filter(isSha256)
  }

  async readMediaInfo(hash: string): Promise<MediaInfo | null> {
    return this.readJson<MediaInfo>(['records', 'media'], `${hash}.json`)
  }

  async originalFile(hash: string, ext: string): Promise<File | null> {
    try {
      return await (await (await this.dir(['media', shard(hash)], false)).getFileHandle(`${hash}.${ext}`)).getFile()
    } catch (error) {
      if (isNotFound(error)) return null
      throw error
    }
  }

  async writeOriginal(hash: string, ext: string, blob: Blob) {
    await this.write(['media', shard(hash)], `${hash}.${ext}`, blob)
  }

  async deleteOriginal(hash: string, ext: string) {
    await this.remove(['media', shard(hash)], `${hash}.${ext}`)
  }

  async readThumb(hash: string): Promise<Blob | null> {
    try {
      const file = await (await (await this.dir(['thumbs', shard(hash)], false)).getFileHandle(`${hash}.webp`)).getFile()
      return file.size ? file : null
    } catch (error) {
      if (isNotFound(error)) return null
      throw error
    }
  }

  async writeThumb(hash: string, blob: Blob) {
    await this.write(['thumbs', shard(hash)], `${hash}.webp`, blob)
  }

  async deleteThumb(hash: string) {
    await this.remove(['thumbs', shard(hash)], `${hash}.webp`)
  }

  // ===== 标签 =====

  async readTags(): Promise<TagInfo[]> {
    const parsed = await this.readJson<unknown>(['records'], 'tags.json')
    return Array.isArray(parsed)
      ? parsed.filter((tag): tag is TagInfo => typeof tag?.name === 'string' && (tag.type === 'auto' || tag.type === 'manual'))
      : []
  }

  /** 内容没变就不写:导入一批图只改计数时,标签文件不必跟着重写 */
  async writeTagsIfChanged(tags: TagInfo[]) {
    const text = JSON.stringify([...tags].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0).map(({ name, type }) => ({ name, type })))
    if (await this.readText(['records'], 'tags.json') === text) return false
    await this.write(['records'], 'tags.json', text)
    return true
  }

  /**
   * 清掉 Chrome 写入中断留下的 `*.crswap` 交换文件。它们只出现在写入时的同一目录里,
   * 不清只是占地方,所以打开库后在后台跑,不挡界面。
   */
  async cleanupSwapFiles() {
    const walk = async (path: string[]) => {
      for (const name of await this.list(path)) {
        if (name.endsWith('.crswap')) await this.remove(path, name)
        else if (!name.includes('.')) {
          try { await walk([...path, name]) } catch { /* 是文件不是目录,或已被删,跳过 */ }
        }
      }
    }
    await walk([])
  }
}

/** 文件夹模式的原图后端。删除不在这里做 —— 要等写回提交之后(见 sync.ts) */
export function folderOriginals(folder: FolderLibrary): OriginalsBackend {
  return {
    kind: 'folder',
    async store(record, blob) {
      const existing = await folder.originalFile(record.hash, record.ext)
      // 同名即同内容(文件名就是哈希);大小对得上就不重写,省掉一次整文件写入
      if (!existing || existing.size !== record.size) await folder.writeOriginal(record.hash, record.ext, blob)
      return undefined
    },
    async read(record) {
      const file = await folder.originalFile(record.hash, record.ext)
      if (!file) throw new FolderError('missing-file', [`media/${shard(record.hash)}/${record.hash}.${record.ext}`])
      // 盘上的文件按扩展名猜 MIME;按记录还原原来的类型与文件名(不复制字节,只是换个外壳)
      return new File([file], record.name ?? file.name, { type: record.type, lastModified: record.lastModified ?? file.lastModified })
    },
    async remove() {},
  }
}
