<script setup lang="ts">
import { computed, inject, nextTick, onMounted, ref } from 'vue'
import { useResizeObserver } from '@vueuse/core'
import { StickyNote } from 'lucide-vue-next'
import { useI18n } from '@/composables/useI18n'
import type { CanvasNodeOf } from '@/types'
import { CANVAS_BOARD } from './context'
import { useDraftText } from './useDraftText'

// 编辑态的焦点环由全局 :focus-visible 规则画在 textarea 上,外框不再另画一圈
const props = defineProps<{ node: CanvasNodeOf<'note'> }>()
const board = inject(CANVAS_BOARD)!
const { t } = useI18n()
const root = ref<HTMLElement | null>(null)
const field = ref<HTMLTextAreaElement | null>(null)

const text = useDraftText(() => props.node.text, value => board.commitNodes(nodes =>
  nodes.map(node => node.id === props.node.id && node.kind === 'note' ? { ...node, text: value } : node)))

/* 高度跟着内容走:先归零再取 scrollHeight */
function autosize() {
  const el = field.value
  if (!el) return
  el.style.height = '0px'
  el.style.height = `${el.scrollHeight}px`
}

async function edit() {
  text.begin()
  await nextTick()
  autosize()
  field.value?.focus()
  field.value?.setSelectionRange(text.draft.value.length, text.draft.value.length)
}

// 刚从工具条加上的便签直接进入编辑(仍在点击后的短暂用户激活窗口内,文件夹授权弹得出来)
onMounted(() => {
  if (board.editRequest.value !== props.node.id) return
  board.editRequest.value = null
  void edit()
})

/*
 * 低缩放时正文放大成 25px,外框不变,放得下几行就显示几行,末尾省略号。
 * 行数得按便签自己的高度算:只靠 overflow 裁,最后一行会被拦腰切断。
 */
const COMPACT_LINE = 25 * 1.3
const compact = computed(() => board.compact.value && !text.editing.value)
const compactLines = ref(1)
useResizeObserver(root, () => {
  if (root.value) compactLines.value = Math.max(1, Math.floor((root.value.offsetHeight - 20) / COMPACT_LINE))
})

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') { event.stopPropagation(); text.cancel() }
  else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); void text.finish() }
}
</script>

<template>
  <div
    ref="root"
    class="relative rounded-lg"
    :style="{ width: `${node.w}px` }"
    :title="text.editing.value ? undefined : t('canvas.dblclickToEdit')"
    @dblclick.stop="edit"
  >
    <div class="flex flex-col gap-1.5 p-3 transition-opacity duration-150" :class="compact && 'opacity-0'">
      <div class="micro flex items-center gap-1.5">
        <StickyNote class="h-3 w-3" />
        {{ t('canvas.note') }}
        <span v-if="text.unsaved.value" class="ml-auto flex items-center gap-1 text-warning">
          <span class="h-1.5 w-1.5 rounded-full bg-warning" />
          {{ t('canvas.unsaved') }}
        </span>
      </div>
      <textarea
        v-if="text.editing.value"
        ref="field"
        v-model="text.draft.value"
        rows="1"
        data-no-drag
        :aria-label="t('canvas.note')"
        class="block w-full resize-none overflow-hidden border-0 bg-transparent p-0 text-[13px] leading-relaxed text-foreground outline-none"
        :placeholder="t('canvas.notePlaceholder')"
        @input="autosize"
        @blur="text.finish()"
        @keydown="onKeydown"
      />
      <p
        v-else
        class="m-0 min-h-[1.6em] text-[13px] leading-relaxed whitespace-pre-wrap break-words"
        :class="text.shown.value ? 'text-foreground/80' : 'text-dim'"
      >
        {{ text.shown.value || t('canvas.notePlaceholder') }}
      </p>
    </div>
    <Transition name="canvas-compact">
      <div v-if="compact" class="pointer-events-none absolute inset-0 overflow-hidden px-3 py-2.5">
        <span v-if="text.unsaved.value" class="absolute top-2 right-2 h-4 w-4 rounded-full bg-warning" />
        <p
          class="m-0 line-clamp-[var(--lines)] text-[25px] leading-[1.3] font-medium tracking-[-0.015em] break-words"
          :class="!text.shown.value && 'text-dim'"
          :style="{ '--lines': compactLines }"
        >
          {{ text.shown.value || t('canvas.notePlaceholder') }}
        </p>
      </div>
    </Transition>
  </div>
</template>
