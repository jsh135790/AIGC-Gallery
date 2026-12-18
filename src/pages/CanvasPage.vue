<script setup lang="ts">
/*
 * 画布页。素材栏在 AppShell 的侧栏槽里;顶栏只放画布切换与对比;
 * 工具(选择 / 抓手)、新建节点、撤销重做、缩放在画布底部的浮动工具条上,内容区整块是画布板。
 * 模板顶层不写注释(见 CLAUDE.md:dev 构建下会变成片段根,离开路由后整页空白)。
 */
import { computed, onMounted, ref, watch } from 'vue'
import { useMediaQuery } from '@vueuse/core'
import { Plus, Columns2, Workflow } from 'lucide-vue-next'
import AppShell from '@/components/layout/AppShell.vue'
import CanvasBoard, { type CanvasTool } from '@/components/canvas/CanvasBoard.vue'
import CanvasBottomBar from '@/components/canvas/CanvasBottomBar.vue'
import CanvasLibrarySidebar from '@/components/canvas/CanvasLibrarySidebar.vue'
import CanvasSwitcher from '@/components/canvas/CanvasSwitcher.vue'
import CompareDialog from '@/components/canvas/CompareDialog.vue'
import LibraryUpgradeNotice from '@/components/storage/LibraryUpgradeNotice.vue'
import { useArtistStore } from '@/stores/artistStore'
import { useAigcStore } from '@/stores/aigcStore'
import { useCanvasStore, type CanvasItem } from '@/stores/canvasStore'
import { useI18n } from '@/composables/useI18n'
import { liftToastsWhile, useToast } from '@/composables/useToast'
import { useLibraryUpgrade } from '@/lib/library/runtime'
import { requireLibraryChoice, useLibraryAccess } from '@/composables/useLibraryAccess'
import { canvasErrorKey, useAddToCanvas } from '@/composables/useAddToCanvas'

const store = useCanvasStore()
const artistStore = useArtistStore()
const aigcStore = useAigcStore()
const { t } = useI18n()
const toast = useToast()
const { state: upgradeState } = useLibraryUpgrade()
const upgradeBlocking = computed(() => upgradeState.value === 'running' || upgradeState.value === 'failed')
// 画布开着时底部有工具条,toast 让开它
liftToastsWhile(() => !!store.current && !upgradeBlocking.value)
const { generation } = useLibraryAccess()
const { addToCanvas } = useAddToCanvas()

const board = ref<InstanceType<typeof CanvasBoard> | null>(null)

/* 工具记在本机(不按画布 id 记,换库不用清;不进 SETTING_KEYS),默认抓手 */
const TOOL_KEY = 'aigc-gallery:canvas-tool'
function readTool(): CanvasTool {
  try { return localStorage.getItem(TOOL_KEY) === 'select' ? 'select' : 'hand' } catch { return 'hand' }
}
const tool = ref<CanvasTool>(readTool())
watch(tool, value => {
  try { localStorage.setItem(TOOL_KEY, value) } catch { /* 存不下就只在本次会话里记着 */ }
})
const compareOpen = ref(false)
const compareIds = ref<number[]>([])

/*
 * 手机上顶栏不放「画布」标题(切换器上就是画布名),对比只留图标和选中数:
 * 英文下「Canvas」+ 切换器 +「Compare (3)」要 390px 以上,第一行放不下。
 */
const isMobile = useMediaQuery('(max-width: 767px)')
const compareLabel = computed(() => selectedImages.value.length
  ? t('canvas.compareCount', { count: selectedImages.value.length })
  : t('canvas.compare'))

// 载入被升级失败挡住时记一笔,等升级完成再补载(同图库页)
let loadBlocked = false
function load() {
  loadBlocked = false
  const loads = [
    artistStore.loadAll(),
    aigcStore.loadAll(),
    store.loadAll(),
  ]
  Promise.all(loads).catch(error => {
    console.error('Failed to load canvas data:', error)
    if (upgradeState.value === 'failed') loadBlocked = true
    else toast.error(t('canvas.loadFailed'))
  })
}
onMounted(load)
watch(upgradeState, next => {
  if (next === 'done' && loadBlocked) load()
})

// 换了库:对比弹层里的图片 id 是另一张图;画布本身由 store 清掉当前画布并重载
watch(generation, () => {
  compareOpen.value = false
  compareIds.value = []
})

const zoom = computed(() => board.value?.viewport.zoom ?? 1)
const selectedImages = computed(() => board.value?.selectedImageIds ?? [])
const canCompare = computed(() => selectedImages.value.length >= 2 && selectedImages.value.length <= 4)

function openCompare() {
  if (!canCompare.value) return
  compareIds.value = [...selectedImages.value]
  compareOpen.value = true
}

function addFromSidebar(item: CanvasItem) {
  if (!board.value) return
  const center = board.value.centerWorld()
  // 节点左上角放在中心偏左上,让节点本身大致居中
  void addToCanvas([item], { x: Math.round(center.x - 100), y: Math.round(center.y - 100) })
}

async function createFirst() {
  if (!requireLibraryChoice()) return
  try {
    await store.createCanvas(t('canvas.untitled'))
  } catch (error) {
    toast.error(t(canvasErrorKey(error)))
  }
}

const pill = 'flex h-8 shrink-0 items-center gap-1.5 rounded-full border bg-background px-3 text-[13px] font-medium transition-colors hover:bg-accent disabled:pointer-events-none disabled:opacity-45'
</script>

<template>
  <AppShell :title="isMobile ? '' : t('canvas.title')" :padded="false">
    <template #sidebar>
      <CanvasLibrarySidebar :nodes="store.current?.nodes ?? []" @add="addFromSidebar" @locate="item => board?.locate(item)" />
    </template>

    <template #toolbar>
      <CanvasSwitcher />
    </template>

    <template #toolbar-end>
      <button
        type="button"
        :class="pill"
        :disabled="!canCompare"
        :title="canCompare ? undefined : t('canvas.compareHint')"
        :aria-label="compareLabel"
        @click="openCompare"
      >
        <Columns2 class="h-3.5 w-3.5" />
        <span class="max-md:hidden">{{ compareLabel }}</span>
        <span v-if="selectedImages.length" class="readout md:hidden">{{ selectedImages.length }}</span>
      </button>
    </template>

    <div class="@container relative h-full overflow-hidden">
      <div v-if="upgradeBlocking" class="p-4">
        <LibraryUpgradeNotice />
      </div>
      <template v-else-if="store.current">
        <CanvasBoard ref="board" v-model:tool="tool" :canvas="store.current" />
        <div class="pointer-events-none absolute inset-x-4 bottom-4 z-20 flex justify-center">
          <CanvasBottomBar
            v-model:tool="tool"
            class="pointer-events-auto"
            :zoom="zoom"
            :can-undo="store.canUndo"
            :can-redo="store.canRedo"
            @add="kind => board?.addNode(kind)"
            @undo="board?.undo()"
            @redo="board?.redo()"
            @zoom-in="board?.zoomIn()"
            @zoom-out="board?.zoomOut()"
            @zoom-reset="board?.zoomTo(1)"
            @fit="board?.fit()"
          />
        </div>
      </template>
      <div v-else-if="store.loaded" class="flex h-full flex-col items-center justify-center gap-4 px-6 text-center">
        <span class="flex h-12 w-12 items-center justify-center rounded-full bg-muted text-muted-foreground">
          <Workflow class="h-5 w-5" />
        </span>
        <div class="space-y-1.5">
          <p class="text-lg font-medium">{{ t('canvas.emptyTitle') }}</p>
          <p class="max-w-sm text-[13px] text-muted-foreground">{{ t('canvas.emptyDesc') }}</p>
        </div>
        <button
          type="button"
          class="flex h-9 items-center gap-1.5 rounded-full bg-primary px-4 text-sm font-medium text-primary-foreground transition-opacity hover:opacity-90"
          @click="createFirst"
        >
          <Plus class="h-4 w-4" />
          {{ t('canvas.new') }}
        </button>
      </div>
    </div>

    <CompareDialog v-model:open="compareOpen" :image-ids="compareIds" />
  </AppShell>
</template>
