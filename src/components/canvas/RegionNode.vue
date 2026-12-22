<script setup lang="ts">
import { computed, inject, nextTick, ref } from 'vue'
import { BoxSelect } from 'lucide-vue-next'
import { useI18n } from '@/composables/useI18n'
import type { CanvasNodeOf } from '@/types'
import { CANVAS_BOARD } from './context'
import { useDraftText } from './useDraftText'

/*
 * 区域:一块浅灰底,把一组节点框在一起。内部当画布空白(平移、框选),只有左上角的标题条能拖动区域,
 * 拖动时带走手势开始时中心点在框里的节点(板上算);右下角拖动改大小。区域总画在最底层,不挡节点的点击。
 */
const props = defineProps<{ node: CanvasNodeOf<'region'>; memberCount: number }>()
const board = inject(CANVAS_BOARD)!
const { t } = useI18n()
const field = ref<HTMLInputElement | null>(null)

const selected = computed(() => board.selection.value.has(props.node.id))
const size = computed(() => board.resizing.value?.id === props.node.id ? board.resizing.value : props.node)

const title = useDraftText(() => props.node.title, value => board.commitNodes(nodes =>
  nodes.map(node => node.id === props.node.id && node.kind === 'region' ? { ...node, title: value } : node)))

async function edit() {
  title.begin()
  await nextTick()
  field.value?.focus()
  field.value?.select()
}

/*
 * 低缩放时标题条整个放大,个数不显示。用 transform 从左上角放大,最大宽度按同一倍数收,长标题不会伸出区域。
 * 正在改标题时不放大。
 */
const COMPACT_SCALE = 2.1
const compact = computed(() => board.compact.value && !title.editing.value)
const handleStyle = computed(() => compact.value
  ? { transform: `scale(${COMPACT_SCALE})`, maxWidth: `calc((100% - 12px) / ${COMPACT_SCALE})` }
  : { maxWidth: 'calc(100% - 12px)' })

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Enter') { event.preventDefault(); field.value?.blur() }
  else if (event.key === 'Escape') { event.stopPropagation(); title.cancel() }
}
</script>

<template>
  <div class="relative rounded-xl bg-muted" :style="{ width: `${size.w}px`, height: `${size.h}px` }">
    <div
      class="absolute top-1.5 left-1.5 flex origin-top-left items-center gap-2 rounded-full py-1 pr-3 pl-1.5 transition-[background-color,transform] duration-150"
      :style="handleStyle"
      :class="!title.editing.value && 'cursor-grab hover:bg-accent active:cursor-grabbing'"
      :title="title.editing.value ? undefined : `${t('canvas.regionMove')} · ${t('canvas.dblclickToEdit')}`"
      data-region-handle
      @dblclick.stop="edit"
    >
      <input
        v-if="title.editing.value"
        ref="field"
        v-model="title.draft.value"
        data-no-drag
        class="h-7 min-w-40 rounded-full border bg-background px-3 text-[13px] font-medium outline-none"
        :aria-label="t('canvas.regionTitle')"
        @blur="title.finish()"
        @keydown="onKeydown"
      />
      <template v-else>
        <BoxSelect class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        <span class="truncate text-[13px] font-medium" :class="!title.shown.value && 'text-dim'">{{ title.shown.value || t('canvas.regionTitle') }}</span>
        <span v-if="!compact" class="shrink-0 text-xs text-muted-foreground">{{ t('canvas.nodeCount', { count: memberCount }) }}</span>
        <span v-if="title.unsaved.value" class="flex shrink-0 items-center gap-1 text-xs text-warning">
          <span class="h-1.5 w-1.5 rounded-full bg-warning" />
          {{ compact ? '' : t('canvas.unsaved') }}
        </span>
      </template>
    </div>
    <span
      v-if="selected"
      class="absolute -right-1.5 -bottom-1.5 h-3 w-3 cursor-nwse-resize rounded-[2px] border-[1.5px] border-foreground bg-background"
      data-no-drag
      role="presentation"
      :title="t('canvas.resize')"
      @pointerdown.stop.prevent="board.startResize($event, node)"
    />
  </div>
</template>
