<script setup lang="ts">
import { computed, inject } from 'vue'
import { ImageIcon, Link2 } from 'lucide-vue-next'
import PrivacyVeil from '@/components/common/PrivacyVeil.vue'
import { useI18n } from '@/composables/useI18n'
import { useMediaUrl } from '@/composables/useMediaUrl'
import { usePrivacyMode } from '@/composables/usePrivacyMode'
import { IMAGE_PORT_BOTTOM, imageAreaHeight } from '@/lib/canvas/layout'
import type { CanvasNodeOf } from '@/types'
import { CANVAS_BOARD } from './context'
import CanvasPort from './CanvasPort.vue'

const props = defineProps<{ node: CanvasNodeOf<'image'> }>()
const board = inject(CANVAS_BOARD)!
const { t } = useI18n()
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
  <div class="w-[150px]">
    <div class="relative overflow-hidden rounded-t-[5px] bg-muted" :style="{ height: `${areaHeight}px` }">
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
      <span
        v-if="linkTarget"
        class="absolute bottom-2.5 left-1/2 flex h-[26px] -translate-x-1/2 items-center gap-1 rounded-full bg-foreground px-2.5 text-[11px] font-medium whitespace-nowrap text-background"
      >
        <Link2 class="h-3 w-3" />
        {{ t('canvas.dropToLink') }}
      </span>
    </div>
    <div class="flex h-9 items-center gap-1.5 pr-2.5 pl-6">
      <span class="readout min-w-0 flex-1 truncate text-[11px]" :title="image?.filename">{{ image?.filename ?? '…' }}</span>
      <span v-if="sourceLabel" class="shrink-0 rounded-full bg-muted px-1.5 py-px text-[10px] font-medium">{{ sourceLabel }}</span>
    </div>
    <CanvasPort side="left" :bottom="IMAGE_PORT_BOTTOM" :connected="connected" :ready="ready" :active="linkTarget" />
  </div>
</template>
