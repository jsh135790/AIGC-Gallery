<script setup lang="ts">
import { computed, inject, nextTick, ref } from 'vue'
import { FlaskConical, GripVertical, Minus, Plus, X, Copy, Check, Upload, TriangleAlert, Link2 } from 'lucide-vue-next'
import SegmentedControl from '@/components/common/SegmentedControl.vue'
import { useI18n } from '@/composables/useI18n'
import { usePrivacyMode } from '@/composables/usePrivacyMode'
import { useCopyFeedback } from '@/composables/useCopyFeedback'
import { clampWeight, composeRecipe, formatWeight, WEIGHT_STEP } from '@/lib/canvas/recipe'
import { RECIPE_HEADER_H, RECIPE_OUTPUT_BOTTOM, recipeInputTop } from '@/lib/canvas/layout'
import type { CanvasNode, CanvasNodeOf, RecipeSyntax } from '@/types'
import { CANVAS_BOARD } from './context'
import { useDraftText } from './useDraftText'
import CanvasPort from './CanvasPort.vue'

const props = defineProps<{ node: CanvasNodeOf<'recipe'>; nodesById: Map<string, CanvasNode> }>()
const board = inject(CANVAS_BOARD)!
const { t } = useI18n()
const privacy = usePrivacyMode()
const { copiedKey, copy } = useCopyFeedback()
const titleField = ref<HTMLInputElement | null>(null)

/** 每条输入解析成显示用的一行:来源是画师、墓碑,或还没载入 */
const rows = computed(() => props.node.inputs.map((input, index) => {
  const source = props.nodesById.get(input.nodeId)
  if (source?.kind === 'gone') return { ...input, index, name: source.label, text: null, gone: true, masked: false }
  const artist = source?.kind === 'artist' ? board.artistsById.value.get(source.artistId) : undefined
  return {
    ...input, index,
    name: artist?.name ?? '…',
    text: artist ? artist.prompt : null,
    gone: false,
    masked: artist ? privacy.isMasked(`artist:${artist.id}`, artist.nsfw) : false,
  }
}))

const composed = computed(() => composeRecipe(
  // 还没载入的画师不算缺失,只是暂时拼不进去
  rows.value.filter(row => row.gone || row.text !== null).map(row => ({ nodeId: row.nodeId, text: row.text, weight: row.weight })),
  props.node.syntax,
))
const composedMasked = computed(() => rows.value.some(row => row.masked))

const dropInput = computed(() => board.connectTarget.value === props.node.id && board.connecting.value?.mode === 'input')
const dropFiles = computed(() => board.fileTarget.value === props.node.id)
const connectingOut = computed(() => board.connecting.value?.from === props.node.id)
const hasResults = computed(() => board.connectedPorts.value.has(`${props.node.id}:out`))
/*
 * 每条输入一个实心入口。空闲入口(第 N 条的位置)是空心的:没有输入时一直显示,
 * 有输入时只在拖画师过来、这个配方能接时显示 —— 实心表示已连,否则已有输入的配方没处表示「还能接」。
 */
const ready = computed(() => board.connectable.value.has(props.node.id))
const inputTops = computed(() => props.node.inputs.map((_, index) => recipeInputTop(index)))
const freeTop = computed(() => !props.node.inputs.length || ready.value ? recipeInputTop(props.node.inputs.length) : null)

const syntaxOptions = [
  { value: 'sd' as const, label: 'SD' },
  { value: 'nai' as const, label: 'NAI' },
]

function update(patch: (recipe: CanvasNodeOf<'recipe'>) => CanvasNodeOf<'recipe'>) {
  void board.commitNodes(nodes => nodes.map(node => node.id === props.node.id && node.kind === 'recipe' ? patch(node) : node))
    .catch(() => {})
}

function setSyntax(syntax: RecipeSyntax) {
  if (syntax !== props.node.syntax) update(recipe => ({ ...recipe, syntax }))
}

function nudge(nodeId: string, direction: 1 | -1) {
  update(recipe => ({
    ...recipe,
    inputs: recipe.inputs.map(input => input.nodeId === nodeId ? { ...input, weight: clampWeight(input.weight + direction * WEIGHT_STEP) } : input),
  }))
}

function removeInput(nodeId: string) {
  update(recipe => ({ ...recipe, inputs: recipe.inputs.filter(input => input.nodeId !== nodeId) }))
}

// ===== 排序:拖左侧手柄,放到另一行上 =====
const INPUT_MIME = 'application/x-aigc-recipe-input'
const draggingInput = ref<string | null>(null)
const overInput = ref<string | null>(null)

function onGripStart(event: DragEvent, nodeId: string) {
  draggingInput.value = nodeId
  event.dataTransfer?.setData(INPUT_MIME, nodeId)
  if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move'
}
function onRowOver(event: DragEvent, nodeId: string) {
  if (!draggingInput.value || !event.dataTransfer?.types.includes(INPUT_MIME)) return
  event.preventDefault()
  event.stopPropagation()
  event.dataTransfer.dropEffect = 'move'
  overInput.value = nodeId
}
function onRowDrop(event: DragEvent, targetId: string) {
  const moving = draggingInput.value
  if (!moving || !event.dataTransfer?.types.includes(INPUT_MIME)) return
  event.preventDefault()
  event.stopPropagation()
  draggingInput.value = null
  overInput.value = null
  if (moving === targetId) return
  update(recipe => {
    const from = recipe.inputs.findIndex(input => input.nodeId === moving)
    const to = recipe.inputs.findIndex(input => input.nodeId === targetId)
    if (from < 0 || to < 0) return recipe
    const inputs = [...recipe.inputs]
    const [item] = inputs.splice(from, 1)
    inputs.splice(to, 0, item)
    return { ...recipe, inputs }
  })
}
function onGripEnd() {
  draggingInput.value = null
  overInput.value = null
}

// ===== 标题 =====
const title = useDraftText(() => props.node.title, value => board.commitNodes(nodes =>
  nodes.map(node => node.id === props.node.id && node.kind === 'recipe' ? { ...node, title: value } : node)))

async function editTitle() {
  title.begin()
  await nextTick()
  titleField.value?.focus()
  titleField.value?.select()
}
function onTitleKeydown(event: KeyboardEvent) {
  if (event.key === 'Enter') { event.preventDefault(); titleField.value?.blur() }
  else if (event.key === 'Escape') { event.stopPropagation(); title.cancel() }
}

const defaultTitle = computed(() => rows.value.filter(row => !row.gone).map(row => row.name).join(' × ') || t('canvas.recipe'))
</script>

<template>
  <div class="relative w-[290px]">
    <div
      class="flex items-center gap-2 border-b px-3"
      :style="{ height: `${RECIPE_HEADER_H}px` }"
      @dblclick.stop="editTitle"
    >
      <FlaskConical class="h-3.5 w-3.5 shrink-0" />
      <input
        v-if="title.editing.value"
        ref="titleField"
        v-model="title.draft.value"
        data-no-drag
        class="h-7 min-w-0 flex-1 rounded-full border bg-background px-2.5 text-[13px] font-medium outline-none"
        :placeholder="defaultTitle"
        :aria-label="t('canvas.recipeTitle')"
        @blur="title.finish()"
        @keydown="onTitleKeydown"
      />
      <span v-else class="min-w-0 flex-1 truncate text-[13px] font-medium" :title="t('canvas.dblclickToEdit')">{{ title.shown.value || defaultTitle }}</span>
      <span v-if="title.unsaved.value" class="flex shrink-0 items-center gap-1 text-[11px] text-warning">
        <span class="h-1.5 w-1.5 rounded-full bg-warning" />
        {{ t('canvas.unsaved') }}
      </span>
      <span class="shrink-0 text-[11px] text-muted-foreground">{{ t('canvas.recipe') }}</span>
    </div>

    <div class="pt-2.5 pr-3 pb-1 pl-7">
      <div class="micro flex h-6 items-start">{{ t('canvas.recipeInputs', { count: node.inputs.length }) }}</div>
      <div v-if="!rows.length" class="flex h-8 items-center text-[13px] text-dim">{{ t('canvas.recipeNoInputs') }}</div>
      <div
        v-for="row in rows"
        :key="row.nodeId"
        class="flex h-8 items-center gap-2 rounded-md"
        :class="[row.gone && 'text-warning', overInput === row.nodeId && draggingInput !== row.nodeId && 'bg-accent']"
        @dragover="onRowOver($event, row.nodeId)"
        @dragleave="overInput === row.nodeId && (overInput = null)"
        @drop="onRowDrop($event, row.nodeId)"
      >
        <TriangleAlert v-if="row.gone" class="h-3.5 w-3.5 shrink-0" />
        <span
          v-else
          class="flex h-6 w-3.5 shrink-0 cursor-grab items-center justify-center text-dim active:cursor-grabbing"
          draggable="true"
          data-no-drag
          @dragstart.stop="onGripStart($event, row.nodeId)"
          @dragend="onGripEnd"
        >
          <GripVertical class="h-3.5 w-3.5" />
        </span>
        <span class="min-w-0 flex-1 truncate text-[13px]">{{ row.gone ? t('canvas.inputGone', { name: row.name }) : row.name }}</span>
        <div v-if="!row.gone" class="flex h-6 shrink-0 items-center rounded-full bg-muted px-0.5">
          <button
            type="button"
            class="flex h-5 w-5 items-center justify-center rounded-full transition-colors hover:bg-accent"
            :aria-label="t('canvas.weightDown', { name: row.name })"
            @click="nudge(row.nodeId, -1)"
          >
            <Minus class="h-3 w-3" />
          </button>
          <span class="readout w-8 text-center text-xs">{{ formatWeight(row.weight) }}</span>
          <button
            type="button"
            class="flex h-5 w-5 items-center justify-center rounded-full transition-colors hover:bg-accent"
            :aria-label="t('canvas.weightUp', { name: row.name })"
            @click="nudge(row.nodeId, 1)"
          >
            <Plus class="h-3 w-3" />
          </button>
        </div>
        <button
          type="button"
          class="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-dim transition-colors hover:bg-accent hover:text-foreground"
          :aria-label="t('canvas.removeInput', { name: row.name })"
          @click="removeInput(row.nodeId)"
        >
          <X class="h-3 w-3" />
        </button>
      </div>
    </div>

    <div class="flex items-center justify-between py-2 pr-3 pl-7">
      <span class="micro">{{ t('canvas.recipeSyntax') }}</span>
      <SegmentedControl
        :model-value="node.syntax"
        :options="syntaxOptions"
        :aria-label="t('canvas.recipeSyntaxLabel')"
        @update:model-value="setSyntax"
      />
    </div>
    <div
      class="readout mr-3 ml-7 min-h-10 rounded-xl bg-muted px-3 py-2.5 text-xs leading-relaxed break-all select-text"
      :class="[!composed.text && 'text-dim', composedMasked && 'privacy-mask-text']"
      data-no-drag
    >
      {{ composed.text || t('canvas.recipeEmpty') }}
    </div>
    <div class="flex gap-2 py-3 pr-3 pl-7">
      <button
        type="button"
        class="flex h-8 items-center gap-1.5 rounded-full bg-muted px-3.5 text-[13px] font-medium transition-colors hover:bg-accent disabled:pointer-events-none disabled:opacity-45"
        :disabled="!composed.text"
        @click="copy(composed.text, 'composed')"
      >
        <Check v-if="copiedKey === 'composed'" class="h-3.5 w-3.5" />
        <Copy v-else class="h-3.5 w-3.5" />
        {{ copiedKey === 'composed' ? t('common.copied') : t('common.copy') }}
      </button>
      <button
        type="button"
        class="flex h-8 items-center gap-1.5 rounded-full border bg-background px-3.5 text-[13px] font-medium transition-colors hover:bg-accent"
        @click="board.uploadResults(node.id)"
      >
        <Upload class="h-3.5 w-3.5" />
        {{ t('canvas.uploadResults') }}
      </button>
    </div>

    <!-- 连线 / 拖文件悬在配方上时,盖在正文上的落点提示;不改节点高度,连线不跟着跳 -->
    <div v-if="dropInput || dropFiles" class="pointer-events-none absolute inset-x-0 bottom-0 bg-card p-3" :style="{ top: `${RECIPE_HEADER_H}px` }">
      <div class="flex h-full flex-col items-center justify-center gap-1.5 rounded-xl border-[1.5px] border-dashed border-foreground bg-accent">
        <span class="flex items-center gap-2 text-[13px] font-medium">
          <component :is="dropFiles ? Upload : Link2" class="h-4 w-4" />
          {{ dropFiles ? t('canvas.dropToUpload') : t('canvas.dropToConnect') }}
        </span>
        <span v-if="dropFiles" class="text-xs text-muted-foreground">{{ t('canvas.dropToUploadHint') }}</span>
      </div>
    </div>

    <CanvasPort v-for="(top, index) in inputTops" :key="index" side="left" :top="top" connected />
    <CanvasPort v-if="freeTop !== null" side="left" :top="freeTop" :ready="ready" :active="dropInput" />
    <CanvasPort
      side="right"
      :bottom="RECIPE_OUTPUT_BOTTOM"
      draggable
      :connected="hasResults"
      :active="connectingOut"
      :label="t('canvas.resultPortHint')"
      @grab="board.startConnect($event, node, 'result')"
    />
  </div>
</template>
