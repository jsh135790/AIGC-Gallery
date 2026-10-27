<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue'
import { ChevronDown, Database, Download, RotateCcw, TriangleAlert, Users, X } from 'lucide-vue-next'
import { useI18n } from '@/composables/useI18n'
import { useFileDrop } from '@/composables/useFileDrop'
import {
  cloneParsedMetadata,
  editableContainer,
  useMetadataEditor,
  type ChangedField,
  type EditorSession,
  type ParamRow,
} from '@/composables/useMetadataEditor'
import { useAigcStore } from '@/stores/aigcStore'
import { useToast } from '@/composables/useToast'
import { usePrivacyMode } from '@/composables/usePrivacyMode'
import { parseImageMetadata } from '@/lib/parser'
import { COMMON_PARAMETER_KEYS, PARAMETER_LABEL_KEYS, formatMetadataValue } from '@/lib/metadata-display'
import { DERIVED_FIELDS } from '@/lib/parser/fields'
import { MetadataWriteError, writePNGMetadataWithReport } from '@/lib/parser/png-writer'
import type { StealthWriteOutcome } from '@/lib/parser/png-writer'
import { writeNAIWebPMetadata } from '@/lib/parser/webp-writer'
import { downloadBlob } from '@/lib/download'
import type { ImageSource } from '@/types'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import DropZone from '@/components/common/DropZone.vue'
import ImageLightbox from '@/components/common/ImageLightbox.vue'
import SectionLabel from '@/components/common/SectionLabel.vue'
import { TOOLBAR_ACTIONS_ID, TOOLBAR_STATUS_ID } from '@/components/layout/toolbar-targets'
import MetadataCharacterCard from './MetadataCharacterCard.vue'
import MetadataParamsRail from './MetadataParamsRail.vue'
import MetadataPromptGroove from './MetadataPromptGroove.vue'
import ToolImageRail from './ToolImageRail.vue'

const { t } = useI18n()
const aigcStore = useAigcStore()
const { success, error, info, warning } = useToast()
const {
  session,
  changedFields,
  isDirty,
  setEditingImage,
  clearSession,
  resetAll,
  revertField,
  commitAsOriginal,
} = useMetadataEditor()

function paramLabel(key: string): string {
  return PARAMETER_LABEL_KEYS[key] ? t(PARAMETER_LABEL_KEYS[key]) : key
}

/** 值来自独立 tEXt chunk(原样透传),在这里改不会写进 Comment JSON */
const LOCKED_PARAM_FIELDS = new Set(['source', 'generation_time'])

/** 文件选择框的过滤。webp 里只有 NAI 的 EXIF 外壳能编辑,其余进来后由 editableContainer 挡住并说明 */
const EDITOR_ACCEPT = 'image/png,image/webp'

const NOTICE_TONE_CLASS = {
  bad: 'bg-destructive/10 text-destructive',
  warn: 'bg-warning/10 text-warning',
  info: 'bg-info/10 text-info',
} as const

const imageUrl = ref('')
const lightboxOpen = ref(false)
const busy = ref(false)
const confirmMode = ref<'reset' | 'replace' | 'close' | null>(null)
const pendingFile = ref<File | null>(null)

/*
 * blob URL 的生命周期规矩:进来时建、卸载时撤。会话本身不随组件卸载消失,
 * 所以重新挂载时 immediate 的 watcher 会再建一个。
 */
watch(() => session.value?.blob, blob => {
  if (imageUrl.value) URL.revokeObjectURL(imageUrl.value)
  imageUrl.value = blob ? URL.createObjectURL(blob) : ''
}, { immediate: true })

onUnmounted(() => {
  if (imageUrl.value) URL.revokeObjectURL(imageUrl.value)
  imageUrl.value = ''
})

const source = computed<ImageSource>(() => session.value?.source ?? 'unknown')
const isUnsupported = computed(() => source.value === 'comfyui')

/*
 * 工具箱只遮图、不遮文字:编辑器是专门点进来的,把可编辑的文本框遮了它就没法用。
 * 从图库来的会话复用 aigc:<id>(在详情面板揭开过就不再遮),标记现查 store —— 会话里不另存一份,
 * 免得在详情面板改了标记这里还是旧值。直接拖进来的散文件没有标记,只在全遮档下遮。
 */
const privacy = usePrivacyMode()
const previewRevealKey = computed(() => {
  const current = session.value
  if (!current) return ''
  return current.id ? `aigc:${current.id}` : `editor:${current.filename}:${current.blob.size}`
})
const previewMasked = computed(() => {
  const current = session.value
  if (!current) return false
  const nsfw = current.id ? aigcStore.images.find(item => String(item.id) === current.id)?.nsfw : undefined
  return privacy.isMasked(previewRevealKey.value, nsfw)
})
const isBare = computed(() => source.value === 'unknown')
const canWriteBack = computed(() => Boolean(session.value?.id) && !isUnsupported.value && !isBare.value)
const characters = computed(() => session.value?.metadata.v4Data?.characters ?? [])

/*
 * 标题栏里的来源读出。写法与左栏读出一致(SD WebUI / NovelAI),普通灰字 ——
 * 原来那只描边小框 + .micro 大写把「NAI · V4 · 1 个角色」拉成一串 10px 散字。
 */
const sourceText = computed(() => {
  const current = session.value
  if (!current) return ''
  if (current.source === 'nai') {
    const count = current.metadata.v4Data?.characters.length ?? 0
    return count ? `NovelAI V4 · ${t('metadata.characterCount', { count })}` : 'NovelAI'
  }
  if (current.source === 'sd') return 'SD WebUI'
  if (current.source === 'comfyui') return 'ComfyUI'
  return t('metadata.editor.noMetadata')
})

const statusTarget = `#${TOOLBAR_STATUS_ID}`
const actionsTarget = `#${TOOLBAR_ACTIONS_ID}`

/*
 * v4 的 base_caption 与顶层 prompt 原本就分叉时,导出不会动 base_caption
 * (见 png-writer.ts 的同步规则)。把这件事摆出来,而不是静默。
 */
const showBaseCaptionNotice = computed(() => {
  const current = session.value
  const v4 = current?.metadata.v4Data
  if (!current || !v4) return false
  return Boolean(v4.basePrompt) && v4.basePrompt !== current.originalMetadata.prompt
})

const notices = computed(() => {
  const out: Array<{ tone: keyof typeof NOTICE_TONE_CLASS; text: string }> = []
  if (isUnsupported.value) out.push({ tone: 'bad', text: t('metadata.editor.unsupportedHint') })
  if (isBare.value) out.push({ tone: 'info', text: t('metadata.editor.bareHint') })
  if (session.value?.stealth) out.push({ tone: 'warn', text: t('metadata.editor.stealthHint') })
  if (showBaseCaptionNotice.value) out.push({ tone: 'warn', text: t('metadata.editor.baseCaptionHint') })
  return out
})

/*
 * NAI 把模型标识放在 Source chunk / Comment.source 里,Comment 通常没有 model 键。
 * 写侧不凭空造键,所以这种图上改 MODEL 不会落进文件 —— 与其留一个改了不生效的
 * 输入框,不如锁上并说明:真正的模型名就在下面那条只读的 SOURCE 里。
 */
const naiModelLocked = computed(() => {
  if (session.value?.source !== 'nai') return false
  const raw = session.value.originalMetadata.rawText
  if (!raw) return true
  try {
    return !('model' in (JSON.parse(raw) as Record<string, unknown>))
  } catch {
    return true
  }
})

const paramRows = computed<ParamRow[]>(() => {
  const params = session.value?.metadata.parameters ?? {}
  const rows: ParamRow[] = []
  const seen = new Set<string>()

  for (const field of COMMON_PARAMETER_KEYS) {
    seen.add(field)
    const modelLocked = field === 'model' && naiModelLocked.value
    rows.push({
      key: field,
      label: paramLabel(field),
      value: formatMetadataValue(params[field]),
      kind: 'known',
      locked: modelLocked,
      ...(modelLocked ? { lockReason: 'metadata.editor.lockedModelNai' } : {}),
    })
  }

  for (const [field, value] of Object.entries(params)) {
    if (seen.has(field) || DERIVED_FIELDS.has(field)) continue
    if (value === undefined || value === null || value === '') continue
    const known = PARAMETER_LABEL_KEYS[field]
    /*
     * 数组 / 对象型字段(NAI 的 reference_strength_multiple: [0.6] 之类)显示成 JSON,
     * 也只接受 JSON —— 写侧按原值的类型透传,填成裸串会把数组变成字符串。
     */
    const isJson = typeof value === 'object' && value !== null
    rows.push({
      key: field,
      label: paramLabel(field),
      value: formatMetadataValue(value),
      kind: known ? 'known' : 'extra',
      locked: LOCKED_PARAM_FIELDS.has(field),
      ...(isJson ? { hint: 'metadata.editor.jsonFieldHint' } : {}),
    })
  }

  return rows
})

const changedParamKeys = computed(() => {
  const keys = new Set<string>()
  for (const field of changedFields.value) {
    if (field.kind === 'param') keys.add(field.key)
  }
  return keys
})

function diffLabel(field: ChangedField): string {
  if (field.kind === 'prompt') return t('metadata.prompt')
  if (field.kind === 'negativePrompt') return t('metadata.negativePrompt')
  if (field.kind === 'param') return paramLabel(field.key)
  const name = t('metadata.character', { idx: String(field.idx) })
  return `${name} · ${t(field.sub === 'prompt' ? 'metadata.prompt' : 'metadata.negativePrompt')}`
}

const diffRows = computed(() => changedFields.value.map(field => ({
  field,
  label: diffLabel(field),
  delta: field.delta === 0
    ? t('metadata.editor.diffChanged')
    : t('metadata.editor.diffDelta', { n: `${field.delta > 0 ? '+' : ''}${field.delta}` }),
})))

const isWebp = computed(() => session.value?.container === 'webp')

const exportTargets = computed<Array<{ target: ImageSource; label: string }>>(() => {
  if (isWebp.value) return [{ target: 'nai', label: t('metadata.editor.exportWebp') }]
  return isBare.value
    ? [
        { target: 'sd', label: t('metadata.editor.exportAsSd') },
        { target: 'nai', label: t('metadata.editor.exportAsNai') },
      ]
    : [{ target: source.value, label: t('metadata.editor.exportPng') }]
})

/**
 * 用原始值当类型参照:清空再重填时类型不会来回跳。
 *
 * 只在**提交**(change / blur)时调用。编辑途中直接存原始字符串 —— 见 setParam。
 */
function coerceParam(raw: string, reference: unknown): unknown {
  if (raw === '') return ''
  if (typeof reference === 'number') {
    const num = Number(raw)
    return Number.isFinite(num) ? num : raw
  }
  if (typeof reference === 'boolean') {
    if (raw === 'true') return true
    if (raw === 'false') return false
  }
  /*
   * 数组 / 对象型字段必须解析回容器。原样存字符串的话,写侧 `kindOf` 看原 Comment 值
   * 是 raw 就把它照抄进 JSON —— `[0.6]` 会变成字符串 `"[0.7]"`,类型当场退化。
   * 解析不了就保留原值:半截 JSON 是正常的中途状态,不该覆盖掉一个好值。
   */
  if (typeof reference === 'object' && reference !== null) {
    try {
      return JSON.parse(raw) as unknown
    } catch {
      return reference
    }
  }
  return raw
}

/*
 * `commit` 为假(编辑途中)时**原样存字符串**,不做规范化。
 *
 * 立刻数值化会让 `7.5` 退一格变成 `7`,回流把输入框改写成 `7`、光标弹到末尾,
 * 再敲一个字符就得到 `78` 并写进文件。规范化推迟到 change / blur(见 MetadataParamsRail)。
 */
function setParam(key: string, raw: string, commit: boolean) {
  const current = session.value
  if (!current) return
  current.metadata.parameters[key] = commit
    ? coerceParam(raw, current.originalMetadata.parameters[key])
    : raw
}

function setCharacter(idx: number, field: 'prompt' | 'negative', value: string) {
  const target = session.value?.metadata.v4Data?.characters.find(item => item.idx === idx)
  if (target) target[field] = value
}

async function loadFile(file: File) {
  let parseUrl = ''
  try {
    parseUrl = URL.createObjectURL(file)
    const parsed = await parseImageMetadata(file, parseUrl)

    /*
     * 容器判定用魔数,不看 `file.type` —— 拖拽源常常不带 MIME,`file.type !== 'image/png'`
     * 会把一张真 PNG 原地挡掉(点击选择却能进,同一个文件两种结果)。
     * sniffContainer 已经在 parseImageMetadata 内部跑过,这里只读它的结论。
     */
    if (!editableContainer(parsed)) {
      error(t('metadata.editor.unsupportedContainer'))
      return
    }

    setEditingImage({
      filename: file.name,
      blob: file,
      source: parsed.source,
      metadata: parsed,
      originalMetadata: parsed,
    })
    if (parsed.source === 'comfyui') error(t('metadata.editor.unsupported'))
  } catch (err) {
    console.error('Failed to parse image metadata:', err)
    error(t('metadata.editor.parseFailed'))
  } finally {
    if (parseUrl) URL.revokeObjectURL(parseUrl)
  }
}

function requestReset() {
  if (!isDirty.value) return
  confirmMode.value = 'reset'
}

function requestReplace(file: File) {
  if (isDirty.value) {
    pendingFile.value = file
    confirmMode.value = 'replace'
    return
  }
  void loadFile(file)
}

/*
 * 整块工作台都接拖入换图,走和「换图」按钮同一条路(脏时弹替换确认)。
 * 导出 / 回写进行中不接:写回流程在 await 前捕获了会话。
 */
const { isDragOver, dropHandlers } = useFileDrop(
  files => requestReplace(files[0]),
  { disabled: () => busy.value },
)

/** 清空回空态。干净时直接走,不为一次无损操作弹窗 */
function requestClose() {
  if (isDirty.value) {
    confirmMode.value = 'close'
    return
  }
  clearSession()
}

function cancelConfirm() {
  confirmMode.value = null
  pendingFile.value = null
}

function acceptConfirm() {
  const mode = confirmMode.value
  confirmMode.value = null

  if (mode === 'reset') {
    resetAll()
    info(t('metadata.editor.resetDone'))
    return
  }

  if (mode === 'close') {
    pendingFile.value = null
    clearSession()
    return
  }

  const file = pendingFile.value
  pendingFile.value = null
  if (file) void loadFile(file)
}

const confirmCopy = computed(() => {
  const count = String(changedFields.value.length)
  if (confirmMode.value === 'replace') {
    return {
      title: t('metadata.editor.confirmReplaceTitle', { count }),
      body: t('metadata.editor.confirmReplaceBody'),
    }
  }
  if (confirmMode.value === 'close') {
    return {
      title: t('metadata.editor.confirmCloseTitle', { count }),
      body: t('metadata.editor.confirmCloseBody'),
    }
  }
  return {
    title: t('metadata.editor.confirmResetTitle', { count }),
    body: t('metadata.editor.confirmResetBody'),
  }
})

const CONTAINER_MIME = { png: 'image/png', webp: 'image/webp' } as const

function exportFilename(current: EditorSession): string {
  const base = current.filename.replace(/\.(png|webp)$/i, '') || 'image'
  return `${base}_edited.${current.container}`
}

/** 按容器分派。webp 没有隐写副本可同步,结局恒为 none */
async function writeSession(
  current: EditorSession,
  target: ImageSource
): Promise<{ blob: Blob; stealth: StealthWriteOutcome }> {
  if (current.container === 'webp') {
    return { blob: await writeNAIWebPMetadata(current.blob, current.metadata), stealth: 'none' }
  }
  return writePNGMetadataWithReport(current.blob, current.metadata, target)
}

const WRITE_ERROR_KEYS = {
  'nothing-to-write': 'metadata.editor.nothingToWrite',
  'unsupported-layout': 'metadata.editor.unsupportedLayout',
  'unsupported-source': 'metadata.editor.unsupported',
} as const

function reportWriteError(err: unknown, fallbackKey: string) {
  if (err instanceof MetadataWriteError) {
    error(t(WRITE_ERROR_KEYS[err.code]))
    return
  }
  console.error('Metadata write failed:', err)
  error(t(fallbackKey))
}

/*
 * 写侧会按原形态重写 alpha 里的隐写副本。重写不成(载荷解不开)只能抹掉;像素布局读不了时
 * 状态未知 —— 这两种情况要让用户知道,别让「导出成功」盖过去。
 */
function reportStealthOutcome(outcome: StealthWriteOutcome) {
  if (outcome === 'wiped') warning(t('metadata.editor.stealthWiped'))
  else if (outcome === 'unchecked' && session.value?.stealth) warning(t('metadata.editor.stealthUnchecked'))
}

async function handleExport(target: ImageSource) {
  const current = session.value
  if (!current || isUnsupported.value || busy.value) return

  busy.value = true
  try {
    const { blob, stealth } = await writeSession(current, target)
    downloadBlob(blob, exportFilename(current))
    success(t('metadata.editor.exportDone'))
    reportStealthOutcome(stealth)
  } catch (err) {
    reportWriteError(err, 'metadata.editor.exportFailed')
  } finally {
    busy.value = false
  }
}

async function handleWriteBack() {
  const current = session.value
  if (!current?.id || !canWriteBack.value || busy.value) return

  busy.value = true
  try {
    const { blob, stealth } = await writeSession(current, current.source)
    /*
     * 重新解析刚写出来的文件,拿它的读数入库 —— 库里存的和文件里躺的必须是同一份。
     * 顺带是一次自检:往返真丢了东西,这里立刻看得见。像素没变,缩略图不用重生成。
     */
    const reparsed = await parseImageMetadata(
      new File([blob], current.filename, { type: CONTAINER_MIME[current.container] })
    )
    await aigcStore.updateImage(Number(current.id), {
      prompt: reparsed.prompt,
      negativePrompt: reparsed.negativePrompt,
      parameters: reparsed.parameters,
      rawMetadata: reparsed.rawText,
      v4Data: reparsed.v4Data,
      imageData: blob,
    })
    current.blob = blob
    /*
     * clone 一份而不是直接挂 `reparsed`:它的 parameters / v4Data 刚交给了 store,
     * 直接共用会让编辑器里改一个参数就顺手改了库里那一行的内存态。
     */
    current.metadata = cloneParsedMetadata(reparsed)
    commitAsOriginal()
    success(t('metadata.editor.writeBackDone'))
    reportStealthOutcome(stealth)
  } catch (err) {
    reportWriteError(err, 'metadata.editor.writeBackFailed')
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div v-if="session" class="relative flex h-full min-w-0 flex-col" v-on="dropHandlers">
    <!--
      三栏工作台:自己吃满高度、三栏各自滚动(Toolbox 对它关掉了 AppShell 的内边距)。
      注释放在根元素里面 —— 顶层注释会让组件编译成 fragment 根。
      状态与操作不再自己叠一条栏,送进 AppShell 标题栏的两个出口(见 toolbar-targets.ts)。
    -->
    <Teleport defer :to="statusTarget">
      <span class="text-xs whitespace-nowrap text-muted-foreground">{{ sourceText }}</span>
      <span v-if="isDirty" class="flex items-center gap-1.5 text-primary">
        <span class="pulse-amber h-1.5 w-1.5 rounded-full bg-primary" />
        <span class="readout text-xs whitespace-nowrap">
          {{ t('metadata.editor.dirtyCount', { count: String(changedFields.length) }) }}
        </span>
      </span>
      <span v-else class="text-xs whitespace-nowrap text-dim">{{ t('metadata.editor.clean') }}</span>
    </Teleport>

    <!-- 标题栏里一律 h-8:size="sm" 是 h-9,在 48px 栏里就顶着上下两道线 -->
    <Teleport defer :to="actionsTarget">
      <Button
        variant="outline"
        size="sm"
        class="h-8 shrink-0 text-xs"
        :disabled="!isDirty || isUnsupported"
        @click="requestReset"
      >
        <RotateCcw class="h-3.5 w-3.5" />
        {{ t('metadata.editor.reset') }}
      </Button>

      <Button
        v-if="session.id"
        variant="outline"
        size="sm"
        class="h-8 shrink-0 text-xs"
        :disabled="!isDirty || !canWriteBack || busy"
        @click="handleWriteBack"
      >
        <Database class="h-3.5 w-3.5" />
        {{ t('metadata.editor.writeBack') }}
      </Button>

      <DropdownMenu>
        <DropdownMenuTrigger as-child>
          <Button size="sm" class="h-8 shrink-0 text-xs" :disabled="isUnsupported || busy">
            <Download class="h-3.5 w-3.5" />
            {{ t('metadata.editor.exportAction') }}
            <ChevronDown class="h-3 w-3" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" class="w-60">
          <DropdownMenuItem
            v-for="item in exportTargets"
            :key="item.target"
            class="text-xs"
            @select="handleExport(item.target)"
          >
            <Download class="h-3.5 w-3.5" />
            {{ item.label }}
          </DropdownMenuItem>
          <p class="border-t px-2 pt-2 pb-1 text-2xs leading-relaxed text-dim">
            {{ t(isWebp ? 'metadata.editor.exportNoteWebp' : 'metadata.editor.exportNote') }}
          </p>
        </DropdownMenuContent>
      </DropdownMenu>

      <!-- 清空回空态。放在最右、ghost —— 它是退出而不是一个操作档位 -->
      <Button
        variant="ghost"
        size="icon"
        class="h-8 w-8 shrink-0"
        :disabled="busy"
        :title="t('metadata.editor.clear')"
        :aria-label="t('metadata.editor.clear')"
        @click="requestClose"
      >
        <X class="h-3.5 w-3.5" />
      </Button>
    </Teleport>

    <!-- 拖入换图的提示层。pointer-events-none:不能挡住底下工作台收 dragleave / drop -->
    <div
      v-if="isDragOver"
      class="pointer-events-none absolute inset-2 z-20 flex items-center justify-center rounded-lg border-2 border-dashed border-primary bg-primary/10"
    >
      <span class="panel rounded-md px-3 py-1.5 text-xs text-primary">{{ t('dropzone.dropToReplace') }}</span>
    </div>

    <!-- 三栏。lg 以下塌成单栏,整片一起滚 -->
    <div
      class="flex-1 overflow-y-auto lg:grid lg:min-h-0 lg:grid-cols-[12rem_minmax(0,1fr)_16rem] lg:overflow-visible xl:grid-cols-[14rem_minmax(0,1fr)_18.5rem]"
    >
      <ToolImageRail
        :image-url="imageUrl"
        :filename="session.filename"
        :file-size="session.blob.size"
        :source="session.source"
        :busy="busy"
        :masked="previewMasked"
        :accept="EDITOR_ACCEPT"
        @expand="lightboxOpen = true"
        @reveal="privacy.reveal(previewRevealKey)"
        @pick-file="requestReplace"
      >
        <template #notices>
          <div
            v-for="(notice, index) in notices"
            :key="index"
            class="flex min-w-0 gap-2 rounded-md p-2.5 text-xs leading-relaxed [overflow-wrap:anywhere]"
            :class="NOTICE_TONE_CLASS[notice.tone]"
          >
            <TriangleAlert class="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>{{ notice.text }}</span>
          </div>
        </template>
      </ToolImageRail>

      <!-- 中栏:提示词 -->
      <div class="flex min-w-0 flex-col gap-4 p-4 lg:min-h-0 lg:overflow-y-auto">
        <MetadataPromptGroove
          :label="t('metadata.prompt')"
          :aria-label="t('metadata.prompt')"
          :model-value="session.metadata.prompt"
          :disabled="isUnsupported"
          :min-rows="4"
          :placeholder="isUnsupported ? '' : t('metadata.editor.promptPlaceholder')"
          @update:model-value="session.metadata.prompt = $event"
        />

        <MetadataPromptGroove
          negative
          :label="t('metadata.negativePrompt')"
          :aria-label="t('metadata.negativePrompt')"
          :model-value="session.metadata.negativePrompt"
          :disabled="isUnsupported"
          :min-rows="3"
          :placeholder="isUnsupported ? '' : t('metadata.editor.promptPlaceholder')"
          @update:model-value="session.metadata.negativePrompt = $event"
        />

        <div v-if="characters.length" class="flex flex-col gap-2.5">
          <div class="flex flex-wrap items-center gap-2">
            <Users class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <SectionLabel>{{ t('metadata.characterPrompts') }}</SectionLabel>
            <span class="hair micro ml-auto rounded-sm px-1.5 py-0.5 text-muted-foreground">
              {{ t('metadata.characterCount', { count: String(characters.length) }) }}
            </span>
          </div>
          <MetadataCharacterCard
            v-for="character in characters"
            :key="character.idx"
            :character="character"
            :disabled="isUnsupported"
            @update="setCharacter"
          />
        </div>
      </div>

      <MetadataParamsRail
        :session-key="session"
        :rows="paramRows"
        :changed-keys="changedParamKeys"
        :disabled="isUnsupported"
        :raw-text="session.metadata.rawText"
        :diff-rows="diffRows"
        @update:param="setParam"
        @revert="revertField"
      />
    </div>
  </div>

  <!--
    空态。与查看器同形(外层 p-4 md:p-6,内层 mx-auto max-w-5xl,顶部对齐)—— 之前这里是
    h-full 垂直居中,在工具箱里来回切两个工具时上传框会上下跳。内边距由工具自管:Toolbox 页
    固定 padded=false,因为载入图之后的三栏工作台要吃满高度;内边距放在 max-w-5xl 外面那层,
    直接加在盒子上会因 border-box 让内容列在宽屏窄一截。
  -->
  <div v-else class="p-4 md:p-6">
    <div class="mx-auto flex max-w-5xl flex-col gap-4">
      <DropZone
        :accept="EDITOR_ACCEPT"
        :multiple="false"
        :label="t('metadata.editor.uploadHint')"
        :sublabel="t('metadata.editor.uploadSublabel')"
        @files="files => loadFile(files[0])"
      />
      <p class="text-xs leading-relaxed text-muted-foreground">{{ t('metadata.editor.intro') }}</p>
    </div>
  </div>

  <Dialog :open="confirmMode !== null" @update:open="value => !value && cancelConfirm()">
    <DialogContent class="w-[calc(100vw-2rem)] max-w-sm">
      <DialogHeader>
        <DialogTitle>{{ confirmCopy.title }}</DialogTitle>
        <DialogDescription>{{ confirmCopy.body }}</DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <Button variant="outline" @click="cancelConfirm">{{ t('common.cancel') }}</Button>
        <Button @click="acceptConfirm">{{ t('common.confirm') }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>

  <ImageLightbox
    v-if="session"
    :open="lightboxOpen"
    :src="imageUrl"
    :filename="session.filename"
    :masked="previewMasked"
    @update:open="lightboxOpen = $event"
  />
</template>
