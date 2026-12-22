<script setup lang="ts">
import { computed, inject } from 'vue'
import { ImageIcon } from 'lucide-vue-next'
import PrivacyVeil from '@/components/common/PrivacyVeil.vue'
import { useMediaUrl } from '@/composables/useMediaUrl'
import { usePrivacyMode } from '@/composables/usePrivacyMode'
import { IMAGE_PORT_BOTTOM, imageAreaHeight } from '@/lib/canvas/layout'
import type { CanvasNodeOf } from '@/types'
import { CANVAS_BOARD } from './context'
import CanvasPort from './CanvasPort.vue'

const props = defineProps<{ node: CanvasNodeOf<'image'> }>()
const board = inject(CANVAS_BOARD)!
const privacy = usePrivacyMode()

const image = computed(() => board.imagesById.value.get(props.node.imageId) ?? null)
const { url } = useMediaUrl(() => image.value?.mediaHash)
const revealKey = computed(() => `aigc:${props.node.imageId}`)
const masked = computed(() => privacy.isMasked(revealKey.value, image.value?.nsfw))
const areaHeight = computed(() => imageAreaHeight(image.value?.width, image.value?.height))
const linkTarget = computed(() => board.connectTarget.value === props.node.id)
const connected = computed(() => board.connectedPorts.value.has(`${props.node.id}:in`))
const ready = computed(() => board.connectable.value.has(props.node.id))
const sourceLabel = computed(() => {
  const source = image.value?.source
  return source === 'sd' ? 'SD' : source === 'nai' ? 'NAI' : source === 'comfyui' ? 'Comfy' : ''
})
</script>

<template>
  <div class="relative w-[150px]">
    <div class="relative overflow-hidden rounded-t-[5px] bg-muted" :style="{ height: `${areaHeight}px` }" :inert="board.compact.value">
      <img
        v-if="url"
        :src="url"
        :alt="image?.filename ?? ''"
        class="h-full w-full object-cover"
        :class="masked && 'privacy-mask'"
        draggable="false"
      />
      <div v-else class="flex h-full items-center justify-center text-dim">
        <ImageIcon class="h-6 w-6" />
      </div>
      <PrivacyVeil v-if="masked" @reveal="privacy.reveal(revealKey)" />
    </div>
    <div class="flex h-9 items-center gap-1.5 px-2.5 transition-opacity duration-150" :class="board.compact.value && 'opacity-0'">
      <span class="readout min-w-0 flex-1 truncate text-[11px]" :title="image?.filename">{{ image?.filename ?? '…' }}</span>
      <span v-if="sourceLabel" class="shrink-0 rounded-full bg-muted px-1.5 py-px text-[10px] font-medium">{{ sourceLabel }}</span>
    </div>
    <!-- 低缩放:文件名读不了,图铺满整张卡片。遮挡照旧 -->
    <Transition name="canvas-compact">
      <div v-if="board.compact.value && url" class="pointer-events-none absolute inset-0 overflow-hidden rounded-[5px] bg-muted">
        <img :src="url" alt="" class="h-full w-full object-cover" :class="masked && 'privacy-mask'" draggable="false" />
      </div>
    </Transition>
    <CanvasPort side="left" :bottom="IMAGE_PORT_BOTTOM" :connected="connected" :ready="ready" :active="linkTarget" />
  </div>
</template>
