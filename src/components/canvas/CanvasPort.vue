<script setup lang="ts">
import { computed, inject } from 'vue'
import { Plus } from 'lucide-vue-next'
import { CANVAS_BOARD } from './context'

/*
 * 端口:贴在边框内侧的小竖条,连线正好接到它所在的那条边线上。以前是卡片里面 12px 处的圆点,
 * 线被卡片盖住、停在边框,和点之间断开一截;圆点又挨着拖动手柄和文字,读起来像单选框。
 * 竖条的长短是状态的第二载体(墨色默认下只换颜色看不出来):未连接 10、已连接 14、能接 20、松手就接 24。
 * 可拖的出口在悬停或选中卡片时换成圆形的 ＋ 把手,热区 24 × 32,骑在边框上;触屏没有悬停,把手常显。
 * 动画只用 transform / opacity。位置参数从节点外框(含 1px 边框)算起,这里换算到定位用的内框。
 */
const props = withDefaults(defineProps<{
  side: 'left' | 'right'
  /** 中点距节点外框顶边 */
  top?: number
  /** 中点距节点外框底边(高度随内容变的节点用这个) */
  bottom?: number
  /** 可从这里拖出连线 */
  draggable?: boolean
  /** 已经连着线 */
  connected?: boolean
  /** 入口:松手就接上;出口:正从这里拖线 */
  active?: boolean
  /** 正在拖线,这里能接 */
  ready?: boolean
  label?: string
}>(), {
  top: undefined,
  bottom: undefined,
  draggable: false,
  connected: false,
  active: false,
  ready: false,
  label: '',
})

const emit = defineEmits<{ grab: [event: PointerEvent] }>()
const board = inject(CANVAS_BOARD)!

const BAR = 24
const HOT = 32
const place = (height: number) => props.bottom != null
  ? { bottom: `${props.bottom - 1 - height / 2}px` }
  : { top: `${(props.top ?? 0) - 1 - height / 2}px` }

const length = computed(() => props.active && !props.draggable ? 24 : props.ready ? 20 : props.connected ? 14 : 10)
// 低缩放时把手只剩几个像素,点不准,不让拖
const grabbable = computed(() => props.draggable && !board.compact.value)
/** 正从别的节点拖线:指针经过这张卡片时不冒出它自己的 ＋,否则像是要接到那上面去 */
const quiet = computed(() => !!board.connecting.value && !props.active)

function onPointerDown(event: PointerEvent) {
  // 只认主键:中键要留给画布平移
  if (event.button !== 0) return
  event.stopPropagation()
  event.preventDefault()
  emit('grab', event)
}
</script>

<template>
  <span
    class="pointer-events-none absolute z-10 h-6 w-[3px] transition-[transform,opacity,background-color] duration-150"
    :class="[
      side === 'left' ? '-left-px rounded-r-[2px]' : '-right-px rounded-l-[2px]',
      connected || ready || active ? 'bg-foreground' : 'bg-dim',
      grabbable && (active
        ? 'opacity-0'
        : !quiet && 'group-hover/node:opacity-0 group-data-[selected]/node:opacity-0 [@media(hover:none)]:opacity-0'),
    ]"
    :style="{ ...place(BAR), transform: `scaleY(${length / BAR})` }"
    aria-hidden="true"
  />
  <span
    v-if="grabbable"
    class="absolute z-10 flex h-8 w-6 cursor-crosshair items-center justify-center"
    :class="side === 'left' ? '-left-[13px]' : '-right-[13px]'"
    :style="place(HOT)"
    :title="label || undefined"
    :aria-label="label || undefined"
    data-no-drag
    @pointerdown="onPointerDown"
  >
    <span
      class="flex h-[18px] w-[18px] items-center justify-center rounded-full bg-foreground text-background transition-[scale,opacity] duration-150"
      :class="active
        ? 'scale-100 opacity-100'
        : ['scale-40 opacity-0', !quiet && 'group-hover/node:scale-100 group-hover/node:opacity-100 group-data-[selected]/node:scale-100 group-data-[selected]/node:opacity-100 [@media(hover:none)]:scale-100 [@media(hover:none)]:opacity-100']"
    >
      <Plus class="h-3 w-3" :stroke-width="2.5" />
    </span>
  </span>
</template>
