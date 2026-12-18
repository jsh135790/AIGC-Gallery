import type { LibraryDatabase } from '@/lib/db'
import { DEFAULT_SWATCH } from '@/lib/colors'
import type { AIGCFolder, AIGCImage, Artist, ArtistPage, Canvas, LegacyArtistFields, LegacyImageFields, MediaRecord, Tag } from '@/types'
import {
  addMissingMedia, browserOriginals, materializeMedia, prepareMedia,
  type OriginalsBackend, type PreparedMedia, type Thumbnailer,
} from '@/lib/library/media'
import { hashBlob, isSha256 } from '@/lib/library/hash'
import { mapPool } from '@/lib/library/pool'
import {
  FolderError, FolderLibrary, folderOriginals, LIBRARY_FORMAT, LIBRARY_VERSION, MARKER_FILE, RECORD_TABLES,
  type LibraryMarker, type MediaInfo, type RecordTable, type SnapshotCounts, type TagInfo,
} from '@/lib/library/folder'
import { readFolderContents, type FolderContents } from '@/lib/library/sync'
import { LibraryCoordinator, type KeyValueStorage } from './coordination'
import { BackupError, validateManifest } from './manifest'
import { resolveFile, type BackupDirectory } from './directory'
import { LAST_BACKUP_KEY, SETTING_KEYS, readSettings, restoreSettings, validSetting, type BackupSettings } from './settings'

/*
 * 备份 v2 = 一份完整、能单独使用的文件夹库快照(标记文件 kind: 'snapshot'),布局与活的文件夹库相同,
 * 见 lib/library/folder.ts。恢复 = 把快照导入到空库(当前模式的存储里)。
 * v1 备份(index.json 清单 + 按行编号的文件)只读:读出来转成同一份导入计划,走同一条导入路径。
 */

export interface BackupProgress {
  phase: 'snapshot' | 'writing' | 'checking' | 'restoring'
  done: number
  total: number
  bytesDone: number
  bytesTotal: number
  path?: string
}
export interface BackupOptions {
  signal?: AbortSignal
  onProgress?: (progress: BackupProgress) => void
}
export interface BackupSummary {
  format: 1 | 2
  createdAt: string
  appVersion: string
  images: number
  artists: number
  pages: number
  folders: number
  bytes: number
}
export interface InspectedBackup {
  directory: BackupDirectory
  summary: BackupSummary
  /** 核对时的指纹。确认恢复时重新读一遍,对不上说明用户看摘要的这段时间里备份被改过 */
  fingerprint: string
}

export function isInitialArtistPage(page: ArtistPage) {
  // 旧版本没有标记，只接受 id=1 且完全符合初始模板的未编辑分组。
  // 新版本修改分组会明确写 false，不能因为改回原名就被当作空库。
  return page.isBootstrap !== false && (page.isBootstrap === true || page.id === 1)
    && page.name === '默认分组' && page.icon === 'Folder' && page.sortOrder === 0
    && [DEFAULT_SWATCH, '#6366f1'].includes(page.color ?? '')
    && new Date(page.createdAt).getTime() === new Date(page.updatedAt).getTime()
}

export async function assertEmptyLibrary(db: LibraryDatabase) {
  const [artists, images, folders, tags, canvases, pages] = await Promise.all([
    db.artists.count(), db.aigcImages.count(), db.aigcFolders.count(), db.tags.count(), db.canvases.count(), db.artistPages.toArray(),
  ])
  // 只有便签的画布也是用户数据;恢复会按原 id 写回画布,跟现有的撞号
  if (artists || images || folders || tags || canvases || pages.length > 1 || (pages.length === 1 && !isInitialArtistPage(pages[0]))) {
    throw new BackupError('not-empty')
  }
}

function reviveDates<T extends { createdAt: unknown; updatedAt: unknown }>(row: T) {
  return { ...row, createdAt: new Date(row.createdAt as string), updatedAt: new Date(row.updatedAt as string) }
}

export interface BackupServiceOptions {
  /** 给缺缩略图的媒体(旧版画师样图、丢了缩略图文件的快照)生成缩略图;不给则显示占位 */
  thumbnailer?: Thumbnailer
  originals?: OriginalsBackend
}

type LegacyImageRow = AIGCImage & LegacyImageFields
type LegacyArtistRow = Artist & LegacyArtistFields

/** 旧形状里挂在行上的原图字段;v2 快照与导入后的行都不带 */
const LEGACY_MEDIA_KEYS = ['imageData', 'thumbnail', 'images', 'thumbnails'] as const
function withoutLegacyMedia<T extends object>(row: T) {
  const copy = { ...row } as Record<string, unknown>
  for (const key of LEGACY_MEDIA_KEYS) delete copy[key]
  return copy
}

/** 两种格式读出来都变成这个:行已是 v3 形状,媒体带着缩略图与来源 Blob(已逐个核对过哈希) */
interface ImportPlan {
  summary: BackupSummary
  fingerprint: string
  artistPages: ArtistPage[]
  aigcFolders: AIGCFolder[]
  artists: Artist[]
  aigcImages: AIGCImage[]
  /** v1 备份没有画布;v2 快照早于画布的也没有(读出来是空数组) */
  canvases: Canvas[]
  /** v1 清单带标签 id,保留它;v2 只有名称与类型 */
  tags: (TagInfo & { id?: number })[]
  media: PreparedMedia[]
  settings: BackupSettings
}

interface LibraryRead {
  createdAt: string
  settings: BackupSettings
  records: { artists: Artist[]; artistPages: ArtistPage[]; aigcImages: AIGCImage[]; aigcFolders: AIGCFolder[]; canvases: Canvas[]; tags: Tag[]; media: MediaRecord[] }
}

/** 原图可能很大,并发少一点;记录都是小 JSON,并发写才快(单文件约 60 ms,见第 0 步实测) */
const ORIGINAL_POOL = 4
const RECORD_POOL = 16

const mediaPath = (info: Pick<MediaInfo, 'hash' | 'ext'>) => `media/${info.hash.slice(0, 2)}/${info.hash}.${info.ext}`

/** 读快照时文件缺了 / 内容坏了,都报成「备份不完整」,带上是哪些文件 */
function snapshotReadError(error: unknown) {
  if (error instanceof FolderError && error.code === 'missing-file') return new BackupError('missing-file', error.details)
  if (error instanceof SyntaxError) return new BackupError('checksum-mismatch', ['records'])
  return error
}

function countsOf(contents: Record<RecordTable | 'media', unknown[]>): SnapshotCounts {
  return {
    artistPages: contents.artistPages.length, aigcFolders: contents.aigcFolders.length,
    artists: contents.artists.length, aigcImages: contents.aigcImages.length, canvases: contents.canvases.length,
    media: contents.media.length,
  }
}

/** 对数:与导出时记下的条数不一致的表,报成「目录 (实际/应有)」。只对导出时记了数的表(早于画布的快照没有 canvases) */
function shortTables(actual: SnapshotCounts, expected: SnapshotCounts) {
  return (Object.keys(expected) as (keyof SnapshotCounts)[])
    .filter(key => actual[key] !== expected[key])
    .map(key => `records/${key} (${actual[key]}/${expected[key]})`)
}

function sortById<T extends { id?: number }>(rows: T[]) {
  return [...rows].sort((a, b) => (a.id ?? 0) - (b.id ?? 0))
}

export class BackupService {
  private thumbnailer: Thumbnailer
  private originals: OriginalsBackend

  constructor(private db: LibraryDatabase, private storage: KeyValueStorage, private coordinator: LibraryCoordinator, options: BackupServiceOptions = {}) {
    this.thumbnailer = options.thumbnailer ?? (async () => { throw new Error('no thumbnailer') })
    this.originals = options.originals ?? browserOriginals
  }

  private tables() {
    return [this.db.artists, this.db.artistPages, this.db.aigcImages, this.db.aigcFolders, this.db.tags, this.db.canvases]
  }

  // ===== 导出 =====

  async create(parent: BackupDirectory, options: BackupOptions = {}) {
    const read = async (): Promise<LibraryRead> => {
      const createdAt = new Date().toISOString()
      options.onProgress?.({ phase: 'snapshot', done: 0, total: 0, bytesDone: 0, bytesTotal: 0 })
      const settings = readSettings(this.storage)
      const records = await this.db.transaction('r', [...this.tables(), this.db.media], async () => {
        const [artists, artistPages, aigcImages, aigcFolders, canvases, tags, media] = await Promise.all([
          this.db.artists.toArray(), this.db.artistPages.toArray(), this.db.aigcImages.toArray(), this.db.aigcFolders.toArray(),
          this.db.canvases.toArray(), this.db.tags.toArray(), this.db.media.toArray(),
        ])
        return { artists, artistPages, aigcImages, aigcFolders, canvases, tags, media }
      })
      return { createdAt, settings, records }
    }
    /*
     * 浏览器模式的原图是 IndexedDB 里不可变的 Blob:读完行就能放锁,备份期间照常浏览编辑。
     * 文件夹模式的原图是盘上的文件,放锁后一次删除 + 写回就能把正在复制的文件删掉,整段都在锁里。
     */
    if (this.originals.kind === 'folder') {
      return this.coordinator.maintain(async () => this.writeSnapshot(parent, await read(), options), options.signal)
    }
    return this.writeSnapshot(parent, await this.coordinator.maintain(read, options.signal), options)
  }

  private async writeSnapshot(parent: BackupDirectory, snapshot: LibraryRead, options: BackupOptions) {
    const { signal, onProgress } = options
    const { createdAt, settings, records } = snapshot

    // 1. 媒体清单。行可能还是旧形状(升级因空间不够暂停时):原图在行里,这里补算哈希 ——
    //    升级卡住的时候,恰恰最需要先备份一份
    const media = new Map<string, { info: MediaInfo; thumb: Blob; read: () => Promise<Blob> }>()
    for (const record of records.media) {
      const { thumb, blob: _blob, ...info } = record
      media.set(record.hash, { info, thumb, read: () => this.originals.read(record) })
    }
    const known = (hash: string, path: string) => {
      if (!media.has(hash)) throw new BackupError('invalid-backup', [path])
      return hash
    }
    const adopt = async (blob: unknown, path: string, thumbnail?: Blob) => {
      signal?.throwIfAborted()
      if (!(blob instanceof Blob)) throw new BackupError('invalid-backup', [path])
      const { record } = await prepareMedia(this.db, blob, { thumbnail })
      if (!media.has(record.hash)) {
        const { thumb, blob: _blob, ...info } = record
        media.set(record.hash, { info, thumb, read: async () => blob })
      }
      return record.hash
    }
    const artists: Artist[] = []
    for (const raw of records.artists) {
      const row = raw as LegacyArtistRow
      const mediaHashes: string[] = []
      if (Array.isArray(row.mediaHashes)) for (const hash of row.mediaHashes) mediaHashes.push(known(hash, `artists/${row.id}`))
      else for (const [index, blob] of (row.images ?? []).entries()) mediaHashes.push(await adopt(blob, `artists/${row.id}-${index + 1}`))
      artists.push({ ...withoutLegacyMedia(row), mediaHashes } as unknown as Artist)
    }
    const aigcImages: AIGCImage[] = []
    for (const raw of records.aigcImages) {
      const row = raw as LegacyImageRow
      const thumbnail = row.thumbnail instanceof Blob && row.thumbnail.size ? row.thumbnail : undefined
      const mediaHash = isSha256(row.mediaHash)
        ? known(row.mediaHash, `aigcImages/${row.id}`)
        : await adopt(row.imageData, `aigcImages/${row.id}`, thumbnail)
      aigcImages.push({ ...withoutLegacyMedia(row), mediaHash } as unknown as AIGCImage)
    }
    // 只导出有行引用的媒体
    const used = new Set([...artists.flatMap(row => row.mediaHashes), ...aigcImages.map(row => row.mediaHash)])
    const entries = [...media.values()].filter(entry => used.has(entry.info.hash))
    const tables: Record<RecordTable, { id?: number }[]> = { artistPages: records.artistPages, aigcFolders: records.aigcFolders, artists, aigcImages, canvases: records.canvases }
    const counts = countsOf({ ...tables, media: entries })
    signal?.throwIfAborted()

    // 2. 目录
    const name = `backup-${createdAt.replace(/[:.]/g, '-')}-${crypto.randomUUID().slice(0, 8)}`
    try {
      await parent.getDirectoryHandle(name)
      throw new BackupError('directory-exists', [name])
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'NotFoundError')) throw error
    }
    const directory = await parent.getDirectoryHandle(name, { create: true })
    const folder = new FolderLibrary(directory)

    // 3. 原图(写完读回重算哈希)、缩略图、媒体信息
    const rows = RECORD_TABLES.flatMap(table => tables[table].map(row => ({ table, row })))
    const total = entries.length + rows.length
    const bytesTotal = entries.reduce((sum, entry) => sum + entry.info.size, 0)
    let done = 0
    let bytesDone = 0
    const tick = (path: string, bytes = 0) => {
      bytesDone += bytes
      onProgress?.({ phase: 'writing', done: ++done, total, bytesDone, bytesTotal, path })
    }
    onProgress?.({ phase: 'writing', done: 0, total, bytesDone: 0, bytesTotal })
    await mapPool(entries, ORIGINAL_POOL, async ({ info, thumb, read }) => {
      signal?.throwIfAborted()
      const blob = await read()
      const path = mediaPath(info)
      await folder.writeOriginal(info.hash, info.ext, blob)
      const saved = await folder.originalFile(info.hash, info.ext)
      if (!saved || saved.size !== info.size || await hashBlob(saved) !== info.hash) throw new BackupError('checksum-mismatch', [path])
      if (thumb.size) await folder.writeThumb(info.hash, thumb)
      await folder.writeMediaInfo(info)
      tick(path, info.size)
    })

    // 4. 记录与标签
    await mapPool(rows, RECORD_POOL, async ({ table, row }) => {
      signal?.throwIfAborted()
      await folder.writeRecord(table, row.id!, row)
      tick(`records/${table}/${row.id}.json`)
    })
    await folder.writeTagsIfChanged(records.tags.map(({ name, type }) => ({ name, type })))

    // 5. 读回核对:每条记录都解析得出、条数对得上。标记文件最后写,它就是完成点
    signal?.throwIfAborted()
    onProgress?.({ phase: 'checking', done: 0, total: 0, bytesDone, bytesTotal })
    let readBack: FolderContents
    try { readBack = await readFolderContents(folder) } catch (error) {
      const failure = snapshotReadError(error)
      throw failure instanceof BackupError ? new BackupError('checksum-mismatch', failure.details) : failure
    }
    const short = shortTables(countsOf(readBack), counts)
    if (short.length) throw new BackupError('checksum-mismatch', short)
    const marker: LibraryMarker = {
      format: LIBRARY_FORMAT, version: LIBRARY_VERSION, kind: 'snapshot',
      libraryId: crypto.randomUUID(), revision: 0, appVersion: __APP_VERSION__, updatedAt: createdAt, lastWriter: '',
      snapshot: { createdAt, counts, settings },
    }
    signal?.throwIfAborted()
    await folder.writeMarker(marker)
    const savedMarker = await folder.readMarker().catch(() => null)
    if (JSON.stringify(savedMarker) !== JSON.stringify(marker)) throw new BackupError('checksum-mismatch', [MARKER_FILE])

    // 标记写完并核验后就是完成点，之后的取消不能把完整备份误报为失败。
    let historySaved = true
    try { this.storage.setItem(LAST_BACKUP_KEY, JSON.stringify({ createdAt, name })) } catch { historySaved = false }
    const summary: BackupSummary = {
      format: 2, createdAt, appVersion: __APP_VERSION__,
      images: counts.aigcImages, artists: counts.artists, pages: counts.artistPages, folders: counts.aigcFolders, bytes: bytesTotal,
    }
    return { directory, summary, historySaved }
  }

  // ===== 读取与核对 =====

  /** 读出备份并逐个核对原图,转成导入计划。不写任何东西:备份目录是只读打开的 */
  private async readPlan(directory: BackupDirectory, options: BackupOptions): Promise<ImportPlan> {
    options.signal?.throwIfAborted()
    const folder = new FolderLibrary(directory)
    let marker: LibraryMarker | null
    try { marker = await folder.readMarker() } catch (error) {
      if (error instanceof FolderError && error.code === 'newer-format') throw new BackupError('unsupported-version', error.details)
      if (error instanceof FolderError) throw new BackupError('invalid-backup', [MARKER_FILE])
      throw error
    }
    if (!marker) return this.readV1Plan(directory, options)
    // 活的图库文件夹不能当备份恢复:恢复会复制出一份,两边从此各改各的
    if (marker.kind !== 'snapshot') throw new BackupError('live-library')
    if (!marker.snapshot) throw new BackupError('invalid-backup', [MARKER_FILE])
    return this.readSnapshotPlan(folder, marker, options)
  }

  private async readSnapshotPlan(folder: FolderLibrary, marker: LibraryMarker, options: BackupOptions): Promise<ImportPlan> {
    const { signal, onProgress } = options
    const info = marker.snapshot!
    let contents: FolderContents
    try {
      contents = await readFolderContents(folder, {
        thumbnailer: this.thumbnailer,
        onProgress: progress => onProgress?.({ phase: 'checking', ...progress, bytesDone: 0, bytesTotal: 0 }),
      })
    } catch (error) { throw snapshotReadError(error) }
    const short = shortTables(countsOf(contents), info.counts)
    if (short.length) throw new BackupError('missing-file', short)

    // 原图逐个重算哈希:文件名就是哈希,对得上就是导出时那份字节
    const source = folderOriginals(folder)
    const failures: string[] = []
    const bytesTotal = contents.media.reduce((sum, record) => sum + record.size, 0)
    let done = 0
    let bytesDone = 0
    const media = await mapPool(contents.media, ORIGINAL_POOL, async record => {
      signal?.throwIfAborted()
      const path = mediaPath(record)
      let blob: Blob | undefined
      try {
        blob = await source.read(record)
        if (blob.size !== record.size || await hashBlob(blob) !== record.hash) { failures.push(path); blob = undefined }
      } catch (error) {
        if (!(error instanceof FolderError)) throw error
        failures.push(`${path} (NotFoundError)`)
      }
      bytesDone += record.size
      onProgress?.({ phase: 'checking', done: ++done, total: contents.media.length, bytesDone, bytesTotal, path })
      return { record, source: blob! }
    })
    signal?.throwIfAborted()
    if (failures.length) throw new BackupError('checksum-mismatch', failures)

    const rows = {
      artistPages: sortById(contents.artistPages), aigcFolders: sortById(contents.aigcFolders),
      artists: sortById(contents.artists), aigcImages: sortById(contents.aigcImages), canvases: sortById(contents.canvases),
    }
    const infos = [...contents.media].sort((a, b) => a.hash.localeCompare(b.hash)).map(({ thumb: _thumb, blob: _blob, ...rest }) => rest)
    // 设置逐项校验:不认识或不合法的项保持本机现值,不让一项坏设置拖垮整份恢复
    const settings = Object.fromEntries(SETTING_KEYS.map(key => [key,
      key in info.settings && validSetting(key, info.settings[key]) ? info.settings[key] : this.storage.getItem(key)])) as BackupSettings
    const fingerprint = await hashBlob(new Blob([JSON.stringify({ marker, rows, infos, tags: contents.tags })]))
    return {
      summary: {
        format: 2, createdAt: info.createdAt, appVersion: marker.appVersion,
        images: rows.aigcImages.length, artists: rows.artists.length, pages: rows.artistPages.length, folders: rows.aigcFolders.length,
        bytes: bytesTotal,
      },
      fingerprint, ...rows, tags: contents.tags, media, settings,
    }
  }

  /** v1:index.json 清单逐文件带 SHA-256。核对后转成与 v2 相同的导入计划 */
  private async readV1Plan(directory: BackupDirectory, options: BackupOptions): Promise<ImportPlan> {
    const { signal, onProgress } = options
    let raw: string
    try { raw = await (await (await directory.getFileHandle('index.json')).getFile()).text() }
    catch (error) {
      if (error instanceof DOMException && error.name === 'NotFoundError') throw new BackupError('missing-file', ['index.json'])
      throw error
    }
    let manifest: unknown
    try { manifest = JSON.parse(raw) } catch { throw new BackupError('invalid-backup', ['index.json']) }
    validateManifest(manifest)
    const blobs = new Map<string, Blob>()
    const failures: string[] = []
    const bytesTotal = manifest.files.reduce((sum, file) => sum + file.size, 0)
    let bytesDone = 0
    for (let i = 0; i < manifest.files.length; i++) {
      const file = manifest.files[i]
      signal?.throwIfAborted()
      onProgress?.({ phase: 'checking', done: i, total: manifest.files.length, bytesDone, bytesTotal, path: file.path })
      try {
        const blob = await (await resolveFile(directory, file.path)).getFile()
        if (blob.size !== file.size || await hashBlob(blob) !== file.sha256) failures.push(file.path)
        else {
          // 文件系统按扩展名猜的 MIME 可能与原 Blob 不同，恢复时以清单为准。
          blobs.set(file.path, file.name === undefined
            ? blob.slice(0, blob.size, file.type)
            : new File([blob], file.name, { type: file.type, lastModified: file.lastModified }))
        }
      } catch (error) {
        if (error instanceof DOMException && error.name === 'NotFoundError') failures.push(`${file.path} (NotFoundError)`)
        else throw error
      }
      bytesDone += file.size
      onProgress?.({ phase: 'checking', done: i + 1, total: manifest.files.length, bytesDone, bytesTotal, path: file.path })
    }
    signal?.throwIfAborted()
    if (failures.length) throw new BackupError('checksum-mismatch', failures)

    // 清单里有每个文件的哈希,就是内容寻址的键;图片在前,共用字节时沿用图片自带的缩略图
    const hashes = new Map(manifest.files.map(file => [file.path, file.sha256]))
    const media = new Map<string, PreparedMedia>()
    const adopt = async (path: string, thumbnail?: Blob) => {
      const hash = hashes.get(path)
      const blob = blobs.get(path)
      if (!hash || !blob) throw new BackupError('invalid-backup', [path])
      if (!media.has(hash)) media.set(hash, await prepareMedia(this.db, blob, { hash, thumbnail, thumbnailer: this.thumbnailer }))
      return hash
    }
    const aigcImages: AIGCImage[] = []
    for (const row of manifest.tables.aigcImages) {
      const thumbnail = blobs.get(row.thumbnail)
      const mediaHash = await adopt(row.imageData, thumbnail?.size ? thumbnail : undefined)
      aigcImages.push({ ...withoutLegacyMedia(reviveDates(row)), mediaHash } as unknown as AIGCImage)
    }
    const artists: Artist[] = []
    for (const row of manifest.tables.artists) {
      const mediaHashes: string[] = []
      for (const path of row.images) mediaHashes.push(await adopt(path))
      artists.push({ ...withoutLegacyMedia(reviveDates(row)), mediaHashes } as unknown as Artist)
    }
    return {
      summary: {
        format: 1, createdAt: manifest.createdAt, appVersion: manifest.appVersion,
        images: aigcImages.length, artists: artists.length,
        pages: manifest.tables.artistPages.length, folders: manifest.tables.aigcFolders.length, bytes: bytesTotal,
      },
      fingerprint: await hashBlob(new Blob([raw])),
      artistPages: manifest.tables.artistPages.map(reviveDates) as ArtistPage[],
      aigcFolders: manifest.tables.aigcFolders.map(reviveDates) as AIGCFolder[],
      artists, aigcImages, canvases: [],
      tags: manifest.tables.tags.map(({ id, name, type }) => ({ id, name, type })),
      media: [...media.values()],
      settings: manifest.settings,
    }
  }

  async inspect(directory: BackupDirectory, options: BackupOptions = {}): Promise<InspectedBackup> {
    const { summary, fingerprint } = await this.readPlan(directory, options)
    return { directory, summary, fingerprint }
  }

  async checkEmpty() {
    return this.db.transaction('r', this.tables(), () => assertEmptyLibrary(this.db))
  }

  // ===== 恢复 =====

  async restore(inspected: InspectedBackup, options: BackupOptions = {}) {
    const { signal, onProgress } = options
    return this.coordinator.maintain(async () => {
      await this.checkEmpty()
      // 用户看摘要时可能改动了备份文件；提交前重新读取并核对，确保恢复的是刚才那份。
      const plan = await this.readPlan(inspected.directory, options)
      if (plan.fingerprint !== inspected.fingerprint) throw new BackupError('backup-changed')
      signal?.throwIfAborted()

      /*
       * 原图先落到当前模式的存储里,再一个事务写行。文件夹模式写进库文件夹并读回核对;
       * 行事务里的 media / 记录变更由跟踪中间件记进 dirty,之后照常写回 —— 写回路径只有一条。
       * 事务失败时库文件夹里会多出没有记录引用的原图:只占地方,同样的字节再导入时会复用。
       */
      const records = await materializeMedia(this.db, this.originals, plan.media)
      if (this.originals.kind === 'folder') {
        await mapPool(records, ORIGINAL_POOL, async record => {
          signal?.throwIfAborted()
          const saved = await this.originals.read(record)
          if (saved.size !== record.size || await hashBlob(saved) !== record.hash) throw new BackupError('checksum-mismatch', [mediaPath(record)])
        })
      }
      signal?.throwIfAborted()

      // 图片关系是事实来源，标签计数按恢复后的图片重算；清单里的零计数标签也属于用户数据，保留。
      const counts = new Map<string, number>()
      for (const image of plan.aigcImages) for (const tag of new Set(image.tags)) counts.set(tag, (counts.get(tag) ?? 0) + 1)
      const explicitIds = plan.tags.some(tag => tag.id !== undefined)
      // 避免让新增标签抢到后续显式 ID；先确定备份中最大的标签 ID。
      let nextTagId = plan.tags.reduce((max, tag) => Math.max(max, tag.id ?? 0), 0) + 1
      const tags: Tag[] = plan.tags.map(tag => ({ ...tag, count: counts.get(tag.name) ?? 0 }))
      const knownNames = new Set(tags.map(tag => tag.name))
      for (const [name, count] of counts) {
        if (!knownNames.has(name)) tags.push({ ...(explicitIds ? { id: nextTagId++ } : {}), name, type: 'auto', count })
      }

      const total = plan.artists.length + plan.aigcImages.length + plan.artistPages.length + plan.aigcFolders.length + plan.canvases.length + tags.length
      let done = 0
      this.coordinator.invalidateBeforeRestore()
      let detachAbort: (() => void) | undefined
      try {
        await this.db.transaction('rw', [...this.tables(), this.db.media], async tx => {
          const abort = () => { try { tx.abort() } catch { /* 已经完成的事务无需再中止。 */ } }
          signal?.addEventListener('abort', abort, { once: true })
          detachAbort = () => signal?.removeEventListener('abort', abort)
          signal?.throwIfAborted()
          await assertEmptyLibrary(this.db)
          await this.db.artistPages.clear()
          await addMissingMedia(this.db, records)
          const batches = [
            [this.db.artistPages, plan.artistPages], [this.db.aigcFolders, plan.aigcFolders],
            [this.db.artists, plan.artists], [this.db.aigcImages, plan.aigcImages], [this.db.tags, tags],
            [this.db.canvases, plan.canvases],
          ] as const
          for (const [table, rows] of batches) {
            for (const row of rows) {
              signal?.throwIfAborted()
              // 不在事务里读取文件、计算哈希或等待定时器；否则 IndexedDB 会提前提交。
              await table.add(row as never)
              onProgress?.({ phase: 'restoring', done: ++done, total, bytesDone: 0, bytesTotal: 0 })
            }
          }
          signal?.throwIfAborted()
        })
      } catch (error) {
        this.coordinator.acknowledgeFailedRestore()
        if (signal?.aborted) signal.throwIfAborted()
        throw error
      } finally { detachAbort?.() }
      return { settings: plan.settings, failedSettings: restoreSettings(this.storage, plan.settings) }
    }, signal)
  }

  retrySettings(settings: BackupSettings) { return restoreSettings(this.storage, settings) }
}
