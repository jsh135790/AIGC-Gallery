import Dexie, { type EntityTable } from 'dexie'
import { toRaw } from 'vue'
import type { Artist, ArtistPage, AIGCImage, AIGCFolder, Tag, MediaRecord, Canvas } from '@/types'
import { createTrackingMiddleware, type DirtyEntry } from '@/lib/library/tracking'

/** 只存本机的库状态(存储模式、库编号、升级进度等);不进备份,也不进 SETTING_KEYS */
export interface MetaEntry {
  key: string
  value: unknown
}

export type LibraryDatabase = Dexie & {
  artists: EntityTable<Artist, 'id'>
  artistPages: EntityTable<ArtistPage, 'id'>
  aigcImages: EntityTable<AIGCImage, 'id'>
  aigcFolders: EntityTable<AIGCFolder, 'id'>
  tags: EntityTable<Tag, 'id'>
  media: EntityTable<MediaRecord, 'hash'>
  meta: EntityTable<MetaEntry, 'key'>
  /** 文件夹模式下还没写回文件夹的行(见 lib/library/tracking.ts) */
  dirty: EntityTable<DirtyEntry, 'key'>
  canvases: EntityTable<Canvas, 'id'>
}

/** 每个库实例一份开关:文件夹模式打开,浏览器模式关闭(不记账,零开销) */
const folderTracking = new WeakMap<Dexie, boolean>()
export function setFolderTracking(db: LibraryDatabase, enabled: boolean) {
  folderTracking.set(db, enabled)
}
export function isFolderTracking(db: LibraryDatabase) {
  return folderTracking.get(db) === true
}

export function createLibraryDatabase(name: string): LibraryDatabase {
  const db = new Dexie(name) as LibraryDatabase
  db.use(createTrackingMiddleware(() => folderTracking.get(db) === true))

  db.version(1).stores({
    artists: '++id, name, prompt, category, rating, isFavorite, createdAt',
    aigcImages: '++id, folderId, filename, source, isFavorite, createdAt, *tags',
    aigcFolders: '++id, name, sortOrder, createdAt',
    tags: '++id, &name, type, count',
  })

  // v2: introduce per-page grouping for artists
  // - new table `artistPages` (one row per user-defined tab)
  // - new index `pageId` on artists
  // Migration creates a default page and assigns every existing artist to it,
  // so users that already added artists keep all their data on the "默认分组" tab.
  db.version(2)
    .stores({
      artists: '++id, name, prompt, category, rating, isFavorite, createdAt, pageId',
      artistPages: '++id, sortOrder, createdAt',
      aigcImages: '++id, folderId, filename, source, isFavorite, createdAt, *tags',
      aigcFolders: '++id, name, sortOrder, createdAt',
      tags: '++id, &name, type, count',
    })
    .upgrade(async (tx) => {
      const now = new Date()
      const defaultPageId = await tx.table('artistPages').add({
        name: '默认分组',
        isBootstrap: true,
        color: '#6366f1',
        icon: 'Folder',
        sortOrder: 0,
        createdAt: now,
        updatedAt: now,
      })
      await tx
        .table('artists')
        .toCollection()
        .modify({ pageId: defaultPageId })
    })

  /*
   * v3:原图与缩略图搬出行,进按内容哈希寻址的 `media` 表;行里只留 mediaHash(es)。
   * 这里**只建表建索引**,不搬数据:搬数据要算哈希,而 IndexedDB 事务里 await 非 IDB 操作
   * 会让事务提前提交。真正的搬迁由 lib/library/upgrade.ts 在打开后分批完成(可续跑)。
   */
  db.version(3).stores({
    artists: '++id, name, prompt, category, rating, isFavorite, createdAt, pageId, *mediaHashes',
    artistPages: '++id, sortOrder, createdAt',
    aigcImages: '++id, folderId, filename, source, isFavorite, createdAt, *tags, mediaHash',
    aigcFolders: '++id, name, sortOrder, createdAt',
    tags: '++id, &name, type, count',
    media: '&hash',
    meta: '&key',
    dirty: '&key',
  })

  /*
   * v4:无限画布。一张画布一行,节点整组存在行里(雏形规模很小,一行几十个节点)。
   * 视口(平移、缩放)不进行,存 localStorage —— 否则每次滚动都会让文件夹写回。
   */
  db.version(4).stores({
    artists: '++id, name, prompt, category, rating, isFavorite, createdAt, pageId, *mediaHashes',
    artistPages: '++id, sortOrder, createdAt',
    aigcImages: '++id, folderId, filename, source, isFavorite, createdAt, *tags, mediaHash',
    aigcFolders: '++id, name, sortOrder, createdAt',
    tags: '++id, &name, type, count',
    media: '&hash',
    meta: '&key',
    dirty: '&key',
    canvases: '++id, updatedAt',
  })

  return db
}

const db = createLibraryDatabase('aigc-gallery')

export { db }

/*
 * IndexedDB 用结构化克隆存值,而结构化克隆克隆不了 Vue 的 reactive proxy
 * (抛 DataCloneError)。这个函数存在的唯一理由就是让对象能被写进去,所以放在 db 模块。
 *
 * **必须是深度的**。旧实现只对顶层 `toRaw`:
 *   `{ ...(img.parameters ?? {}) }` 逐值读出来的嵌套数组仍然是 proxy,
 *   新建的 plain object 让顶层 `toRaw` 成了空操作 —— `update()` 抛 DataCloneError,
 *   而调用处一个 `catch {}` 把它咽下去,于是内存里改了、库里没改,报告还说"回补 0 条"。
 */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** 递归解包 reactive proxy。Blob / File / Date 等结构化克隆原生支持的类型原样返回 */
export function stripProxy<T>(value: T): T {
  const raw = toRaw(value)

  if (Array.isArray(raw)) {
    return raw.map(item => stripProxy(item)) as unknown as T
  }

  /*
   * 只有 plain object 才往下走。Blob / File / Date / 类型化数组本来就可克隆,
   * 拆成键值对反而会把它们变成空对象 —— 原图会静默变成 `{}`。
   */
  if (!isPlainObject(raw)) return raw as T

  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(raw)) {
    out[key] = stripProxy(item)
  }
  return out as T
}
