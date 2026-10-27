<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue'
import { Download, Eraser, Eye, ImagePlus, Loader2, ShieldCheck, X } from 'lucide-vue-next'
import { useAigcStore } from '@/stores/aigcStore'
import { useI18n } from '@/composables/useI18n'
import { usePrivacyMode } from '@/composables/usePrivacyMode'
import { useFileDrop } from '@/composables/useFileDrop'
import { useMetadataScrubber } from '@/composables/useMetadataScrubber'
import type { ScrubItem, ScrubPreset } from '@/composables/useMetadataScrubber'
import { SOURCE_LABELS } from '@/composables/useMetadataInspector'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import DropZone from '@/components/common/DropZone.vue'
import SectionLabel from '@/components/common/SectionLabel.vue'
import SegmentedControl from '@/components/common/SegmentedControl.vue'
import ScrubberFieldPicker from './ScrubberFieldPicker.vue'

/*
 * 元数据清除:发图前清掉提示词 / 生成信息。三档预设 ——
 *   全部清除   任何来源的 PNG / WebP / JPEG,只留渲染必需的块,连像素里的隐写一起抹
 *   隐藏提示词 PNG 的 SD / NAI,删提示词类分组,留参数与模型
 *   自定义     同上,按组或单字段勾
 * 结果只下载,不回写图库;每张输出都重跑读侧自检,「全部清除」有残留就拦下。
 *
 * 空态只有一个占满宽度的拖放框:设置栏先摆出来会挤掉拖放区,而没图时它也没什么可设的。
 * 有图之后宽屏两栏:左 = 图片列表,右 = 设置栏(预设 → 字段 → 文件名 → 动作),
 * 勾选表因此排在它所依赖的图片旁边而不是上面。窄屏塌成单栏,DOM 顺序即 图片 → 设置。
 */
const store = useAigcStore()
const { t } = useI18n()
const privacy = usePrivacyMode()
const {
  items, preset, keepOriginalName, running, progress, doneItems, skippedItems, outputNames,
  addFiles, removeItem, clearItems, run, stripSkipped, download,
} = useMetadataScrubber()

const PRESETS: ScrubPreset[] = ['strip-all', 'hide-prompt', 'custom']
const ACCEPT = 'image/png,image/jpeg,image/webp,image/avif'

const adding = ref(false)
const fileInput = ref<HTMLInputElement | null>(null)
const expandedKey = ref<string | null>(null)

/*
 * 缩略图 URL 按 item.key 管:列表是模块级单例,组件卸载后还在,URL 却必须跟着组件走 ——
 * 新项建、移出的项回收、卸载时全部回收(blob URL 生命周期是这个仓库的老坑)。
 */
const previewUrls = ref(new Map<string, string>())
watch(() => items.value.map(item => item.key), keys => {
  const next = new Map<string, string>()
  for (const item of items.value) {
    next.set(item.key, previewUrls.value.get(item.key) ?? URL.createObjectURL(item.preview))
  }
  for (const [key, url] of previewUrls.value) {
    if (!keys.includes(key)) URL.revokeObjectURL(url)
  }
  previewUrls.value = next
}, { immediate: true })

onUnmounted(() => {
  for (const url of previewUrls.value.values()) URL.revokeObjectURL(url)
})

/* 只遮缩略图。图库项沿用图库的 nsfw 与 reveal key,拖入项没有标记,只在「全部遮挡」时遮 */
function revealKey(item: ScrubItem): string {
  return item.imageId != null ? `aigc:${item.imageId}` : `scrub:${item.key}`
}
function isMasked(item: ScrubItem): boolean {
  const nsfw = item.imageId != null
    ? store.images.find(image => image.id === item.imageId)?.nsfw ?? item.nsfw
    : undefined
  return privacy.isMasked(revealKey(item), nsfw)
}

async function handleFiles(files: File[]) {
  if (!files.length) return
  adding.value = true
  try {
    await addFiles(files)
  } finally {
    adding.value = false
  }
}

/* 列表出现以后拖放框就没了,整块列表面板接着收拖入的图 */
const { isDragOver, dropHandlers } = useFileDrop(
  files => void handleFiles(files),
  { disabled: () => running.value || adding.value },
)

const presetOptions = computed(() => PRESETS.map(option => ({
  value: option,
  label: t(`scrubber.preset.${option}`),
})))

function handleInputChange(event: Event) {
  const input = event.target as HTMLInputElement
  const files = Array.from(input.files ?? [])
  input.value = ''
  void handleFiles(files)
}

/** 跑之前就能看出会被跳过的图 —— 提前标出来,别让用户点完才发现 */
function pendingSkip(item: ScrubItem): string | null {
  if (preset.value === 'strip-all') return item.container ? null : t('scrubber.skip.unsupported-container')
  return item.inventory.ok ? null : t(`scrubber.skip.${item.inventory.reason}`)
}

type Tone = 'ok' | 'muted' | 'bad'

function resultLine(item: ScrubItem): { text: string; tone: Tone } | null {
  const result = item.result
  if (!result) {
    const skip = pendingSkip(item)
    return skip ? { text: skip, tone: 'muted' } : null
  }
  if (result.status === 'skipped') return { text: t(`scrubber.skip.${result.reason}`), tone: 'muted' }
  if (result.status === 'failed') {
    const text = result.reason === 'residue'
      ? t('scrubber.fail.residue', { items: (result.residue ?? []).join(', ') })
      : t(`scrubber.fail.${result.reason}`)
    return { text, tone: 'bad' }
  }
  const count = result.output.removed.length
  return {
    text: count ? t('scrubber.status.done', { count }) : t('scrubber.status.doneNothing'),
    tone: 'ok',
  }
}

const TONE_CLASS: Record<Tone, string> = {
  ok: 'text-success',
  muted: 'text-dim',
  bad: 'text-destructive',
}

function toggleDetails(key: string) {
  expandedKey.value = expandedKey.value === key ? null : key
}

const canRun = computed(() => items.value.length > 0 && !running.value && !adding.value)
const hasResults = computed(() => items.value.some(item => item.result))
</script>

<template>
  <div class="p-4 md:p-6">
    <!-- 内边距由工具自管(Toolbox 页 padded=false),放在 max-w-5xl 外层以保持内容列宽不变 -->
    <!-- 空态:拖放框独占整宽,说明放在下面(与编辑器 / 查看器的空态同形) -->
    <div v-if="!items.length" class="mx-auto flex min-w-0 max-w-5xl flex-col gap-4">
      <DropZone
        multiple
        :accept="ACCEPT"
        :scanning="adding"
        :label="t('scrubber.dropLabel')"
        :sublabel="t('scrubber.dropSublabel')"
        @files="handleFiles"
      />
      <p class="text-xs leading-relaxed text-muted-foreground">{{ t('scrubber.footnote') }}</p>
    </div>

    <div
      v-else
      class="mx-auto grid min-w-0 max-w-5xl gap-4 [overflow-wrap:anywhere] lg:grid-cols-[minmax(0,1fr)_20rem] lg:items-start"
    >
      <!-- 左栏:图片列表 -->
      <section class="panel relative flex min-w-0 flex-col rounded-lg" v-on="dropHandlers">
        <div class="flex items-center justify-between gap-2 border-b px-4 py-2.5">
          <SectionLabel>{{ t('scrubber.images') }} · {{ items.length }}</SectionLabel>
          <div class="flex items-center gap-1">
            <Button
              variant="ghost"
              size="sm"
              class="h-7 gap-1.5 text-xs"
              :disabled="running || adding"
              @click="fileInput?.click()"
            >
              <Loader2 v-if="adding" class="h-3.5 w-3.5 animate-spin" />
              <ImagePlus v-else class="h-3.5 w-3.5" />
              {{ t('scrubber.addImages') }}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              class="h-7 text-xs"
              :disabled="running"
              @click="clearItems"
            >
              {{ t('scrubber.clearList') }}
            </Button>
            <input
              ref="fileInput"
              type="file"
              multiple
              :accept="ACCEPT"
              class="hidden"
              @change="handleInputChange"
            />
          </div>
        </div>

        <!-- 窄屏封顶,免得设置栏被推到几屏之外;宽屏设置栏 sticky,列表随页面滚 -->
        <ul class="flex max-h-[28rem] flex-col overflow-auto lg:max-h-none">
          <li
            v-for="item in items"
            :key="item.key"
            class="flex flex-col gap-2 border-b px-4 py-2.5 last:border-b-0"
          >
            <div class="flex items-center gap-3">
              <div class="hair relative h-12 w-12 shrink-0 overflow-hidden rounded-md bg-muted">
                <img
                  v-if="previewUrls.get(item.key)"
                  :src="previewUrls.get(item.key)"
                  :alt="item.filename"
                  class="h-full w-full object-cover [--privacy-blur:8px]"
                  :class="isMasked(item) && 'privacy-mask'"
                />
                <button
                  v-if="isMasked(item)"
                  type="button"
                  class="absolute inset-0 flex items-center justify-center text-white/80 transition-colors hover:text-white"
                  :aria-label="t('privacy.reveal')"
                  :title="t('privacy.reveal')"
                  @click="privacy.reveal(revealKey(item))"
                >
                  <Eye class="h-3.5 w-3.5" />
                </button>
              </div>

              <div class="min-w-0 flex-1">
                <p class="truncate font-mono text-xs font-medium" :title="item.filename">{{ item.filename }}</p>
                <div class="mt-0.5 flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
                  <span class="micro">{{ item.container ?? '—' }}</span>
                  <span class="micro">{{ SOURCE_LABELS[item.source] }}</span>
                  <!-- 结果行不用 .micro:它会大写,而文件名、chunk 关键字都区分大小写 -->
                  <span
                    v-if="resultLine(item)"
                    class="text-2xs"
                    :class="TONE_CLASS[resultLine(item)!.tone]"
                  >
                    {{ resultLine(item)!.text }}
                  </span>
                  <button
                    v-if="item.result?.status === 'done'"
                    type="button"
                    class="text-2xs text-dim underline-offset-2 transition-colors hover:text-foreground hover:underline"
                    :aria-expanded="expandedKey === item.key"
                    @click="toggleDetails(item.key)"
                  >
                    {{ t('scrubber.status.details') }}
                  </button>
                </div>
              </div>

              <Button
                variant="ghost"
                size="icon"
                class="h-7 w-7 shrink-0"
                :title="t('scrubber.removeItem')"
                :aria-label="t('scrubber.removeItem')"
                :disabled="running"
                @click="removeItem(item.key)"
              >
                <X class="h-3.5 w-3.5" />
              </Button>
            </div>

            <!-- 成功项的明细:删了什么、还剩什么、自检结论。缩进 = 缩略图 48px + 间距 12px -->
            <div
              v-if="item.result?.status === 'done' && expandedKey === item.key"
              class="ml-[3.75rem] flex flex-col gap-1.5"
            >
              <div class="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
                <span class="flex items-center gap-1 text-2xs text-success">
                  <ShieldCheck class="h-3 w-3" />
                  {{ t('scrubber.status.verified') }}
                </span>
                <span v-if="item.result.output.stealthWiped" class="text-2xs text-primary">
                  {{ t('scrubber.status.stealthWiped') }}
                </span>
                <span v-if="outputNames.get(item.key)" class="font-mono text-2xs text-dim">
                  {{ t('scrubber.status.outputName', { name: outputNames.get(item.key)! }) }}
                </span>
              </div>
              <p
                v-for="warning in item.result.output.warnings"
                :key="warning"
                class="text-2xs leading-relaxed text-warning"
              >
                {{ t(`scrubber.warn.${warning}`) }}
              </p>
              <div v-if="item.result.output.removed.length" class="flex flex-col gap-0.5">
                <SectionLabel>{{ t('scrubber.status.removed') }} · {{ item.result.output.removed.length }}</SectionLabel>
                <p class="font-mono text-2xs leading-relaxed break-all text-dim">
                  {{ item.result.output.removed.join(', ') }}
                </p>
              </div>
              <div v-if="item.result.verify.remaining.length" class="flex flex-col gap-0.5">
                <SectionLabel>{{ t('scrubber.status.remaining') }} · {{ item.result.verify.remaining.length }}</SectionLabel>
                <p class="font-mono text-2xs leading-relaxed break-all text-dim">
                  {{ item.result.verify.remaining.join(', ') }}
                </p>
              </div>
            </div>
          </li>
        </ul>

        <!-- 拖入追加的提示层。pointer-events-none:不能挡住底下面板收 dragleave / drop -->
        <div
          v-if="isDragOver"
          class="pointer-events-none absolute inset-1 z-10 flex items-center justify-center rounded-md border-2 border-dashed border-primary bg-primary/10"
        >
          <span class="panel rounded-md px-3 py-1.5 text-xs text-primary">{{ t('dropzone.dropToAdd') }}</span>
        </div>
      </section>

      <!-- 右栏:设置。top-6 = 外层 p-6,贴顶时与初始位置齐平 -->
      <aside class="panel flex min-w-0 flex-col rounded-lg lg:sticky lg:top-6">
        <div class="flex flex-col gap-2 p-4">
          <SectionLabel>{{ t('scrubber.presetLabel') }}</SectionLabel>
          <SegmentedControl
            v-model="preset"
            stretch
            :options="presetOptions"
            :disabled="running"
            :aria-label="t('scrubber.presetLabel')"
          />
          <p class="text-xs leading-relaxed text-muted-foreground">{{ t(`scrubber.presetDesc.${preset}`) }}</p>
        </div>

        <div v-if="preset === 'custom'" class="border-t p-4">
          <ScrubberFieldPicker />
        </div>

        <div class="flex flex-col gap-3 border-t p-4">
          <button
            type="button"
            class="flex w-full items-center justify-between gap-3 rounded-md border px-3 py-2 text-left text-xs transition-colors hover:bg-accent"
            :aria-pressed="keepOriginalName"
            @click="keepOriginalName = !keepOriginalName"
          >
            <span class="flex min-w-0 flex-col gap-0.5">
              <span>{{ t('scrubber.keepOriginalName') }}</span>
              <span class="text-2xs leading-relaxed text-dim">{{ t('scrubber.keepOriginalNameHint') }}</span>
            </span>
            <Switch :model-value="keepOriginalName" class="pointer-events-none" tabindex="-1" />
          </button>

          <div class="flex flex-col gap-2">
            <Button size="sm" class="h-8 w-full gap-2 text-xs" :disabled="!canRun" @click="run">
              <Loader2 v-if="running" class="h-3.5 w-3.5 animate-spin" />
              <Eraser v-else class="h-3.5 w-3.5" />
              {{ running ? t('scrubber.running', { done: progress.done, total: progress.total }) : t('scrubber.run') }}
            </Button>
            <Button
              v-if="doneItems.length"
              variant="outline"
              size="sm"
              class="h-8 w-full gap-2 text-xs"
              :disabled="running"
              @click="download"
            >
              <Download class="h-3.5 w-3.5" />
              {{ doneItems.length > 1 ? t('scrubber.downloadZip', { count: doneItems.length }) : t('scrubber.download') }}
            </Button>
            <Button
              v-if="hasResults && skippedItems.length"
              variant="outline"
              size="sm"
              class="h-8 w-full text-xs"
              :disabled="running"
              @click="stripSkipped"
            >
              {{ t('scrubber.stripSkipped', { count: skippedItems.length }) }}
            </Button>
          </div>
        </div>

        <p class="border-t px-4 py-3 text-2xs leading-relaxed text-dim">{{ t('scrubber.footnote') }}</p>
      </aside>
    </div>
  </div>
</template>
