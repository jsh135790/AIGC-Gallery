<script setup lang="ts">
import { computed, inject, onBeforeUnmount, ref } from 'vue'
import { X } from 'lucide-vue-next'
import { useI18n } from '@/composables/useI18n'
import { lineage } from '@/lib/canvas/graph'
import { CANVAS_BOARD, type CanvasEdge } from './context'

/*
 * 连线层:一张 SVG 放在世界坐标里,跟节点一起平移缩放。线由配方推导;每条线叠一条 12px 宽的透明命中线,
 * 悬停时变粗并在中点出现 ×,点 × 断开;点线本身选中它,再按 Delete 也能断开(板上处理)。
 * non-scaling-stroke:缩到 20% 线也还是 1.5px,不会细到看不见。× 按缩放反向缩放,屏幕上始终一样大。
 *
 * 悬停或选中节点时,跟它有关的线加粗、其余变淡(graph.ts 的 lineage);悬停优先于选中。
 * 悬停的节点直接从板的上下文里读,不经过 props:免得鼠标每扫过一张卡片整块板都重渲染。
 * 正在拖的那根线单独一张 SVG,压在所有卡片上面(z-6):放在下面的话拖到一半就被卡片盖住,看不见落到哪。
 */
const props = defineProps<{
  edges: CanvasEdge[]
  /** 正在拖的那根线;snapped = 已经吸到能接的目标上,画成实线 */
  draft: { d: string; snapped: boolean } | null
  zoom: number
  selected: string | null
  /** 刚连上的线,淡入 */
  entering: Set<string>
  /** 正在拖节点或连线:不响应悬停,免得 × 在手势中闪 */
  busy: boolean
}>()
const emit = defineEmits<{ select: [key: string]; remove: [key: string] }>()
const { t } = useI18n()
const board = inject(CANVAS_BOARD)!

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

const picked = (key: string) => !props.busy && (hover.value === key || props.selected === key)
const pickedEdges = computed(() => props.edges.filter(edge => picked(edge.key)))

/** 要突出的线。拖线期间关掉:那时要看的是能接到哪,不是已有的关系 */
const related = computed(() => {
  if (board.connecting.value) return new Set<string>()
  const hovered = board.hoverNode.value
  const fromHover = hovered ? lineage(props.edges, [hovered]) : null
  return fromHover?.size ? fromHover : lineage(props.edges, board.selection.value)
})
const strong = (key: string) => picked(key) || related.value.has(key)
</script>

<template>
  <svg class="pointer-events-none absolute top-0 left-0 z-[3] overflow-visible" width="1" height="1" aria-hidden="true">
    <g v-for="edge in edges" :key="edge.key" :class="entering.has(edge.key) && 'canvas-edge-in'">
      <path
        :d="edge.d"
        fill="none"
        class="transition-[stroke,stroke-width,opacity] duration-150"
        :stroke="strong(edge.key) ? 'hsl(var(--foreground))' : 'hsl(var(--muted-foreground))'"
        :stroke-width="strong(edge.key) ? 2.5 : 1.5"
        :opacity="related.size && !strong(edge.key) ? 0.3 : 1"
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
  </svg>
  <TransitionGroup name="canvas-cut" :duration="120">
    <button
      v-for="edge in pickedEdges"
      :key="edge.key"
      type="button"
      class="absolute top-0 left-0 z-[3] h-5 w-5 rounded-full"
      :style="{ transform: `translate(${edge.mid.x}px, ${edge.mid.y}px) translate(-50%, -50%) scale(${1 / zoom})` }"
      :title="t('canvas.removeEdge')"
      :aria-label="t('canvas.removeEdge')"
      data-no-drag
      @pointerenter="enter(edge.key)"
      @pointerleave="leave(edge.key)"
      @pointerdown.stop
      @click.stop="emit('remove', edge.key)"
    >
      <span class="flex h-5 w-5 items-center justify-center rounded-full bg-foreground text-background shadow-[0_0_0_2px_hsl(var(--background))] hover:opacity-80">
        <X class="h-3 w-3" :stroke-width="2.5" />
      </span>
    </button>
  </TransitionGroup>
  <svg v-if="draft" class="pointer-events-none absolute top-0 left-0 z-[6] overflow-visible" width="1" height="1" aria-hidden="true">
    <path
      :d="draft.d"
      fill="none"
      stroke="hsl(var(--foreground))"
      :stroke-width="draft.snapped ? 2.5 : 1.5"
      :stroke-dasharray="draft.snapped ? undefined : '4 3'"
      vector-effect="non-scaling-stroke"
    />
  </svg>
</template>
