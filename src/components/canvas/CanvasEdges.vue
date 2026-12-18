<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue'
import { X } from 'lucide-vue-next'
import { useI18n } from '@/composables/useI18n'
import type { CanvasEdge } from './context'

/*
 * 连线层:一张 SVG 放在世界坐标里,跟节点一起平移缩放。线由配方推导;每条线叠一条 12px 宽的透明命中线,
 * 悬停时变粗并在中点出现 ×,点 × 断开;点线本身选中它,再按 Delete 也能断开(板上处理)。
 * non-scaling-stroke:缩到 20% 线也还是 1.5px,不会细到看不见。× 按缩放反向缩放,屏幕上始终一样大。
 */
const props = defineProps<{
  edges: CanvasEdge[]
  /** 正在拖的那根线(虚线) */
  draft: string | null
  zoom: number
  selected: string | null
  /** 正在拖节点或连线:不响应悬停,免得 × 在手势中闪 */
  busy: boolean
}>()
const emit = defineEmits<{ select: [key: string]; remove: [key: string] }>()
const { t } = useI18n()

const hover = ref<string | null>(null)
// 从线移到 × 上时,线先收到 leave;稍等一下再清,× 才来得及接住悬停
let leaveTimer: ReturnType<typeof setTimeout> | undefined
function enter(key: string) {
  if (props.busy) return
  clearTimeout(leaveTimer)
  hover.value = key
}
function leave(key: string) {
  clearTimeout(leaveTimer)
  leaveTimer = setTimeout(() => { if (hover.value === key) hover.value = null }, 120)
}
onBeforeUnmount(() => clearTimeout(leaveTimer))

const lit = (key: string) => !props.busy && (hover.value === key || props.selected === key)
</script>

<template>
  <svg class="pointer-events-none absolute top-0 left-0 z-[3] overflow-visible" width="1" height="1" aria-hidden="true">
    <g v-for="edge in edges" :key="edge.key">
      <path
        :d="edge.d"
        fill="none"
        :stroke="lit(edge.key) ? 'hsl(var(--foreground))' : 'hsl(var(--muted-foreground))'"
        :stroke-width="lit(edge.key) ? 2.5 : 1.5"
        vector-effect="non-scaling-stroke"
      />
      <path
        :d="edge.d"
        fill="none"
        stroke="transparent"
        stroke-width="12"
        vector-effect="non-scaling-stroke"
        class="cursor-pointer [pointer-events:stroke]"
        data-edge
        @pointerenter="enter(edge.key)"
        @pointerleave="leave(edge.key)"
        @pointerdown.stop.prevent="$event.button === 0 && emit('select', edge.key)"
      />
    </g>
    <path
      v-if="draft"
      :d="draft"
      fill="none"
      stroke="hsl(var(--foreground))"
      stroke-width="1.5"
      stroke-dasharray="4 3"
      vector-effect="non-scaling-stroke"
    />
  </svg>
  <template v-for="edge in edges" :key="`x-${edge.key}`">
    <button
      v-if="lit(edge.key)"
      type="button"
      class="absolute top-0 left-0 z-[3] flex h-5 w-5 items-center justify-center rounded-full bg-foreground text-background shadow-[0_0_0_2px_hsl(var(--background))] transition-opacity hover:opacity-80"
      :style="{ transform: `translate(${edge.mid.x}px, ${edge.mid.y}px) translate(-50%, -50%) scale(${1 / zoom})` }"
      :title="t('canvas.removeEdge')"
      :aria-label="t('canvas.removeEdge')"
      data-no-drag
      @pointerenter="enter(edge.key)"
      @pointerleave="leave(edge.key)"
      @pointerdown.stop
      @click.stop="emit('remove', edge.key)"
    >
      <X class="h-3 w-3" :stroke-width="2.5" />
    </button>
  </template>
</template>
