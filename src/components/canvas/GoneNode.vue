<script setup lang="ts">
import { computed, inject } from 'vue'
import { Unlink } from 'lucide-vue-next'
import { useI18n } from '@/composables/useI18n'
import { GONE_PORT_Y } from '@/lib/canvas/layout'
import type { CanvasNodeOf } from '@/types'
import { CANVAS_BOARD } from './context'
import CanvasPort from './CanvasPort.vue'

/* 库里被删的画师或图片。保留位置与连线,让配方的来龙去脉还看得出来;用户自己决定什么时候移除 */
const props = defineProps<{ node: CanvasNodeOf<'gone'> }>()
const board = inject(CANVAS_BOARD)!
const { t } = useI18n()
// 原来是画师:作为输入,端口在右;原来是图片:作为结果,端口在左
const connected = computed(() => board.connectedPorts.value.has(`${props.node.id}:${props.node.was === 'artist' ? 'out' : 'in'}`))
</script>

<template>
  <div class="flex flex-col gap-2.5 rounded-lg bg-muted py-3.5" :class="node.was === 'artist' ? 'w-[200px] pr-7 pl-3' : 'w-[150px] pr-3 pl-7'">
    <div class="flex min-w-0 items-center gap-2 text-muted-foreground">
      <Unlink class="h-3.5 w-3.5 shrink-0" />
      <span class="truncate text-[13px] font-medium" :class="node.was === 'image' && 'readout text-xs'">
        {{ t('canvas.gone', { name: node.label }) }}
      </span>
    </div>
    <button
      type="button"
      class="h-7 self-start rounded-full border bg-background px-3 text-xs font-medium transition-colors hover:bg-accent"
      @click="board.removeNodes([props.node.id])"
    >
      {{ t('canvas.removeFromCanvas') }}
    </button>
    <CanvasPort :side="node.was === 'artist' ? 'right' : 'left'" :top="GONE_PORT_Y" :connected="connected" />
  </div>
</template>
