<script setup lang="ts">
import { computed } from 'vue'
import { PORT_INSET } from '@/lib/canvas/layout'

/*
 * 节点里的连接圆点,画在边框内侧(圆心距外边 PORT_INSET)。已连接实心、未连接空心;
 * 可拖的(输出口)悬停时放大并加环 —— 墨色默认下只换颜色看不出来,尺寸是第二载体。
 * 连线层在节点下面,线进到卡片里的那一截被卡片盖住,只露圆点。不再从圆点画短线接到边框:
 * 缩放取整后常差半个像素对不齐,反而更怪;连没连上靠实心 / 空心就够了。
 * 位置参数都从节点外框(含 1px 边框)算起,这里换算到定位用的内框。
 */
const props = withDefaults(defineProps<{
  side: 'left' | 'right'
  /** 圆心距节点外框顶边 */
  top?: number
  /** 圆心距节点外框底边(高度随内容变的节点用这个) */
  bottom?: number
  /** 可从这里拖出连线 */
  draggable?: boolean
  /** 已经连着线 */
  connected?: boolean
  /** 连线正悬在这里、松手就接上 */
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

defineEmits<{ grab: [event: PointerEvent] }>()

const position = computed(() => {
  const vertical = props.bottom != null ? { bottom: `${props.bottom - 1}px` } : { top: `${(props.top ?? 0) - 1}px` }
  return {
    [props.side]: `${PORT_INSET - 1}px`,
    ...vertical,
    translate: `${props.side === 'left' ? '-50%' : '50%'} ${props.bottom != null ? '50%' : '-50%'}`,
  }
})
</script>

<template>
  <span
    class="group/port absolute z-10 flex h-5 w-5 items-center justify-center"
    :class="draggable ? 'cursor-crosshair' : 'pointer-events-none'"
    :style="position"
    :title="label || undefined"
    :aria-label="label || undefined"
    :aria-hidden="label ? undefined : 'true'"
    data-no-drag
    @pointerdown.stop.prevent="draggable && $emit('grab', $event)"
  >
    <span
      class="block rounded-full transition-[width,height,box-shadow,background-color] duration-150"
      :class="[
        active
          ? 'h-3.5 w-3.5 bg-foreground shadow-[0_0_0_2.5px_hsl(var(--card)),0_0_0_4px_hsl(var(--foreground))]'
          : ready
            ? 'h-3 w-3 bg-card shadow-[inset_0_0_0_2px_hsl(var(--foreground))]'
            : connected
              ? 'h-2.5 w-2.5 bg-foreground'
              : 'h-2.5 w-2.5 bg-card shadow-[inset_0_0_0_1.5px_hsl(var(--foreground))]',
        draggable && !active && 'group-hover/port:h-3.5 group-hover/port:w-3.5 group-hover/port:bg-foreground group-hover/port:shadow-[0_0_0_2.5px_hsl(var(--card)),0_0_0_4px_hsl(var(--foreground))]',
      ]"
    />
  </span>
</template>
