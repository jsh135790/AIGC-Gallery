<script setup lang="ts">
import { computed, ref, watch, onUnmounted } from 'vue'
import { FileSearch, X, Layers, ChevronDown, ChevronRight, Users, TriangleAlert } from 'lucide-vue-next'
import { useAigcStore } from '@/stores/aigcStore'
import { useI18n } from '@/composables/useI18n'
import { useToast } from '@/composables/useToast'
import { usePrivacyMode } from '@/composables/usePrivacyMode'
import { useFileDrop } from '@/composables/useFileDrop'
import { prettify } from '@/lib/format'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import DropZone from '@/components/common/DropZone.vue'
import ImageLightbox from '@/components/common/ImageLightbox.vue'
import SectionLabel from '@/components/common/SectionLabel.vue'
import SegmentedControl from '@/components/common/SegmentedControl.vue'
import MetadataRow from '@/components/common/MetadataRow.vue'
import { TOOLBAR_ACTIONS_ID } from '@/components/layout/toolbar-targets'
import InspectorChunkTable from './InspectorChunkTable.vue'
import InspectorLibraryScan from './InspectorLibraryScan.vue'
import ToolImageRail from './ToolImageRail.vue'
import {
  useMetadataInspector,
  toEntryRows,
  ENTRY_STATUS_META,
  MATCHED_BY_LABELS,
  STEALTH_COPY_META,
} from '@/composables/useMetadataInspector'

/*
 * 只读的元数据查看器,三层信息:
 *   1 原始条目表 —— 容器里真实存在什么(InspectorChunkTable)
 *   2 解析后字段 —— 解析器从里面取出了什么
 *   3 诊断      —— 命中哪条分支、哪块解不开、哪些键没人消费
 *
 * 第三层才是这个工具存在的理由。字段改名时,前两层的差异告诉你"哪里变了",
 * 第三层告诉你"为什么当前代码没接住" —— 映射仍然由人来写,机器不猜。
 *
 * 载入图之后与编辑器同形:左栏 ToolImageRail(大预览 + 读出 + 换图),右栏三层,
 * 两栏各自滚动;整块都接拖入直接换图(只读,不需要确认)。
 */
const store = useAigcStore()
const { t } = useI18n()
const toast = useToast()
const { session, loading, inspect, clearSession } = useMetadataInspector()

type Mode = 'single' | 'library'
const mode = ref<Mode>('single')
const previewUrl = ref('')
const showRaw = ref(false)
const lightboxOpen = ref(false)

const modeOptions = computed(() => [
  { value: 'single' as const, label: t('inspector.modeSingle'), icon: FileSearch },
  { value: 'library' as const, label: t('inspector.modeLibrary'), icon: Layers },
])

const actionsTarget = `#${TOOLBAR_ACTIONS_ID}`

/** 预览 URL 跟着 blob 走,并在卸载时回收 —— blob URL 生命周期是这个仓库的老坑 */
watch(() => session.value?.blob, blob => {
  if (previewUrl.value) URL.revokeObjectURL(previewUrl.value)
  previewUrl.value = blob ? URL.createObjectURL(blob) : ''
  showRaw.value = false
}, { immediate: true })

onUnmounted(() => {
  if (previewUrl.value) URL.revokeObjectURL(previewUrl.value)
})

/* 只遮预览图,文字不遮 —— 规则同编辑器(见 MetadataEditor 的 previewMasked) */
const privacy = usePrivacyMode()
const previewRevealKey = computed(() => {
  const current = session.value
  if (!current) return ''
  return current.imageId != null ? `aigc:${current.imageId}` : `inspector:${current.filename}:${current.blob.size}`
})
const previewMasked = computed(() => {
  const current = session.value
  if (!current) return false
  const nsfw = current.imageId != null ? store.images.find(item => item.id === current.imageId)?.nsfw : undefined
  return privacy.isMasked(previewRevealKey.value, nsfw)
})

const diagnostics = computed(() => session.value?.metadata.diagnostics ?? null)
const entryRows = computed(() => toEntryRows(diagnostics.value?.entries ?? []))
const unconsumedKeys = computed(() => diagnostics.value?.unconsumedKeys ?? [])

/** 非 PNG 容器只走了 EXIF UserComment 一条窄路,得说清楚,别让用户以为读全了 */
const isPartialContainer = computed(() => {
  const kind = diagnostics.value?.container
  return kind === 'jpeg' || kind === 'webp' || kind === 'avif'
})

const matchedLabel = computed(() => {
  const matched = diagnostics.value?.matchedBy
  if (!matched) return '—'
  const key = MATCHED_BY_LABELS[matched]
  // 没有对应文案时直接显示原串,不隐藏信息
  return key ? t(key) : matched
})

/** 参数全量遍历。派生的 nodeTypes 单独渲染成标签云,不挤在键值行里 */
const paramEntries = computed(() => {
  const params = session.value?.metadata.parameters ?? {}
  return Object.entries(params).filter(
    ([key, value]) => key !== 'nodeTypes' && value !== undefined && value !== null && value !== ''
  )
})

const nodeTypes = computed(() => {
  const value = session.value?.metadata.parameters?.nodeTypes
  return Array.isArray(value) ? value as string[] : []
})

/** 解码出问题的条目。诊断层直接点名,不让用户自己在表里翻 */
const problemEntries = computed(() => entryRows.value.filter(row => row.status !== 'ok'))

/** rawText 是 SD 写回时的 replay 基准 —— 追踪 chunk 有没有漏进来,看这里 */
const rawText = computed(() => prettify(session.value?.metadata.rawText ?? ''))
/** 计数报原始长度,不报美化后的 —— 这个工具的字节/字符数处处都得是原样 */
const rawTextLength = computed(() => session.value?.metadata.rawText.length ?? 0)

async function handleFiles(files: File[]) {
  const file = files[0]
  if (!file) return
  try {
    await inspect({ blob: file, filename: file.name })
    mode.value = 'single'
  } catch {
    toast.error(t('inspector.parseFailed'))
  }
}

const { isDragOver, dropHandlers } = useFileDrop(
  files => void handleFiles(files),
  { disabled: () => loading.value },
)

/** 从全库扫描结果跳进单图检查 */
async function handleInspectFromLibrary(imageId: number) {
  const image = store.images.find(item => item.id === imageId)
  if (!image?.imageData) {
    toast.error(t('inspector.imageMissing'))
    return
  }
  try {
    await inspect({ blob: image.imageData, filename: image.filename, imageId })
    mode.value = 'single'
  } catch {
    toast.error(t('inspector.parseFailed'))
  }
}
</script>

<template>
  <div class="h-full min-w-0">
    <!--
      模式切换与清空放进 AppShell 标题栏(见 toolbar-targets.ts),与编辑器的操作同一个出口。
      注释放在根元素里面 —— 顶层注释会让组件编译成 fragment 根。
    -->
    <Teleport defer :to="actionsTarget">
      <SegmentedControl v-model="mode" :options="modeOptions" :aria-label="t('inspector.modeLabel')" />
      <Button
        v-if="mode === 'single' && session"
        variant="ghost"
        size="icon"
        class="h-8 w-8 shrink-0"
        :title="t('inspector.clear')"
        :aria-label="t('inspector.clear')"
        @click="clearSession"
      >
        <X class="h-3.5 w-3.5" />
      </Button>
    </Teleport>

    <!-- 全库扫描 / 空态:居中一栏。内边距放在 max-w-5xl 外层以保持内容列宽不变 -->
    <div v-if="mode === 'library'" class="p-4 md:p-6">
      <div class="mx-auto min-w-0 max-w-5xl [overflow-wrap:anywhere]">
        <InspectorLibraryScan @inspect="handleInspectFromLibrary" />
      </div>
    </div>

    <div v-else-if="!session" class="p-4 md:p-6">
      <div class="mx-auto flex min-w-0 max-w-5xl flex-col gap-4">
        <DropZone
          :multiple="false"
          accept="image/*"
          :scanning="loading"
          :label="t('inspector.dropLabel')"
          :sublabel="t('inspector.dropSublabel')"
          @files="handleFiles"
        />
        <p class="text-xs leading-relaxed text-muted-foreground">{{ t('inspector.intro') }}</p>
      </div>
    </div>

    <!-- 已载入:两栏工作台,各自滚动;lg 以下塌成单栏整片一起滚 -->
    <div v-else class="relative flex h-full min-w-0 flex-col" v-on="dropHandlers">
      <div
        class="flex-1 overflow-y-auto lg:grid lg:min-h-0 lg:grid-cols-[12rem_minmax(0,1fr)] lg:overflow-visible xl:grid-cols-[14rem_minmax(0,1fr)]"
      >
        <ToolImageRail
          :image-url="previewUrl"
          :filename="session.filename"
          :file-size="session.blob.size"
          :source="session.metadata.source"
          :busy="loading"
          :masked="previewMasked"
          accept="image/*"
          @expand="lightboxOpen = true"
          @reveal="privacy.reveal(previewRevealKey)"
          @pick-file="file => handleFiles([file])"
        >
          <!-- 按魔数判定的容器不在这里重复:左栏「格式」之外,第三层诊断里有一行 -->
          <template #readouts>
            <div class="flex items-baseline justify-between gap-2">
              <span class="micro">{{ t('inspector.parseTime') }}</span>
              <span class="readout truncate text-2xs font-medium">{{ session.parseMs.toFixed(1) }} ms</span>
            </div>
          </template>

          <!-- 非 PNG 容器:说清楚只读了 UserComment,别让人以为读全了 -->
          <template #notices>
            <div
              v-if="isPartialContainer"
              class="flex min-w-0 gap-2 rounded-md bg-warning/10 p-2.5 text-xs leading-relaxed text-warning [overflow-wrap:anywhere]"
            >
              <TriangleAlert class="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{{ t('inspector.partialContainer') }}</span>
            </div>
          </template>
        </ToolImageRail>

        <div class="min-w-0 p-4 md:p-6 lg:min-h-0 lg:overflow-y-auto">
          <div class="mx-auto flex min-w-0 max-w-4xl flex-col gap-4 [overflow-wrap:anywhere]">
            <!-- 层 1:容器里真实存在什么 -->
            <InspectorChunkTable :rows="entryRows" :unconsumed-keys="unconsumedKeys" />

            <!-- 层 2:解析器从里面取出了什么 -->
            <section class="flex flex-col gap-3">
              <SectionLabel>{{ t('inspector.parsedFields') }}</SectionLabel>

              <div v-if="session.metadata.prompt" class="flex flex-col gap-1">
                <SectionLabel>{{ t('metadata.prompt') }}</SectionLabel>
                <pre class="border max-h-32 overflow-auto rounded-md bg-background px-2.5 py-2 font-mono text-2xs leading-relaxed break-all whitespace-pre-wrap">{{ session.metadata.prompt }}</pre>
              </div>

              <div v-if="session.metadata.negativePrompt" class="flex flex-col gap-1">
                <SectionLabel>{{ t('metadata.negativePrompt') }}</SectionLabel>
                <pre class="border max-h-24 overflow-auto rounded-md bg-background px-2.5 py-2 font-mono text-2xs leading-relaxed break-all whitespace-pre-wrap text-muted-foreground">{{ session.metadata.negativePrompt }}</pre>
              </div>

              <div v-if="paramEntries.length" class="grid min-w-0 grid-cols-1 gap-x-5 gap-y-1.5 sm:grid-cols-2">
                <MetadataRow
                  v-for="([key, value], i) in paramEntries"
                  :key="key"
                  :label="key"
                  :value="value"
                  :index="i"
                  compact
                />
              </div>
              <p v-else class="micro">{{ t('inspector.noParams') }}</p>

              <div v-if="nodeTypes.length" class="flex flex-col gap-1">
                <SectionLabel>{{ t('metadata.nodeTypes') }} · {{ nodeTypes.length }}</SectionLabel>
                <div class="flex max-h-32 flex-wrap gap-1 overflow-auto">
                  <Badge v-for="type in nodeTypes" :key="type" variant="outline" class="max-w-full whitespace-normal text-2xs font-mono [overflow-wrap:anywhere]">
                    {{ type }}
                  </Badge>
                </div>
              </div>

              <div v-if="session.metadata.v4Data" class="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <Users class="h-3.5 w-3.5 shrink-0 self-center text-muted-foreground" />
                <SectionLabel>NAI v4</SectionLabel>
                <span class="micro">
                  {{ t('metadata.characterPrompts') }} · {{ session.metadata.v4Data.characters.length }}
                </span>
                <Badge v-if="session.metadata.v4Data.useOrder" variant="outline" class="text-2xs">{{ t('metadata.useOrder') }}</Badge>
                <Badge v-if="session.metadata.v4Data.useCoords" variant="outline" class="text-2xs">{{ t('metadata.useCoords') }}</Badge>
                <Badge v-if="session.metadata.v4Data.legacyUc" variant="outline" class="text-2xs">{{ t('metadata.legacyUc') }}</Badge>
              </div>

              <!-- rawText:写回 SD 时的 replay 基准,单独可折叠 -->
              <div v-if="rawText" class="flex flex-col">
                <button
                  type="button"
                  class="micro flex items-center gap-1.5 py-1 text-left transition-colors hover:text-foreground"
                  :aria-expanded="showRaw"
                  @click="showRaw = !showRaw"
                >
                  <ChevronDown v-if="showRaw" class="h-3 w-3" />
                  <ChevronRight v-else class="h-3 w-3" />
                  {{ t('inspector.rawText') }} · {{ t('common.charCount', { count: rawTextLength }) }}
                </button>
                <pre
                  v-if="showRaw"
                  class="border max-h-72 overflow-auto rounded-md bg-background px-2.5 py-2 font-mono text-2xs leading-relaxed break-all whitespace-pre-wrap text-muted-foreground"
                >{{ rawText }}</pre>
              </div>
            </section>

            <!-- 层 3:命中了哪条分支、哪块解不开、哪些键没人消费 —— 这一层才是工具存在的理由 -->
            <section class="panel flex flex-col gap-3 rounded-lg p-4">
              <SectionLabel>{{ t('inspector.diagnostics') }}</SectionLabel>

              <div class="flex flex-col gap-1.5">
                <div class="flex items-baseline justify-between gap-2">
                  <span class="micro shrink-0">{{ t('inspector.matchedBy') }}</span>
                  <span class="readout min-w-0 text-right font-mono text-xs font-medium">{{ matchedLabel }}</span>
                </div>
                <div class="flex items-baseline justify-between gap-2">
                  <span class="micro shrink-0">{{ t('inspector.container') }}</span>
                  <span class="readout font-mono text-xs font-medium">{{ diagnostics?.container ?? '—' }}</span>
                </div>
                <div class="flex items-baseline justify-between gap-2">
                  <span class="micro shrink-0">{{ t('inspector.entryCount') }}</span>
                  <span class="readout font-mono text-xs font-medium">{{ entryRows.length }}</span>
                </div>
                <div class="flex items-baseline justify-between gap-2">
                  <span class="micro shrink-0">{{ t('inspector.stealthCopy') }}</span>
                  <span
                    class="readout min-w-0 text-right font-mono text-xs font-medium"
                    :class="STEALTH_COPY_META[session.stealthCopy.state].tone"
                  >
                    {{ t(STEALTH_COPY_META[session.stealthCopy.state].label) }}
                    <template v-if="'channel' in session.stealthCopy"> · {{ session.stealthCopy.channel }}</template>
                  </span>
                </div>
              </div>
              <p v-if="session.stealthCopy.state === 'mismatch'" class="micro leading-relaxed text-destructive">
                {{ t('inspector.stealthCopy.mismatchExplain') }}
              </p>

              <div v-if="problemEntries.length" class="flex flex-col gap-1">
                <SectionLabel>{{ t('inspector.decodeIssues') }} · {{ problemEntries.length }}</SectionLabel>
                <div
                  v-for="(row, i) in problemEntries"
                  :key="`${row.keyword}-${i}`"
                  class="flex items-baseline gap-2"
                >
                  <span class="min-w-0 flex-1 truncate font-mono text-xs">
                    {{ row.keyword || t('inspector.emptyKeyword') }}
                  </span>
                  <span class="micro shrink-0" :class="ENTRY_STATUS_META[row.status].tone">
                    {{ t(ENTRY_STATUS_META[row.status].label) }}
                  </span>
                </div>
              </div>

              <!-- 没人消费的键:上游改名后第一时间出现在这里,映射由人来写 -->
              <div v-if="unconsumedKeys.length" class="flex flex-col gap-1">
                <SectionLabel>{{ t('inspector.unconsumedKeys') }} · {{ unconsumedKeys.length }}</SectionLabel>
                <p class="text-2xs leading-relaxed break-all text-dim">{{ unconsumedKeys.join(', ') }}</p>
                <p class="micro leading-relaxed">{{ t('inspector.unconsumedExplain') }}</p>
              </div>

              <p v-if="session.metadata.stealth" class="micro leading-relaxed text-warning">
                {{ t('inspector.stealthNote') }}
              </p>

              <p v-if="!problemEntries.length && !unconsumedKeys.length" class="micro">
                {{ t('inspector.diagnosticsClean') }}
              </p>
            </section>
          </div>
        </div>
      </div>

      <!-- 拖入换图的提示层。pointer-events-none:不能挡住底下工作台收 dragleave / drop -->
      <div
        v-if="isDragOver"
        class="pointer-events-none absolute inset-2 z-20 flex items-center justify-center rounded-lg border-2 border-dashed border-primary bg-primary/10"
      >
        <span class="panel rounded-full px-3.5 py-1.5 text-xs font-medium text-foreground">{{ t('dropzone.dropToReplace') }}</span>
      </div>

      <ImageLightbox
        :open="lightboxOpen"
        :src="previewUrl"
        :filename="session.filename"
        :masked="previewMasked"
        @update:open="lightboxOpen = $event"
      />
    </div>
  </div>
</template>
