<script setup lang="ts">
import { ref, onMounted, computed, watch } from 'vue'
import { useRouter } from 'vue-router'
import {
  ArrowUpDown, Trash2, CheckSquare, X, LayoutGrid, Columns3, Eye, EyeOff, Eraser, Loader2, FolderInput, FolderSync, Workflow, MoreHorizontal,
} from 'lucide-vue-next'
import { useAigcStore, type DuplicateImport } from '@/stores/aigcStore'
import { prepareImageImports } from '@/lib/library/import'
import { liftToastsWhile, useToast } from '@/composables/useToast'
import { useI18n } from '@/composables/useI18n'
import { useAigcSettings } from '@/composables/useAigcSettings'
import { usePrivacyMode } from '@/composables/usePrivacyMode'
import { useMetadataScrubber } from '@/composables/useMetadataScrubber'
import { useAddToCanvas } from '@/composables/useAddToCanvas'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Skeleton } from '@/components/ui/skeleton'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import SearchBar from '@/components/common/SearchBar.vue'
import DropZone from '@/components/common/DropZone.vue'
import AppShell from '@/components/layout/AppShell.vue'
import FolderPanel from '@/components/aigc/FolderPanel.vue'
import ImageCard from '@/components/aigc/ImageCard.vue'
import MasonryGrid from '@/components/aigc/MasonryGrid.vue'
import ImageDetailPanel from '@/components/aigc/ImageDetailPanel.vue'
import UploadNsfwToggle from '@/components/aigc/UploadNsfwToggle.vue'
import LibraryUpgradeNotice from '@/components/storage/LibraryUpgradeNotice.vue'
import LibraryChooser from '@/components/storage/LibraryChooser.vue'
import { useLibraryUpgrade } from '@/lib/library/runtime'
import { libraryErrorKey, requireLibraryChoice, useLibraryAccess } from '@/composables/useLibraryAccess'
import { openAboutAt } from '@/composables/useAboutDialog'
import { directorySupport } from '@/lib/storage/directory'
import type { AIGCImage } from '@/types'

const store = useAigcStore()
const toast = useToast()
const { t } = useI18n()
const { autoParseTags } = useAigcSettings()
const { uploadAsNsfw } = usePrivacyMode()

const detailImageId = ref<number | null>(null)
const detailOpen = ref(false)

// Computed: always get fresh image data from the store so the detail panel stays reactive
const detailImage = computed<AIGCImage | null>(() => {
  if (detailImageId.value === null) return null
  return store.images.find(i => i.id === detailImageId.value) ?? null
})
const isUploading = ref(false)
const uploadProgress = ref(0)
const selectedIds = ref<Set<number>>(new Set())
const selectMode = ref(false)

/*
 * 选中图片后的批量操作在内容区底部的浮动条上(AppShell #floating),不进工具栏:
 * 6 个带字按钮加搜索框,1280 宽的桌面上中英文都放不下,搜索框会被挤成一个图标。
 * 已选数、全选、删除常驻;其余四项内容区够宽时平铺,窄了收进 ⋯(条所在容器的宽度决定)。
 */
const showBatch = computed(() => selectMode.value && selectedIds.value.size > 0)
liftToastsWhile(() => showBatch.value)

// 首屏交错入场只播一次;筛选/排序变化不重播
const hasAnimated = ref(false)
watch(() => store.filteredImages.length, (len) => {
  if (len > 0 && !hasAnimated.value) {
    setTimeout(() => { hasAnimated.value = true }, 800)
  }
}, { immediate: true })

// 数据升级没完成时 store 不会载入;升级失败后点重试成功,要在这里补一次载入
const { state: upgradeState } = useLibraryUpgrade()
const upgradeBlocking = computed(() => upgradeState.value === 'running' || upgradeState.value === 'failed')

/*
 * 载入被升级失败挡住时记一笔,等升级最终完成再补载。不能用「上一个状态是 failed」判断:
 * 重试会先经过 checking 再到 done,那样永远等不到补载,页面停在「空图库」。
 */
let loadBlocked = false
function load() {
  loadBlocked = false
  void store.loadAll().catch((error) => {
    console.error('Failed to load AIGC library:', error)
    // 升级失败时卡片已经说明了原因,不再叠一条「加载失败」
    if (upgradeState.value === 'failed') loadBlocked = true
    else toast.error(t('aigc.loadFailed'))
  })
}
onMounted(load)
watch(upgradeState, next => {
  if (next === 'done' && loadBlocked) load()
})

// ===== 文件夹模式:没连上时先把要导入的图攒着 =====
const { session, mode, needsChoice, connect, generation } = useLibraryAccess()

// 换了库:选中项和详情面板里的 id 在新库里是另一张图,全部作废
watch(generation, () => {
  detailOpen.value = false
  detailImageId.value = null
  selectedIds.value = new Set()
})
/*
 * 拖放和文件选择框的 change 都不算用户激活,没法当场弹授权;先攒下来,
 * 让用户点「连接并导入」—— 那一下点击才能请求文件夹权限。
 */
const heldFiles = ref<File[]>([])
async function connectAndImport() {
  if (!requireLibraryChoice()) return
  const files = heldFiles.value
  try {
    await connect()
  } catch (error) {
    const key = libraryErrorKey(error)
    if (key) toast.error(t(key))
    return
  }
  heldFiles.value = []
  await handleUpload(files)
}

// 空库拖进来的图也要先选存储方式(否则就默默定成了浏览器模式);选好后接着导入
watch(needsChoice, choosing => {
  if (choosing || !heldFiles.value.length || !session.canWriteInBackground()) return
  const files = heldFiles.value
  heldFiles.value = []
  void handleUpload(files)
})

// 浏览器模式的老库:建议一次迁到文件夹(可关闭,只存本机)
const SUGGESTION_KEY = 'aigc-gallery:folder-suggestion-dismissed'
const suggestionDismissed = ref((() => {
  try { return localStorage.getItem(SUGGESTION_KEY) === '1' } catch { return true }
})())
const showFolderSuggestion = computed(() => mode.value === 'browser' && !suggestionDismissed.value
  && directorySupport() === 'available' && store.images.length > 0)
function dismissSuggestion() {
  suggestionDismissed.value = true
  try { localStorage.setItem(SUGGESTION_KEY, '1') } catch { /* 存不下就只在本次会话里隐藏 */ }
}

// Upload handler
/**
 * 导入。每个文件先只算哈希:图库里已有同一份字节的直接跳过(不解析、不生成缩略图),
 * 同一批里重复的只留第一张。store 在写锁里还会再查一次(另一个标签页可能刚导入过)。
 */
async function handleUpload(files: File[]) {
  if (isUploading.value || files.length === 0) return
  if (needsChoice.value || !session.canWriteInBackground()) {
    heldFiles.value = [...heldFiles.value, ...files]
    requireLibraryChoice()
    return
  }

  isUploading.value = true
  uploadProgress.value = 0

  try {
    // 进管线前取一次快照:上传中途翻开关不该让同一批图前后不一致
    const prepared = await prepareImageImports(files, {
      folderId: typeof store.selectedFolderId === 'number' ? store.selectedFolderId : null,
      nsfw: uploadAsNsfw.value,
      autoTag: autoParseTags.value,
      onProgress: (done, total) => { uploadProgress.value = Math.round((done / total) * 100) },
    })
    const duplicates = prepared.duplicates
    let failedCount = prepared.failed

    let successfulCount = 0
    if (prepared.items.length > 0) {
      try {
        const result = await store.addImages(prepared.items)
        successfulCount = result.ids.length
        duplicates.push(...result.duplicates)
      } catch (error) {
        failedCount += prepared.items.length
        console.error('Failed to save uploaded images:', error)
      }
    }

    if (failedCount === 0 && successfulCount > 0) {
      toast.success(t('aigc.uploadSuccess', { count: String(successfulCount) }))
    } else if (successfulCount > 0) {
      toast.error(t('aigc.uploadPartial', {
        success: String(successfulCount),
        failed: String(failedCount),
      }))
    } else if (failedCount > 0) {
      toast.error(t('aigc.uploadAllFailed', { count: String(failedCount) }))
    }
    if (duplicates.length) reportDuplicates(duplicates)
  } finally {
    isUploading.value = false
    uploadProgress.value = 0
  }
}

/** 重复导入汇总成一条:只有一张且知道在哪时说出位置,多张只报数量 */
function reportDuplicates(duplicates: DuplicateImport[]) {
  const [first] = duplicates
  if (duplicates.length === 1 && first.existing) {
    const folder = first.existing.folderId == null
      ? t('aigc.uncategorized')
      : store.folders.find(item => item.id === first.existing!.folderId)?.name ?? t('aigc.uncategorized')
    toast.info(t('aigc.duplicateOne', { name: first.filename, folder }))
  } else {
    toast.info(t('aigc.duplicateMany', { count: String(duplicates.length) }))
  }
}

function viewImage(image: AIGCImage) {
  if (selectMode.value) {
    toggleSelect(image.id!)
    return
  }
  detailImageId.value = image.id ?? null
  detailOpen.value = true
}

function toggleSelect(id: number) {
  if (selectedIds.value.has(id)) {
    selectedIds.value.delete(id)
  } else {
    selectedIds.value.add(id)
  }
  selectedIds.value = new Set(selectedIds.value) // trigger reactivity
}

function selectAll() {
  if (selectedIds.value.size === store.filteredImages.length) {
    selectedIds.value.clear()
  } else {
    selectedIds.value = new Set(store.filteredImages.map(i => i.id!))
  }
  selectedIds.value = new Set(selectedIds.value)
}

function exitSelectMode() {
  selectMode.value = false
  selectedIds.value.clear()
}

async function handleToggleFavorite(id: number) {
  const image = store.images.find(i => i.id === id)
  if (!image) return
  const wasFavorite = image.isFavorite
  await store.toggleImageFavorite(id)
  toast.success(wasFavorite ? t('detail.unfavorited') : t('detail.favorited'))
}

async function batchDelete() {
  const ids = Array.from(selectedIds.value)
  const count = ids.length
  await store.deleteImages(ids)
  selectedIds.value.clear()
  selectMode.value = false
  toast.success(t('aigc.deleteSuccess', { count: String(count) }))
}

// 批量标记后保留选择:方便马上核对,或者发现选错了直接反向操作
async function batchSetNsfw(nsfw: boolean) {
  const ids = Array.from(selectedIds.value)
  await store.setImagesNsfw(ids, nsfw)
  toast.success(t(nsfw ? 'privacy.batchMarked' : 'privacy.batchUnmarked', { count: String(ids.length) }))
}

// 清除结果只下载、不回写,所以这里只是把选中的图交给工具箱,图库本身不动
const router = useRouter()
const { loadLibraryImages } = useMetadataScrubber()
async function batchScrub() {
  const rows = store.images.filter(image => image.id != null && selectedIds.value.has(image.id))
  await loadLibraryImages(rows)
  router.push('/toolbox?tool=metadata-scrubber')
}

// 加到当前画布后保留选择,同批量标记
const { addToCanvas } = useAddToCanvas()
function batchAddToCanvas() {
  const ids = store.images.flatMap(image => image.id != null && selectedIds.value.has(image.id) ? [image.id] : [])
  void addToCanvas(ids.map(id => ({ kind: 'image' as const, id })))
}

// 浮动条上平铺和 ⋯ 菜单里是同一份清单
const batchActions = computed(() => {
  const count = selectedIds.value.size
  return [
    { key: 'mark', label: t('privacy.batchMark'), icon: EyeOff, run: () => batchSetNsfw(true) },
    { key: 'unmark', label: t('privacy.batchUnmark'), icon: Eye, run: () => batchSetNsfw(false) },
    { key: 'scrub', label: t('aigc.scrubSelected', { count: String(count) }), icon: Eraser, run: batchScrub },
    { key: 'canvas', label: t('canvas.addToCanvasCount', { count }), icon: Workflow, run: batchAddToCanvas },
  ]
})

// Reactive current nav label
const currentFolderLabel = computed(() => {
  const item = store.folderNavItems.find(f => f.id === store.selectedFolderId)
  if (!item) return t('aigc.allImages')
  // Translate system folder names
  if (item.id === 'all') return t('aigc.allImages')
  if (item.id === 'uncategorized') return t('aigc.uncategorized')
  if (item.id === 'favorites') return t('common.favorites')
  return item.name
})
</script>

<template>
  <AppShell :title="currentFolderLabel" :padded="false">
    <template #sidebar>
      <FolderPanel />
    </template>

    <template #search>
      <SearchBar v-model="store.searchQuery" :placeholder="t('aigc.searchPlaceholder')" class="w-full" />
    </template>

    <template #toolbar-end>
      <!-- View mode toggle (grid / masonry) -->
      <div class="flex h-8 items-center rounded-full bg-muted p-0.5">
        <button
          class="flex h-7 w-8 items-center justify-center rounded-full transition-colors"
          :class="store.viewMode === 'grid' ? 'bg-thumb text-foreground shadow-thumb' : 'text-muted-foreground hover:text-foreground'"
          :aria-label="t('aigc.viewGrid')"
          :title="t('aigc.viewGrid')"
          @click="store.viewMode = 'grid'"
        >
          <LayoutGrid class="h-3.5 w-3.5" />
        </button>
        <button
          class="flex h-7 w-8 items-center justify-center rounded-full transition-colors"
          :class="store.viewMode === 'masonry' ? 'bg-thumb text-foreground shadow-thumb' : 'text-muted-foreground hover:text-foreground'"
          :aria-label="t('aigc.viewMasonry')"
          :title="t('aigc.viewMasonry')"
          @click="store.viewMode = 'masonry'"
        >
          <Columns3 class="h-3.5 w-3.5" />
        </button>
      </div>

      <!-- Select mode toggle -->
      <Button
        variant="outline"
        size="sm"
        class="gap-1.5 h-8"
        :class="selectMode && 'border-primary bg-primary/10 text-primary hover:bg-primary/15 hover:text-primary'"
        @click="selectMode ? exitSelectMode() : (selectMode = true)"
      >
        <CheckSquare class="h-3.5 w-3.5" />
        <span class="hidden sm:inline text-xs">{{ selectMode ? t('common.exit') : t('common.select') }}</span>
      </Button>

      <DropdownMenu>
        <DropdownMenuTrigger as-child>
          <Button variant="outline" size="sm" class="gap-1.5 h-8">
            <ArrowUpDown class="h-3.5 w-3.5" />
            <span class="hidden sm:inline text-xs">{{ t('common.sort') }}</span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem @click="store.sortField = 'createdAt'; store.sortOrder = 'desc'">
            {{ t('aigc.sortNewest') }}
          </DropdownMenuItem>
          <DropdownMenuItem @click="store.sortField = 'createdAt'; store.sortOrder = 'asc'">
            {{ t('aigc.sortOldest') }}
          </DropdownMenuItem>
          <DropdownMenuItem @click="store.sortField = 'filename'; store.sortOrder = 'asc'">
            {{ t('aigc.sortFilename') }}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </template>

    <template #toolbar-extra>
      <!-- 文件夹没连上时攒下的导入 -->
      <div v-if="heldFiles.length" class="flex flex-wrap items-center gap-2 px-4 pb-2 text-xs">
        <FolderSync class="h-3.5 w-3.5 shrink-0" />
        <span class="flex-1">{{ t(needsChoice ? 'library.heldChoice' : 'library.held', { count: String(heldFiles.length) }) }}</span>
        <Button size="sm" @click="connectAndImport">{{ t(needsChoice ? 'library.heldChoose' : 'library.heldImport') }}</Button>
        <Button size="sm" variant="ghost" @click="heldFiles = []">{{ t('common.cancel') }}</Button>
      </div>

      <!-- Upload progress -->
      <div v-if="isUploading" class="px-4 pb-2">
        <div class="flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 class="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" />
          <div class="flex-1 h-1.5 rounded-full bg-muted overflow-hidden">
            <div
              class="h-full rounded-full bg-primary transition-all duration-300"
              :style="{ width: uploadProgress + '%' }"
            />
          </div>
          <span class="readout w-9 text-right text-xs">{{ uploadProgress }}%</span>
        </div>
      </div>

      <!-- Active tag filters -->
      <div v-if="store.selectedTags.length" class="flex items-center gap-1.5 flex-wrap px-4 pb-2">
        <span class="text-xs text-muted-foreground">{{ t('aigc.filterTags') }}</span>
        <Badge
          v-for="tag in store.selectedTags"
          :key="tag"
          variant="secondary"
          class="gap-1 text-xs cursor-pointer"
          @click="store.toggleTagFilter(tag)"
        >
          {{ tag }}
          <X class="h-3 w-3" />
        </Badge>
      </div>
    </template>

    <div class="p-4" :class="showBatch && 'pb-20'">
      <LibraryUpgradeNotice v-if="upgradeBlocking" />

      <!-- Loading -->
      <div v-else-if="store.isLoading || upgradeState === 'checking'" class="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
        <div v-for="i in 12" :key="i">
          <Skeleton class="aspect-square w-full rounded-lg" />
          <Skeleton class="h-4 w-3/4 mt-2" />
        </div>
      </div>

      <!-- 空库还没选存储方式:空状态就是选择页 -->
      <div v-else-if="needsChoice && store.images.length === 0" class="mt-8">
        <LibraryChooser />
      </div>

      <!-- Empty state: show drop zone -->
      <div v-else-if="store.filteredImages.length === 0 && !store.searchQuery" class="max-w-lg mx-auto mt-8">
        <DropZone :scanning="isUploading" @files="handleUpload" />
        <div class="mt-3 flex justify-center">
          <UploadNsfwToggle />
        </div>
      </div>

      <!-- No results -->
      <div
        v-else-if="store.filteredImages.length === 0 && store.searchQuery"
        class="flex flex-col items-center py-20 text-center"
      >
        <p class="text-muted-foreground">{{ t('aigc.noResults') }}</p>
        <Button variant="link" size="sm" class="mt-2" @click="store.searchQuery = ''">
          {{ t('aigc.clearSearch') }}
        </Button>
      </div>

      <!-- Image Grid -->
      <template v-else>
        <div v-if="showFolderSuggestion" class="panel mb-4 flex flex-wrap items-center gap-3 rounded-lg px-4 py-3 text-xs">
          <FolderInput class="h-4 w-4 shrink-0" />
          <p class="min-w-0 flex-1 leading-relaxed">{{ t('library.suggest') }}</p>
          <Button size="sm" @click="openAboutAt('storage')">{{ t('library.suggestAction') }}</Button>
          <Button size="sm" variant="ghost" @click="dismissSuggestion">{{ t('library.suggestDismiss') }}</Button>
        </div>

        <!-- Drop zone banner when images exist -->
        <DropZone
          class="mb-4"
          :scanning="isUploading"
          @files="handleUpload"
          :label="t('aigc.continueUpload')"
          :sublabel="t('aigc.continueUploadHint')"
        />

        <div class="mb-3 flex items-center justify-between gap-2">
          <p class="text-xs text-muted-foreground">
            {{ t('aigc.imageCount', { count: String(store.filteredImages.length) }) }}
          </p>
          <UploadNsfwToggle />
        </div>

        <MasonryGrid
          v-if="store.viewMode === 'masonry'"
          :images="store.filteredImages"
          :selected-ids="selectedIds"
          :stagger="!hasAnimated"
          @click="viewImage"
          @toggle-favorite="handleToggleFavorite"
        />
        <div v-else class="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
          <ImageCard
            v-for="(image, index) in store.filteredImages"
            :key="image.id"
            :image="image"
            :selected="selectedIds.has(image.id!)"
            :class="hasAnimated ? '' : 'stagger-item'"
            :style="hasAnimated ? undefined : { '--stagger-i': index }"
            @click="viewImage"
            @toggle-favorite="handleToggleFavorite"
          />
        </div>
      </template>
    </div>

    <template #floating>
      <Transition name="fade">
        <div v-if="showBatch" class="panel-float pointer-events-auto flex max-w-full items-center gap-1 rounded-full p-1" role="toolbar" :aria-label="t('aigc.selectedCount', { count: String(selectedIds.size) })">
          <!-- 计数可截断:英文 360px 宽、三位数选中时整条会差几像素,宁截计数也不让「删除」出屏 -->
          <span class="readout min-w-0 truncate px-3 text-xs">{{ t('aigc.selectedCount', { count: String(selectedIds.size) }) }}</span>
          <Button variant="ghost" size="sm" class="h-9 px-3 text-xs" @click="selectAll">
            {{ selectedIds.size === store.filteredImages.length ? t('common.deselectAll') : t('common.selectAll') }}
          </Button>

          <span class="mx-0.5 h-5 w-px shrink-0 bg-border @max-4xl:hidden" aria-hidden="true" />
          <div class="flex shrink-0 items-center gap-1 @max-4xl:hidden">
            <Button v-for="action in batchActions" :key="action.key" variant="ghost" size="sm" class="h-9 gap-1.5 px-3 text-xs" @click="action.run">
              <component :is="action.icon" class="h-3.5 w-3.5" />
              {{ action.label }}
            </Button>
          </div>
          <span class="mx-0.5 h-5 w-px shrink-0 bg-border @max-4xl:hidden" aria-hidden="true" />

          <DropdownMenu>
            <DropdownMenuTrigger as-child>
              <Button variant="ghost" size="icon" class="h-9 w-9 data-[state=open]:bg-accent @4xl:hidden" :aria-label="t('aigc.batchMore')">
                <MoreHorizontal class="h-4 w-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent side="top" align="end" :side-offset="8" class="w-52">
              <DropdownMenuItem v-for="action in batchActions" :key="action.key" class="gap-2" @select="action.run">
                <component :is="action.icon" class="h-4 w-4" />
                {{ action.label }}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          <Button variant="ghost" size="sm" class="h-9 gap-1.5 px-3 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive" @click="batchDelete">
            <Trash2 class="h-3.5 w-3.5" />
            {{ t('common.delete') }}
          </Button>
        </div>
      </Transition>
    </template>

    <!-- Detail Panel -->
    <ImageDetailPanel
      :image="detailImage"
      :open="detailOpen"
      @update:open="detailOpen = $event"
    />
  </AppShell>
</template>
