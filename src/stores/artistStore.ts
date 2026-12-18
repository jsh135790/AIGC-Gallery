import { defineStore } from 'pinia'
import { ref, computed, watch } from 'vue'
import { db, stripProxy } from '@/lib/db'
import { DEFAULT_SWATCH } from '@/lib/colors'
import { coordinatedWrite } from '@/lib/storage/coordination'
import { librarySession } from '@/lib/library/runtime'
import { bootstrapArtistPage } from '@/lib/library/bootstrap'
import {
  addMissingMedia, materializeMedia, prepareMedia, releaseUnreferenced, removeReleased,
  type PreparedMedia,
} from '@/lib/library/media'
import { originals, thumbnailer } from '@/lib/library/runtime'
import { notifyCanvasesRewritten, tombstoneReferences } from '@/lib/canvas/references'
import { ARTIST_CATEGORIES } from '@/types'
import type { Artist, ArtistPage, MediaRecord, SortOrder } from '@/types'

/**
 * 保存画师时的样图清单,按显示顺序:字符串是已在库里的媒体哈希(保留),Blob 是新选的文件。
 * 表单不必知道哈希怎么算,store 在这里把新文件变成媒体。
 */
export type ArtistMediaInput = (string | Blob)[]
export type ArtistDraft = Omit<Artist, 'id' | 'createdAt' | 'updatedAt' | 'pageId' | 'mediaHashes'> & {
  pageId?: number | null
  media: ArtistMediaInput
}

const DEFAULT_PAGE_COLOR = DEFAULT_SWATCH
const SELECTED_PAGE_KEY = 'artistGallery.selectedPageId'

/**
 * 用户发起的写入:先确认文件夹可写(文件夹模式下可能当场弹授权),再排进跨标签页写锁。
 * ensureWritable 必须是第一个调用 —— 授权请求要赶在点击的用户激活过期之前。
 */
function userWrite<A extends unknown[], R>(operation: (...args: A) => Promise<R>) {
  const write = coordinatedWrite(operation)
  return (...args: A) => librarySession.ensureWritable().then(() => write(...args))
}

export const useArtistStore = defineStore('artist', () => {
  const artists = ref<Artist[]>([])
  const pages = ref<ArtistPage[]>([])
  const selectedPageId = ref<number | null>(null)
  const searchQuery = ref('')
  const selectedCategory = ref<string>('all')
  const sortField = ref<'createdAt' | 'name' | 'rating'>('createdAt')
  const sortOrder = ref<SortOrder>('desc')
  const showFavoritesOnly = ref(false)
  const isLoading = ref(false)

  // Persist selected page across sessions
  watch(selectedPageId, (id) => {
    if (id != null) {
      try { localStorage.setItem(SELECTED_PAGE_KEY, String(id)) } catch { /* ignore */ }
    }
  })

  const sortedPages = computed(() =>
    [...pages.value].sort((a, b) => a.sortOrder - b.sortOrder)
  )

  /** Artist count per page id, derived for sidebar/tab badge. */
  const pageCounts = computed<Record<number, number>>(() => {
    const counts: Record<number, number> = {}
    for (const p of pages.value) {
      if (p.id != null) counts[p.id] = 0
    }
    for (const a of artists.value) {
      if (a.pageId != null && counts[a.pageId] != null) counts[a.pageId]++
    }
    return counts
  })

  const filteredArtists = computed(() => {
    // 1) restrict to selected page
    let result = selectedPageId.value == null
      ? [...artists.value]
      : artists.value.filter(a => a.pageId === selectedPageId.value)

    if (showFavoritesOnly.value) {
      result = result.filter(a => a.isFavorite)
    }

    if (selectedCategory.value !== 'all') {
      result = result.filter(a => a.category === selectedCategory.value)
    }

    if (searchQuery.value.trim()) {
      const q = searchQuery.value.toLowerCase().trim()
      result = result.filter(a =>
        a.name.toLowerCase().includes(q) ||
        a.prompt.toLowerCase().includes(q) ||
        a.tags.some(t => t.toLowerCase().includes(q))
      )
    }

    result.sort((a, b) => {
      let cmp = 0
      if (sortField.value === 'name') {
        cmp = a.name.localeCompare(b.name)
      } else if (sortField.value === 'rating') {
        cmp = (a.rating || 0) - (b.rating || 0)
      } else {
        cmp = new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
      }
      return sortOrder.value === 'desc' ? -cmp : cmp
    })

    return result
  })

  const BUILTIN_CATEGORIES = new Set<string>(ARTIST_CATEGORIES)

  /** 内置分类按固定顺序在前、自定义分类按本地化排序在后;永远在新数组上排,不动 ARTIST_CATEGORIES */
  function orderCategories(present: Set<string>) {
    const custom = [...present].filter(c => !BUILTIN_CATEGORIES.has(c)).sort((a, b) => a.localeCompare(b))
    return [...ARTIST_CATEGORIES.filter(c => present.has(c)), ...custom]
  }

  /** Categories within the current page only(筛选器用)。 */
  const categories = computed(() => {
    const source = selectedPageId.value == null
      ? artists.value
      : artists.value.filter(a => a.pageId === selectedPageId.value)
    const present = new Set(source.map(a => a.category).filter(Boolean))
    return ['all', ...orderCategories(present)]
  })

  /**
   * 表单选项:九个内置全部保留(零画师也在),再加全库出现过的自定义值 —— 跨分组复用同一个自定义分类。
   * 分类即数据:没有独立的分类表,自定义分类只活在画师行上,最后一个画师改走它就消失(同标签)。
   */
  const categoryOptions = computed(() => {
    const present = new Set<string>(ARTIST_CATEGORIES)
    for (const a of artists.value) if (a.category) present.add(a.category)
    return orderCategories(present)
  })

  // 切分组 / 删掉某分类最后一个画师之后,选中的分类不在列表里了 → 回「全部」,否则列表会无声清空
  watch(categories, list => {
    if (selectedCategory.value !== 'all' && !list.includes(selectedCategory.value)) selectedCategory.value = 'all'
  })

  // ===== Pages =====

  async function loadPages() {
    // 两个空库页面同时启动时也只能创建一个默认分组，否则会误判成非空库。
    const loaded = await db.transaction('rw', db.artistPages, async () => {
      let stored = await db.artistPages.toArray()
      let createdId: number | null = null
      // 文件夹库建库时就带着默认分组;没连上文件夹时不补建(补了也写不回去)
      if (stored.length === 0 && librarySession.canWriteInBackground()) {
        createdId = (await db.artistPages.add(bootstrapArtistPage())) as number
        stored = await db.artistPages.toArray()
      }
      return { stored, createdId: createdId ?? null }
    })
    pages.value = loaded.stored
    return loaded.createdId
  }

  async function addPage(data: { name: string; color?: string; icon?: string }) {
    const now = new Date()
    const maxOrder = pages.value.reduce((m, p) => Math.max(m, p.sortOrder), -1)
    const id = await db.artistPages.add({
      name: data.name,
      color: data.color || DEFAULT_PAGE_COLOR,
      icon: data.icon || 'Folder',
      sortOrder: maxOrder + 1,
      createdAt: now,
      updatedAt: now,
    } as ArtistPage)
    pages.value = await db.artistPages.toArray()
    return id as number
  }

  /*
   * 以下写操作全部是「先改内存、再写库」的乐观更新,与 aigcStore 同形:
   * 每一处都先留快照,DB 抛错(配额、结构化克隆失败)时把内存恢复原样再往上抛。
   * 少了这一步的表现是:界面显示改动成功,刷新后无声复原 —— 删除画师尤其致命。
   */
  async function updatePage(id: number, data: Partial<ArtistPage>) {
    data = { ...data, isBootstrap: false }
    const now = new Date()
    const page = pages.value.find(p => p.id === id)
    const snapshot = page ? { ...page } : undefined
    if (page) Object.assign(page, data, { updatedAt: now })

    try {
      await db.artistPages.update(id, { ...stripProxy(data), updatedAt: now })
    } catch (error) {
      if (page && snapshot) Object.assign(page, snapshot)
      throw error
    }
  }

  /**
   * Delete a page. Refuses to delete the very last page.
   * Surviving artists are moved to the first remaining page (by sortOrder).
   */
  async function deletePage(id: number): Promise<{ ok: boolean; reason?: 'last' }> {
    if (pages.value.length <= 1) return { ok: false, reason: 'last' }

    const remaining = sortedPages.value.filter(p => p.id !== id)
    const fallbackId = remaining[0]?.id
    if (fallbackId == null) return { ok: false, reason: 'last' }

    // Memory: reassign artists, drop page
    const now = new Date()
    const orphans = artists.value.filter(a => a.pageId === id)
    const orphanSnapshots = orphans.map(a => ({ artist: a, pageId: a.pageId, updatedAt: a.updatedAt }))
    const pageSnapshot = pages.value.slice()
    const selectedSnapshot = selectedPageId.value
    for (const a of orphans) {
      a.pageId = fallbackId
      a.updatedAt = now
    }
    pages.value = pages.value.filter(p => p.id !== id)

    if (selectedPageId.value === id) {
      selectedPageId.value = fallbackId
    }

    try {
      // DB: 一个事务里批量改派再删分组,不再 N 次 update(每次都是整行读写,画师行含原图 Blob)
      await db.transaction('rw', db.artists, db.artistPages, async () => {
        if (orphans.length) {
          await db.artists.bulkUpdate(orphans.map(a => ({ key: a.id!, changes: { pageId: fallbackId, updatedAt: now } })))
        }
        await db.artistPages.delete(id)
      })
    } catch (error) {
      for (const snap of orphanSnapshots) {
        snap.artist.pageId = snap.pageId
        snap.artist.updatedAt = snap.updatedAt
      }
      pages.value = pageSnapshot
      selectedPageId.value = selectedSnapshot
      throw error
    }
    return { ok: true }
  }

  async function reorderPages(orderedIds: number[]) {
    const now = new Date()
    const snapshots = pages.value.map(p => ({ page: p, sortOrder: p.sortOrder, updatedAt: p.updatedAt }))
    orderedIds.forEach((id, idx) => {
      const p = pages.value.find(pg => pg.id === id)
      if (p) {
        p.sortOrder = idx
        p.updatedAt = now
      }
    })

    try {
      await db.artistPages.bulkUpdate(orderedIds.map((id, idx) => ({ key: id, changes: { sortOrder: idx, updatedAt: now } })))
    } catch (error) {
      for (const snap of snapshots) {
        snap.page.sortOrder = snap.sortOrder
        snap.page.updatedAt = snap.updatedAt
      }
      throw error
    }
  }

  async function movePageUp(id: number) {
    const arr = sortedPages.value
    const idx = arr.findIndex(p => p.id === id)
    if (idx <= 0) return
    const newOrder = arr.map(p => p.id!).filter((x): x is number => typeof x === 'number')
    ;[newOrder[idx - 1], newOrder[idx]] = [newOrder[idx], newOrder[idx - 1]]
    await reorderPages(newOrder)
  }

  async function movePageDown(id: number) {
    const arr = sortedPages.value
    const idx = arr.findIndex(p => p.id === id)
    if (idx < 0 || idx >= arr.length - 1) return
    const newOrder = arr.map(p => p.id!).filter((x): x is number => typeof x === 'number')
    ;[newOrder[idx], newOrder[idx + 1]] = [newOrder[idx + 1], newOrder[idx]]
    await reorderPages(newOrder)
  }

  // ===== Artists =====

  // 工作副本被整体换掉(从文件夹重建、切换库、迁移模式)后,载入过的就重新载入
  let loadedOnce = false
  watch(librarySession.generation, () => {
    if (loadedOnce) void coordinatedWrite(loadAll)().catch(error => console.error('[Artist] Reload after library change failed:', error))
  })

  async function loadArtists() {
    artists.value = await db.artists.toArray()
  }

  /** Boot sequence: pages first (so we know the default), then artists. */
  async function loadAll() {
    isLoading.value = true
    try {
      await loadPages()
      await loadArtists()
      loadedOnce = true

      // Restore last-selected page if still valid, otherwise pick the first.
      const stored = (() => {
        try { return localStorage.getItem(SELECTED_PAGE_KEY) } catch { return null }
      })()
      const storedId = stored ? Number(stored) : NaN
      const exists = !Number.isNaN(storedId) && pages.value.some(p => p.id === storedId)
      if (exists) {
        selectedPageId.value = storedId
      } else {
        selectedPageId.value = sortedPages.value[0]?.id ?? null
      }

      // Heal any orphan artists left over from a partial migration: assign to default page.
      const validIds = new Set(pages.value.map(p => p.id))
      const fallbackId = sortedPages.value[0]?.id
      if (fallbackId != null) {
        const orphans = artists.value.filter(a => a.pageId == null || !validIds.has(a.pageId))
        if (orphans.length > 0) {
          const now = new Date()
          for (const a of orphans) {
            a.pageId = fallbackId
            a.updatedAt = now
          }
          // 文件夹没连上时只修内存,写不回去的改动不落库
          if (librarySession.canWriteInBackground()) {
            await db.artists.bulkUpdate(orphans.map(a => ({ key: a.id!, changes: { pageId: fallbackId, updatedAt: now } })))
          }
        }
      }
    } finally {
      isLoading.value = false
    }
  }

  /**
   * 把表单给的样图清单变成哈希列表。画师样图一次只有一两张,哈希和缩略图直接在写锁里算,
   * 不像图库导入那样拆到锁外。
   */
  async function resolveMedia(input: ArtistMediaInput) {
    const prepared: PreparedMedia[] = []
    const hashes: string[] = []
    for (const item of input) {
      if (typeof item === 'string') { hashes.push(item); continue }
      const media = await prepareMedia(db, item, { thumbnailer })
      prepared.push(media)
      hashes.push(media.record.hash)
    }
    return { hashes, records: await materializeMedia(db, originals(), prepared) }
  }

  async function addArtist(artist: ArtistDraft) {
    const now = new Date()
    const { media, ...fields } = artist
    const clean = stripProxy(fields as Record<string, unknown>)
    const targetPageId = (artist.pageId ?? selectedPageId.value) ?? sortedPages.value[0]?.id ?? null
    const { hashes, records } = await resolveMedia(media)
    const row = { ...clean, mediaHashes: hashes, pageId: targetPageId, createdAt: now, updatedAt: now } as Artist
    const id = await db.transaction('rw', db.artists, db.media, async () => {
      await addMissingMedia(db, records)
      return db.artists.add(row)
    })
    // 直接把写入的行推进内存,不再整表重读
    artists.value.push({ ...row, id })
    return id
  }

  async function updateArtist(id: number, data: Partial<ArtistDraft>) {
    const { media, ...fields } = data
    const clean = stripProxy(fields as Record<string, unknown>) as Partial<Artist>
    const now = new Date()
    const resolved = media ? await resolveMedia(media) : undefined
    const changes: Partial<Artist> = { ...clean, ...(resolved ? { mediaHashes: resolved.hashes } : {}), updatedAt: now }

    const artist = artists.value.find(a => a.id === id)
    const snapshot = artist ? { ...artist } : undefined
    // 文字字段先改内存;样图哈希等提交后再换 —— 卡片看到新哈希就去取缩略图,提交前取不到
    if (artist) Object.assign(artist, { ...clean, updatedAt: now })

    let released: MediaRecord[] = []
    try {
      await db.transaction('rw', [db.artists, db.aigcImages, db.media], async () => {
        const previous = resolved ? (await db.artists.get(id))?.mediaHashes ?? [] : []
        await addMissingMedia(db, resolved?.records ?? [])
        await db.artists.update(id, changes)
        if (resolved) released = await releaseUnreferenced(db, previous.filter(hash => !resolved.hashes.includes(hash)))
      })
    } catch (error) {
      if (artist && snapshot) Object.assign(artist, snapshot)
      throw error
    }
    if (artist && resolved) artist.mediaHashes = resolved.hashes
    await removeReleased(originals(), released)
  }

  async function deleteArtist(id: number) {
    const snapshot = artists.value.slice()
    artists.value = artists.value.filter(a => a.id !== id)
    let released: MediaRecord[] = []
    let rewritten: Awaited<ReturnType<typeof tombstoneReferences>> = []
    try {
      // 样图可能与图库里某张图是同一份字节,引用判断要连 aigcImages 一起看;
      // 画布上引用这个画师的节点在同一事务里改成墓碑(见 lib/canvas/references.ts)
      await db.transaction('rw', [db.artists, db.aigcImages, db.media, db.canvases], async () => {
        const row = await db.artists.get(id)
        await db.artists.delete(id)
        released = await releaseUnreferenced(db, row?.mediaHashes ?? [])
        if (row) rewritten = await tombstoneReferences(db, 'artist', new Map([[id, row.name]]))
      })
    } catch (error) {
      artists.value = snapshot
      throw error
    }
    notifyCanvasesRewritten(rewritten)
    await removeReleased(originals(), released)
  }

  async function toggleFavorite(id: number) {
    const artist = artists.value.find(a => a.id === id)
    if (!artist) return

    const snapshot = { isFavorite: artist.isFavorite, updatedAt: artist.updatedAt }
    const newFavoriteState = !artist.isFavorite
    const now = new Date()
    artist.isFavorite = newFavoriteState
    artist.updatedAt = now

    try {
      await db.artists.update(id, { isFavorite: newFavoriteState, updatedAt: now })
    } catch (error) {
      artist.isFavorite = snapshot.isFavorite
      artist.updatedAt = snapshot.updatedAt
      throw error
    }
  }

  // ===== Import / Export =====

  /**
   * Export shape (back-compat readable by older importers since `data` is still the artist list):
   * { version, type, pageName, data: [{...artist}] }
   * Exports every artist in the currently selected page (regardless of favorite state).
   * When no page is selected, exports all artists.
   */
  async function exportCurrentPage(): Promise<string> {
    const pageById = new Map(pages.value.map(p => [p.id, p]))
    const items = selectedPageId.value == null
      ? artists.value
      : artists.value.filter(a => a.pageId === selectedPageId.value)
    const exportData = items.map(({ id, mediaHashes, pageId, ...rest }) => ({ ...rest }))
    const currentPageName = selectedPageId.value != null
      ? pageById.get(selectedPageId.value)?.name ?? null
      : null
    return JSON.stringify({
      exportDate: new Date().toISOString(),
      version: '3.0',
      type: 'artist-page',
      pageName: currentPageName,
      data: exportData,
    }, null, 2)
  }

  /**
   * Import handling: parse the artist list and add every item to the currently
   * selected page (falling back to the first page when none is selected).
   * Any page metadata in the file is ignored on purpose.
   */
  async function importArtists(json: string) {
    const parsed = JSON.parse(json)
    const items = parsed.data || parsed.favorites || []
    const now = new Date()

    const targetPageId = selectedPageId.value ?? sortedPages.value[0]?.id ?? null

    type ImportedArtist = Partial<Pick<Artist, 'name' | 'prompt' | 'category' | 'rating' | 'tags' | 'isFavorite' | 'nsfw'>>
    const rows: Artist[] = (items as ImportedArtist[]).map(item => ({
      name: item.name || '',
      prompt: item.prompt || '',
      category: item.category || '其他',
      rating: item.rating || 0,
      tags: item.tags || [],
      // 空数组也要写:升级检查靠「是不是数组」判断这一行搬没搬过
      mediaHashes: [],
      isFavorite: item.isFavorite ?? false,
      nsfw: item.nsfw === true,
      pageId: targetPageId,
      createdAt: now,
      updatedAt: now,
    }))
    if (!rows.length) return
    // 包在事务里:bulkAdd 遇单行失败会继续并在最后抛 BulkError,不包事务就留下「前半已入库、
    // 内存没更新」的分叉;事务内整体回滚,内存不动。成功后按返回的 id 推进内存,不整表重读。
    const ids = await db.transaction('rw', db.artists, () => db.artists.bulkAdd(rows, { allKeys: true }))
    artists.value.push(...rows.map((row, index) => ({ ...row, id: ids[index] })))
  }

  return {
    // state
    artists,
    pages,
    selectedPageId,
    searchQuery,
    selectedCategory,
    sortField,
    sortOrder,
    showFavoritesOnly,
    isLoading,
    // computed
    sortedPages,
    pageCounts,
    filteredArtists,
    categories,
    categoryOptions,
    // pages
    // 载入不要求文件夹可写(未授权也能浏览);其余都是用户发起的写入
    loadAll: coordinatedWrite(loadAll),
    addPage: userWrite(addPage),
    updatePage: userWrite(updatePage),
    deletePage: userWrite(deletePage),
    movePageUp: userWrite(movePageUp),
    movePageDown: userWrite(movePageDown),
    // artists
    addArtist: userWrite(addArtist),
    updateArtist: userWrite(updateArtist),
    deleteArtist: userWrite(deleteArtist),
    toggleFavorite: userWrite(toggleFavorite),
    // import/export
    exportCurrentPage,
    importArtists: userWrite(importArtists),
  }
})
