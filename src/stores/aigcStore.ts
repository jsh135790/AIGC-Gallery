import { defineStore } from 'pinia'
import { ref, computed, watch } from 'vue'
import { db, stripProxy } from '@/lib/db'
import { parseImageMetadata } from '@/lib/parser'
import { DERIVED_FIELDS } from '@/lib/parser/fields'
import { libraryCoordinator, LibraryAccessError } from '@/lib/storage/coordination'
import {
  addMissingMedia, findImagesByHash, materializeMedia, prepareMedia, releaseUnreferenced, removeReleased,
  type PreparedMedia,
} from '@/lib/library/media'
import { getOriginal, getThumbnail, librarySession, originals } from '@/lib/library/runtime'
import { notifyCanvasesRewritten, tombstoneReferences } from '@/lib/canvas/references'
import type { AIGCImage, AIGCFolder, Tag, SortOrder, FolderNavItem, ImageSource, ParsedMetadata } from '@/types'

/** 一张待导入的图:行内容 + 已算好哈希的媒体(哈希、缩略图在锁外算好) */
export interface ImageImport {
  draft: Omit<AIGCImage, 'id' | 'createdAt' | 'updatedAt' | 'mediaHash'>
  media: PreparedMedia
}

/** 按内容哈希判定的重复导入:`existing` 是图库里已有的那张;同一批里重复的为 null */
export interface DuplicateImport {
  filename: string
  existing: { id: number; folderId: number | null; filename: string } | null
}

/** 扫描能发现的问题种类。每一种都对应一条已知的丢数据路径 */
export type MetadataIssueKind =
  /** 有 chunk 解压失败或结构损坏,正文取不到 */
  | 'decode-failed'
  /** 有 chunk 走了 Latin-1 回退 —— 存量里多半是历史乱码 */
  | 'encoding-fallback'
  /** 库里存的 rawMetadata 与当前解析读出的不一致(旧版把追踪 chunk 拼了进去) */
  | 'raw-mismatch'
  /** 当前解析器能读到库里没有的参数键 */
  | 'missing-params'
  /** 是隐写图但库里没标 */
  | 'stealth-unflagged'
  /** 重新解析识别出了不同的格式 */
  | 'source-mismatch'
  /** 解析出了 v4 角色数据但库里没有 */
  | 'missing-v4'

export interface MetadataScanFinding {
  imageId: number
  filename: string
  storedSource: ImageSource
  parsedSource: ImageSource
  issues: MetadataIssueKind[]
  /** 可以补上的参数键 */
  missingKeys: string[]
}

export interface MetadataScanResult {
  scanned: number
  findings: MetadataScanFinding[]
}

export const useAigcStore = defineStore('aigc', () => {
  const images = ref<AIGCImage[]>([])
  const folders = ref<AIGCFolder[]>([])
  const tags = ref<Tag[]>([])

  const selectedFolderId = ref<number | 'all' | 'uncategorized' | 'favorites'>('all')
  const searchQuery = ref('')
  const selectedTags = ref<string[]>([])
  const sortField = ref<'createdAt' | 'filename'>('createdAt')
  const sortOrder = ref<SortOrder>('desc')
  const isLoading = ref(false)
  let imageMutationQueue: Promise<void> = Promise.resolve()

  /**
   * 用户发起的写入先确认文件夹可写(文件夹模式下可能当场弹授权,所以这一步要在点击的
   * 同步路径上,前面不能有 await);background = 载入、补尺寸这类程序自己发起的写入,
   * 不弹授权,由调用方自己看 canWriteInBackground() 决定写不写。
   */
  function enqueueImageMutation<T>(operation: () => Promise<T>, { background = false } = {}): Promise<T> {
    const ready = background ? Promise.resolve() : librarySession.ensureWritable()
    return ready.then(() => libraryCoordinator.write(() => {
      const result = imageMutationQueue.then(operation)
      imageMutationQueue = result.then(() => undefined, () => undefined)
      return result
    }))
  }

  // ===== View mode (grid / masonry), persisted =====
  const VIEW_MODE_KEY = 'aigc.viewMode'
  const viewMode = ref<'grid' | 'masonry'>(
    localStorage.getItem(VIEW_MODE_KEY) === 'masonry' ? 'masonry' : 'grid'
  )
  watch(viewMode, (v) => {
    localStorage.setItem(VIEW_MODE_KEY, v)
  })

  // Navigation items for sidebar
  const folderNavItems = computed<FolderNavItem[]>(() => {
    const allCount = images.value.length
    const uncatCount = images.value.filter(i => i.folderId === null).length
    const favCount = images.value.filter(i => i.isFavorite).length

    const systemItems: FolderNavItem[] = [
      { id: 'all', name: '全部图片', icon: 'Images', count: allCount, isSystem: true },
      { id: 'uncategorized', name: '未分类', icon: 'Inbox', count: uncatCount, isSystem: true },
      { id: 'favorites', name: '收藏夹', icon: 'Heart', count: favCount, isSystem: true },
    ]

    /*
     * 拷一份再排。`folders.value.sort()` 是就地排序 —— computed 改自己依赖的 reactive
     * 数组,于是「移动到文件夹」下拉的顺序取决于侧栏有没有先渲染过一次。
     */
    const userFolders: FolderNavItem[] = [...folders.value]
      .sort((a, b) => a.sortOrder - b.sortOrder)
      .map(f => ({
        id: f.id!,
        name: f.name,
        icon: f.icon || 'Folder',
        color: f.color,
        count: images.value.filter(i => i.folderId === f.id).length,
        isSystem: false,
      }))

    return [...systemItems, ...userFolders]
  })

  const filteredImages = computed(() => {
    let result = [...images.value]

    // Filter by folder
    if (selectedFolderId.value === 'favorites') {
      result = result.filter(i => i.isFavorite)
    } else if (selectedFolderId.value === 'uncategorized') {
      result = result.filter(i => i.folderId === null)
    } else if (typeof selectedFolderId.value === 'number') {
      result = result.filter(i => i.folderId === selectedFolderId.value)
    }

    // Filter by search
    if (searchQuery.value.trim()) {
      const q = searchQuery.value.toLowerCase().trim()
      result = result.filter(i =>
        i.filename.toLowerCase().includes(q) ||
        i.prompt.toLowerCase().includes(q) ||
        i.tags.some(t => t.toLowerCase().includes(q))
      )
    }

    // Filter by selected tags
    if (selectedTags.value.length > 0) {
      result = result.filter(i =>
        selectedTags.value.every(t => i.tags.includes(t))
      )
    }

    // Sort
    result.sort((a, b) => {
      let cmp = 0
      if (sortField.value === 'filename') {
        cmp = a.filename.localeCompare(b.filename)
      } else {
        cmp = new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
      }
      return sortOrder.value === 'desc' ? -cmp : cmp
    })

    return result
  })

  /**
   * 点一个标签就筛它,再点一次取消。
   *
   * 在这之前 `selectedTags` 全仓库只有读和删,没有任何地方写入 —— 工具栏那行「筛选标签」
   * 永远不出现,`filteredImages` 的 tag 分支永远不执行。多标签是 AND(沿用上面的 every),
   * 与工具栏已有的移除芯片自然闭合。
   */
  function toggleTagFilter(tag: string) {
    selectedTags.value = selectedTags.value.includes(tag)
      ? selectedTags.value.filter(item => item !== tag)
      : [...selectedTags.value, tag]
  }

  // ===== Data Loading =====
  async function reconcileTagsFromImages() {
    return db.transaction('rw', db.aigcImages, db.tags, async () => {
      const [storedImages, storedTags] = await Promise.all([
        db.aigcImages.toArray(),
        db.tags.toArray(),
      ])
      const actualCounts = new Map<string, number>()
      for (const image of storedImages) {
        for (const name of uniqueTagNames(image.tags ?? [])) {
          actualCounts.set(name, (actualCounts.get(name) ?? 0) + 1)
        }
      }

      const needsReconciliation =
        storedTags.length !== actualCounts.size ||
        storedTags.some(tag => actualCounts.get(tag.name) !== tag.count)

      // 文件夹没连上时不修:修了也写不回去,等连上后下一次载入再修
      if (needsReconciliation && librarySession.canWriteInBackground()) {
        const existingByName = new Map(storedTags.map(tag => [tag.name, tag]))
        for (const tag of storedTags) {
          const actualCount = actualCounts.get(tag.name)
          if (actualCount === undefined) {
            await db.tags.delete(tag.id!)
          } else if (actualCount !== tag.count) {
            await db.tags.update(tag.id!, { count: actualCount })
          }
        }
        for (const [name, count] of actualCounts) {
          if (!existingByName.has(name)) {
            await db.tags.add({ name, type: 'auto', count } as Tag)
          }
        }
        return { storedImages, storedTags: await db.tags.toArray() }
      }

      return { storedImages, storedTags }
    })
  }

  function loadAll() {
    return enqueueImageMutation(async () => {
      isLoading.value = true
      try {
        const [reconciled, flds] = await Promise.all([
          reconcileTagsFromImages(),
          db.aigcFolders.toArray(),
        ])
        images.value = reconciled.storedImages
        folders.value = flds
        tags.value = reconciled.storedTags
        loadedOnce = true
      } finally {
        isLoading.value = false
      }
      // Fire-and-forget: backfill dimensions for rows imported before width/height existed
      void backfillImageDims()
    }, { background: true })
  }

  /*
   * 工作副本被整体换掉(从文件夹重建、切换库、迁移模式)后内存里的行全部过期:
   * 载入过的就重新载入一次。补尺寸也要对新库重跑。
   */
  let loadedOnce = false
  watch(librarySession.generation, () => {
    if (!loadedOnce) return
    dimsBackfillStarted = false
    selectedFolderId.value = 'all'
    selectedTags.value = []
    void loadAll().catch(error => console.error('[AIGC] Reload after library change failed:', error))
  })

  // ===== Dimension backfill (for masonry) =====
  let dimsBackfillStarted = false
  const DIMS_BACKFILL_BATCH = 50
  /**
   * 旧数据没有 width/height 字段(瀑布流需要)。对缺失行用缩略图 createImageBitmap 量取比例,
   * 每 50 行攒成一批、一次 bulkUpdate 写回;只跑一次,单行解码失败跳过不阻塞。
   * 注:量的是缩略图像素(足够算 aspect-ratio),非原图分辨率。
   *
   * 之前是每行一次 enqueueImageMutation:一行 = 一次跨标签页独占锁 + 一个事务 + 一次整行读写,
   * 几千张老图就是几千次锁往返。解码仍在锁外做,锁只包住那一次批量写。
   */
  async function backfillImageDims() {
    if (dimsBackfillStarted) return
    dimsBackfillStarted = true

    const missing = images.value.filter(i => !i.width || !i.height)
    for (let start = 0; start < missing.length; start += DIMS_BACKFILL_BATCH) {
      const batch: { img: AIGCImage; width: number; height: number }[] = []
      for (const img of missing.slice(start, start + DIMS_BACKFILL_BATCH)) {
        try {
          // 缩略图在 media 表里;原图在文件夹模式下可能还没授权,量比例用缩略图就够
          const thumb = await getThumbnail(img.mediaHash)
          if (!thumb) continue
          const bitmap = await createImageBitmap(thumb)
          const { width, height } = bitmap
          bitmap.close()
          if (width && height) batch.push({ img, width, height })
        } catch {
          // Skip rows that fail to decode; they fall back to square in masonry
        }
      }
      if (!batch.length) continue

      // 文件夹没连上:只补内存(瀑布流照样排得对),不写库,下次连上后再补
      if (!librarySession.canWriteInBackground()) {
        for (const { img, width, height } of batch) {
          img.width = width
          img.height = height
        }
        continue
      }

      try {
        // Patch database + memory (non-indexed fields, no schema bump needed)
        await enqueueImageMutation(async () => {
          await db.aigcImages.bulkUpdate(batch.map(({ img, width, height }) => ({ key: img.id!, changes: { width, height } })))
          for (const { img, width, height } of batch) {
            img.width = width
            img.height = height
          }
        }, { background: true })
      } catch (error) {
        if (error instanceof LibraryAccessError) break
        // 这一批写失败就不回写内存,继续下一批
      }
    }
  }

  function uniqueTagNames(tagNames: string[]) {
    return [...new Set(tagNames)]
  }

  // ===== 元数据完整性扫描与回补 =====

  function isEmptyValue(value: unknown): boolean {
    if (value === undefined || value === null || value === '') return true
    if (Array.isArray(value)) return value.length === 0
    return false
  }

  /**
   * 从 blob 重新解析。隐写检测要走 canvas 逐像素读 alpha,几千张图跑不起,
   * 所以只在第一遍认不出任何已知格式时才补一次带 URL 的解析。
   */
  async function reparse(blob: Blob): Promise<ParsedMetadata> {
    const first = await parseImageMetadata(blob)
    if (first.source !== 'unknown') return first

    const url = URL.createObjectURL(blob)
    try {
      return await parseImageMetadata(blob, url)
    } catch {
      return first
    } finally {
      URL.revokeObjectURL(url)
    }
  }

  /** 一行需要回补的内容,扫描与回补共用,避免两处各算一遍 */
  function diffRow(img: AIGCImage, parsed: ParsedMetadata): MetadataScanFinding | null {
    const issues = new Set<MetadataIssueKind>()
    const missingKeys: string[] = []

    for (const entry of parsed.diagnostics?.entries ?? []) {
      if (entry.status === 'decompress-failed' || entry.status === 'malformed') issues.add('decode-failed')
      else if (entry.status === 'encoding-fallback') issues.add('encoding-fallback')
    }

    /*
     * 派生字段(DERIVED_FIELDS)由解析器独占,用户永远碰不到,所以刷新它们一定安全 ——
     * ComfyUI 的 nodeTypes 从"只有核心节点"变成"含自定义节点"就靠这条生效。
     */
    for (const [key, value] of Object.entries(parsed.parameters)) {
      if (isEmptyValue(value)) continue
      const stored = img.parameters?.[key]
      if (isEmptyValue(stored) || DERIVED_FIELDS.has(key)) {
        if (DERIVED_FIELDS.has(key) && String(stored ?? '') === String(value)) continue
        missingKeys.push(key)
      }
    }
    if (missingKeys.length) issues.add('missing-params')

    if (parsed.rawText && parsed.rawText !== img.rawMetadata) issues.add('raw-mismatch')
    if (parsed.stealth && !img.stealth) issues.add('stealth-unflagged')
    if (parsed.source !== img.source) issues.add('source-mismatch')
    if (parsed.v4Data && !img.v4Data) issues.add('missing-v4')

    if (!issues.size) return null
    return {
      imageId: img.id!,
      filename: img.filename,
      storedSource: img.source,
      parsedSource: parsed.source,
      issues: [...issues],
      missingKeys,
    }
  }

  /**
   * 只读扫描。逐张从 imageData 重新解析并与库里的行对比,**不写任何东西**。
   * 先给数字再动手,是这次改动的前提:值不值得回补由这个数字决定。
   */
  async function scanMetadataIntegrity(
    onProgress?: (done: number, total: number) => void
  ): Promise<MetadataScanResult> {
    const rows = images.value.filter(img => img.id !== undefined && img.mediaHash)
    const findings: MetadataScanFinding[] = []

    for (let i = 0; i < rows.length; i++) {
      const img = rows[i]
      try {
        const finding = diffRow(img, await reparse(await getOriginal(img.mediaHash)))
        if (finding) findings.push(finding)
      } catch {
        // 单行解析失败不该中断整次扫描
      }
      onProgress?.(i + 1, rows.length)
    }

    return { scanned: rows.length, findings }
  }

  /**
   * 回补。**只补不覆盖**:
   *  - 参数只填当前为空的键(派生字段例外,它们由解析器独占,刷新总是安全的)
   *  - rawMetadata / stealth / v4Data 修正到当前解析器的读数
   *  - `source` 只从 unknown 升级到已识别格式,已识别的之间绝不互改
   *  - prompt / negativePrompt 只在整行"从未被成功解析过"时补(source 为 unknown、
   *    parameters 为空,且 prompt 为空或逐字等于 rawMetadata —— 此时不可能存在用户编辑过的内容)
   *  - tags / isFavorite / folderId / createdAt 一律不动
   *
   * 无脑重解析会清掉用户手动加的 tag 和改过的 prompt,那是不可逆的。
   */
  async function backfillMetadata(
    imageIds?: number[],
    onProgress?: (done: number, total: number) => void
  ): Promise<{ updated: number; failed: number }> {
    // 第一次写入在第一张图重解析之后,那时点击的用户激活可能已过期;授权请求放在最前面
    await librarySession.ensureWritable()
    const wanted = imageIds ? new Set(imageIds) : null
    const rows = images.value.filter(
      img => img.id !== undefined && img.mediaHash && (!wanted || wanted.has(img.id))
    )
    let updated = 0
    let failed = 0

    for (let i = 0; i < rows.length; i++) {
      const img = rows[i]
      try {
        const parsed = await reparse(await getOriginal(img.mediaHash))
        const patch: Partial<AIGCImage> = {}

        const nextParams = { ...(img.parameters ?? {}) }
        let paramsTouched = false
        for (const [key, value] of Object.entries(parsed.parameters)) {
          if (isEmptyValue(value)) continue
          const stored = nextParams[key]
          if (!isEmptyValue(stored) && !DERIVED_FIELDS.has(key)) continue
          if (String(stored ?? '') === String(value)) continue
          nextParams[key] = value
          paramsTouched = true
        }
        if (paramsTouched) patch.parameters = nextParams

        if (parsed.rawText && parsed.rawText !== img.rawMetadata) patch.rawMetadata = parsed.rawText
        if (parsed.stealth && !img.stealth) patch.stealth = true
        if (parsed.v4Data && !img.v4Data) patch.v4Data = parsed.v4Data
        if (img.source === 'unknown' && parsed.source !== 'unknown') patch.source = parsed.source

        /*
         * 「从未解析成功」有两种形状:prompt 为空;或 prompt 恰好等于 rawMetadata —— 后者是
         * EXIF 未识别分支把整段原文兜底塞进了 prompt(NAI gallery webp 的 JSON 外壳就这样进的库)。
         * 逐字相等说明用户没改过,覆盖是安全的;哪怕新解析出的 prompt 为空也该换掉那坨原文。
         */
        const promptIsRawFallback = Boolean(img.prompt) && img.prompt === img.rawMetadata
        const neverParsed = img.source === 'unknown'
          && (!img.prompt || promptIsRawFallback)
          && Object.keys(img.parameters ?? {}).length === 0
        if (neverParsed) {
          if ((parsed.prompt || promptIsRawFallback) && parsed.prompt !== img.prompt) patch.prompt = parsed.prompt
          if (parsed.negativePrompt) patch.negativePrompt = parsed.negativePrompt
        }

        if (Object.keys(patch).length) {
          /*
           * 先写库再改内存。反过来的话(旧实现)DB 抛 DataCloneError 时内存已经改了,
           * 界面报「回补 0 条」而那一行看着像补上了,刷新才复原,重扫永远报同一行。
           *
           * `nextParams` 是新建的 plain object,但逐值读出来的嵌套数组仍是 reactive
           * proxy —— stripProxy 必须是深度的(见 lib/db.ts),否则这里必抛。
           *
           * 刻意不动 updatedAt:回补是修正一次**读取错误**,不是对图片内容的编辑。
           * 走 enqueueImageMutation 是为了不与用户正在做的改标签/移动文件夹抢写。
           */
          const clean = stripProxy(patch)
          await enqueueImageMutation(() => db.aigcImages.update(img.id!, clean))
          Object.assign(img, clean)
          updated++
        }
      } catch (error) {
        // 单行失败跳过,不阻塞其余行 —— 但不许静默:数字要对得上
        if (error instanceof LibraryAccessError) throw error
        failed++
        console.error(`Failed to backfill metadata for image ${img.id}:`, error)
      }
      onProgress?.(i + 1, rows.length)
    }

    return { updated, failed }
  }

  function addTagDelta(deltas: Map<string, number>, tagNames: string[], amount: number) {
    for (const name of uniqueTagNames(tagNames)) {
      deltas.set(name, (deltas.get(name) ?? 0) + amount)
    }
  }

  function tagDeltasForChange(previousTags: string[], nextTags: string[]) {
    const deltas = new Map<string, number>()
    const previous = new Set(previousTags)
    const next = new Set(nextTags)

    for (const name of previous) {
      if (!next.has(name)) deltas.set(name, -1)
    }
    for (const name of next) {
      if (!previous.has(name)) deltas.set(name, 1)
    }
    return deltas
  }

  /** Must run inside an aigcImages/tags read-write transaction. */
  async function applyTagDeltas(deltas: Map<string, number>, defaultType: Tag['type']) {
    for (const [name, delta] of deltas) {
      if (!delta) continue

      const existing = await db.tags.where('name').equals(name).first()
      if (existing) {
        const count = existing.count + delta
        if (count <= 0) {
          await db.tags.delete(existing.id!)
        } else {
          await db.tags.update(existing.id!, { count })
        }
      } else if (delta > 0) {
        await db.tags.add({ name, type: defaultType, count: delta } as Tag)
      }
    }
  }

  // ===== Image CRUD =====
  /**
   * 导入。按内容哈希去重:图库里已有同一份字节的图跳过并报给调用方(提示「已在库中」),
   * 同一批里重复的只留第一张。调用方通常已经预先查过一遍以省掉解析,这里在锁里
   * 再查一次 —— 另一个标签页可能刚导入了同一张。
   */
  function addImages(items: ImageImport[]): Promise<{ ids: number[]; duplicates: DuplicateImport[] }> {
    return enqueueImageMutation(async () => {
      if (items.length === 0) return { ids: [], duplicates: [] }

      const existing = await findImagesByHash(db, items.map(item => item.media.record.hash))
      const duplicates: DuplicateImport[] = []
      const kept: ImageImport[] = []
      const seen = new Set<string>()
      for (const item of items) {
        const hash = item.media.record.hash
        const inLibrary = existing.get(hash)
        if (inLibrary || seen.has(hash)) {
          duplicates.push({ filename: item.draft.filename, existing: inLibrary ?? null })
          continue
        }
        seen.add(hash)
        kept.push(item)
      }
      if (!kept.length) return { ids: [], duplicates }

      const now = new Date()
      const records = kept.map(({ draft, media }) => {
        const clean = stripProxy(draft as Record<string, unknown>)
        return {
          ...clean,
          mediaHash: media.record.hash,
          tags: uniqueTagNames(draft.tags),
          createdAt: now,
          updatedAt: now,
        } as AIGCImage
      })
      const tagDeltas = new Map<string, number>()
      for (const record of records) addTagDelta(tagDeltas, record.tags, 1)

      // 原图先落盘(文件夹模式在这里写文件),media 行与图片行再在同一个事务里一起进库
      const mediaRecords = await materializeMedia(db, originals(), kept.map(item => item.media))

      let ids: number[] = []
      let updatedTags: Tag[] = []
      await db.transaction('rw', db.aigcImages, db.tags, db.media, async () => {
        await addMissingMedia(db, mediaRecords)
        const addedKeys = await db.aigcImages.bulkAdd(records, { allKeys: true })
        ids = addedKeys.map(id => {
          if (id === undefined) throw new Error('Dexie did not return an image ID')
          return id
        })
        await applyTagDeltas(tagDeltas, 'auto')
        updatedTags = await db.tags.toArray()
      })

      images.value = [...images.value, ...records.map((record, index) => ({ ...record, id: ids[index] }))]
      tags.value = updatedTags
      return { ids, duplicates }
    })
  }

  async function deleteImage(id: number) {
    await deleteImages([id])
  }

  function deleteImages(ids: number[]) {
    return enqueueImageMutation(async () => {
      const uniqueIds = [...new Set(ids)]
      if (uniqueIds.length === 0) return

      const imageSnapshot = images.value.slice()
      const tagSnapshot = tags.value.map(tag => ({ ...tag }))
      images.value = images.value.filter(image => !uniqueIds.includes(image.id!))

      let released: Awaited<ReturnType<typeof releaseUnreferenced>> = []
      let rewritten: Awaited<ReturnType<typeof tombstoneReferences>> = []
      try {
        let updatedTags: Tag[] = []
        // 带上 artists:画师样图可能与这张图是同一份字节,判断「还有没有人引用」要两边一起看。
        // 带上 canvases:画布上引用这些图的节点在同一事务里改成墓碑,交出 id
        await db.transaction('rw', [db.aigcImages, db.tags, db.artists, db.media, db.canvases], async () => {
          const deletedImages = await db.aigcImages.bulkGet(uniqueIds)
          const existingIds = deletedImages.flatMap(image => image?.id ?? [])
          const tagDeltas = new Map<string, number>()
          for (const image of deletedImages) {
            if (image) addTagDelta(tagDeltas, image.tags, -1)
          }

          if (existingIds.length > 0) await db.aigcImages.bulkDelete(existingIds)
          await applyTagDeltas(tagDeltas, 'auto')
          released = await releaseUnreferenced(db, deletedImages.flatMap(image => image?.mediaHash ?? []))
          rewritten = await tombstoneReferences(db, 'image', new Map(deletedImages.flatMap(image => image ? [[image.id!, image.filename] as const] : [])))
          updatedTags = await db.tags.toArray()
        })
        tags.value = updatedTags
      } catch (error) {
        images.value = imageSnapshot
        tags.value = tagSnapshot
        throw error
      }
      notifyCanvasesRewritten(rewritten)
      // 行已提交;文件夹模式在这里删盘上的原图(浏览器模式原图随 media 行已经没了)
      await removeReleased(originals(), released)
    })
  }

  /**
   * 编辑器写回:换掉这张图的原图(新字节 = 新哈希),同时更新解析出的元数据字段。
   * 像素没变,缩略图沿用旧的;旧那份媒体没人引用了才删。
   */
  async function replaceImageOriginal(id: number, blob: Blob, data: Partial<Omit<AIGCImage, 'mediaHash' | 'tags'>>) {
    const image = images.value.find(item => item.id === id)
    if (!image) throw new Error(`Image ${id} is not loaded`)
    // 授权请求要赶在哈希这类慢活之前(用户激活会过期)
    await librarySession.ensureWritable()
    // 哈希在锁外算;旧缩略图也在这里取好
    const media = await prepareMedia(db, blob, { thumbnail: await getThumbnail(image.mediaHash) })

    return enqueueImageMutation(async () => {
      const clean = stripProxy(data as Record<string, unknown>)
      const now = new Date()
      const oldHash = image.mediaHash
      const snapshot = { ...image }
      /*
       * 文字字段照常先改内存;哈希等提交后再换 —— 卡片一看到新哈希就去 media 表取缩略图,
       * 那时新 media 行还没提交,取空了就一直空着。旧哈希的缩略图 URL 在此之前照常可用。
       */
      Object.assign(image, clean, { updatedAt: now })

      let released: Awaited<ReturnType<typeof releaseUnreferenced>> = []
      try {
        const mediaRecords = await materializeMedia(db, originals(), [media])
        await db.transaction('rw', [db.aigcImages, db.artists, db.media], async () => {
          await addMissingMedia(db, mediaRecords)
          const updated = await db.aigcImages.update(id, { ...clean, mediaHash: media.record.hash, updatedAt: now })
          if (!updated) throw new Error(`Image ${id} no longer exists`)
          if (oldHash !== media.record.hash) released = await releaseUnreferenced(db, [oldHash])
        })
      } catch (error) {
        Object.assign(image, snapshot)
        throw error
      }
      image.mediaHash = media.record.hash
      await removeReleased(originals(), released)
    })
  }

  /** 改行字段。换原图(mediaHash)只能走 replaceImageOriginal —— 这里改哈希会绕过媒体的引用计数 */
  function updateImage(id: number, data: Partial<Omit<AIGCImage, 'mediaHash'>>) {
    return enqueueImageMutation(async () => {
      const clean = stripProxy(data as Record<string, unknown>)
      const now = new Date()
      const hasTags = Object.prototype.hasOwnProperty.call(clean, 'tags')
      if (hasTags) clean.tags = uniqueTagNames(clean.tags as string[])

      const image = images.value.find(item => item.id === id)
      const imageSnapshot = image ? { ...image } : undefined
      const tagSnapshot = tags.value.map(tag => ({ ...tag }))
      if (image) Object.assign(image, clean, { updatedAt: now })

      try {
        let updatedTags: Tag[] | undefined
        await db.transaction('rw', db.aigcImages, db.tags, async () => {
          // 旧行只在改标签时需要(算 tag 增量)
          const storedImage = hasTags ? await db.aigcImages.get(id) : undefined
          const updated = await db.aigcImages.update(id, { ...clean, updatedAt: now })
          if (updated && hasTags && storedImage) {
            await applyTagDeltas(tagDeltasForChange(storedImage.tags, clean.tags as string[]), 'manual')
            updatedTags = await db.tags.toArray()
          }
        })
        if (updatedTags) tags.value = updatedTags
      } catch (error) {
        if (image && imageSnapshot) Object.assign(image, imageSnapshot)
        tags.value = tagSnapshot
        throw error
      }
    })
  }

  function toggleImageFavorite(id: number) {
    return enqueueImageMutation(async () => {
      const image = images.value.find(item => item.id === id)
      if (!image) return

      const snapshot = { isFavorite: image.isFavorite, updatedAt: image.updatedAt }
      const newFavoriteState = !image.isFavorite
      const now = new Date()
      image.isFavorite = newFavoriteState
      image.updatedAt = now

      try {
        await db.aigcImages.update(id, { isFavorite: newFavoriteState, updatedAt: now })
      } catch (error) {
        image.isFavorite = snapshot.isFavorite
        image.updatedAt = snapshot.updatedAt
        throw error
      }
    })
  }

  function moveImagesToFolder(imageIds: number[], folderId: number | null) {
    return enqueueImageMutation(async () => {
      const uniqueIds = [...new Set(imageIds)]
      if (uniqueIds.length === 0) return

      const now = new Date()
      const snapshots = new Map<number, Pick<AIGCImage, 'folderId' | 'updatedAt'>>()
      for (const id of uniqueIds) {
        const image = images.value.find(item => item.id === id)
        if (image) {
          snapshots.set(id, { folderId: image.folderId, updatedAt: image.updatedAt })
          image.folderId = folderId
          image.updatedAt = now
        }
      }

      try {
        // 一次 bulkUpdate 而不是 N 次 update:Dexie 的 update 是「读整行→写整行」,N 张图就是 N 轮往返
        await db.aigcImages.bulkUpdate(uniqueIds.map(id => ({ key: id, changes: { folderId, updatedAt: now } })))
      } catch (error) {
        for (const [id, snapshot] of snapshots) {
          const image = images.value.find(item => item.id === id)
          if (image) Object.assign(image, snapshot)
        }
        throw error
      }
    })
  }

  /** 批量设/取消敏感标记。只动 nsfw/updatedAt,不碰 tag 计数 —— 写法同 moveImagesToFolder */
  function setImagesNsfw(imageIds: number[], nsfw: boolean) {
    return enqueueImageMutation(async () => {
      const uniqueIds = [...new Set(imageIds)]
      if (uniqueIds.length === 0) return

      const now = new Date()
      const snapshots = new Map<number, Pick<AIGCImage, 'nsfw' | 'updatedAt'>>()
      for (const id of uniqueIds) {
        const image = images.value.find(item => item.id === id)
        if (image) {
          snapshots.set(id, { nsfw: image.nsfw, updatedAt: image.updatedAt })
          image.nsfw = nsfw
          image.updatedAt = now
        }
      }

      try {
        await db.aigcImages.bulkUpdate(uniqueIds.map(id => ({ key: id, changes: { nsfw, updatedAt: now } })))
      } catch (error) {
        for (const [id, snapshot] of snapshots) {
          const image = images.value.find(item => item.id === id)
          if (image) Object.assign(image, snapshot)
        }
        throw error
      }
    })
  }

  // ===== Folder CRUD =====
  function addFolder(folder: Omit<AIGCFolder, 'id' | 'createdAt' | 'updatedAt' | 'sortOrder'>) {
    return enqueueImageMutation(async () => {
      const maxOrder = folders.value.reduce((max, item) => Math.max(max, item.sortOrder), 0)
      const now = new Date()
      const clean = stripProxy(folder as Record<string, unknown>)
      const record = {
        ...clean,
        sortOrder: maxOrder + 1,
        createdAt: now,
        updatedAt: now,
      } as AIGCFolder
      const id = await db.aigcFolders.add(record)
      if (id === undefined) throw new Error('Dexie did not return a folder ID')
      folders.value = [...folders.value, { ...record, id }]
      return id
    })
  }

  function updateFolder(id: number, data: Partial<AIGCFolder>) {
    return enqueueImageMutation(async () => {
      const clean = stripProxy(data as Record<string, unknown>)
      const now = new Date()
      const folder = folders.value.find(item => item.id === id)
      const snapshot = folder ? { ...folder } : undefined
      if (folder) Object.assign(folder, clean, { updatedAt: now })

      try {
        await db.aigcFolders.update(id, { ...clean, updatedAt: now })
      } catch (error) {
        if (folder && snapshot) Object.assign(folder, snapshot)
        throw error
      }
    })
  }

  function deleteFolder(id: number) {
    return enqueueImageMutation(async () => {
      const folderSnapshot = folders.value.slice()
      const imageSnapshots = new Map<number, Pick<AIGCImage, 'folderId'>>()
      for (const image of images.value) {
        if (image.folderId === id && image.id !== undefined) {
          imageSnapshots.set(image.id, { folderId: image.folderId })
          image.folderId = null
        }
      }
      folders.value = folders.value.filter(folder => folder.id !== id)

      try {
        await db.transaction('rw', db.aigcImages, db.aigcFolders, async () => {
          await db.aigcImages.where('folderId').equals(id).modify({ folderId: null })
          await db.aigcFolders.delete(id)
        })
      } catch (error) {
        for (const [imageId, snapshot] of imageSnapshots) {
          const image = images.value.find(item => item.id === imageId)
          if (image) Object.assign(image, snapshot)
        }
        folders.value = folderSnapshot
        throw error
      }
    })
  }

  return {
    images,
    folders,
    tags,
    selectedFolderId,
    searchQuery,
    selectedTags,
    sortField,
    sortOrder,
    isLoading,
    viewMode,
    folderNavItems,
    filteredImages,
    loadAll,
    addImages,
    deleteImage,
    deleteImages,
    updateImage,
    replaceImageOriginal,
    toggleImageFavorite,
    moveImagesToFolder,
    setImagesNsfw,
    toggleTagFilter,
    addFolder,
    updateFolder,
    deleteFolder,
    scanMetadataIntegrity,
    backfillMetadata,
  }
})
