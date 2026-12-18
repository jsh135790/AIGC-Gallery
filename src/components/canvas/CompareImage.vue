<script setup lang="ts">
import { computed } from 'vue'
import { ImageIcon } from 'lucide-vue-next'
import PrivacyVeil from '@/components/common/PrivacyVeil.vue'
import { useI18n } from '@/composables/useI18n'
import { useMediaUrl } from '@/composables/useMediaUrl'
import { usePrivacyMode } from '@/composables/usePrivacyMode'
import type { AIGCImage } from '@/types'

/* 对比弹层里的一张图:原图优先,文件夹没连上时退回缩略图并标出来。逐张按揭示键遮挡 */
const props = withDefaults(defineProps<{ image: AIGCImage; veil?: boolean }>(), { veil: true })
const { t } = useI18n()
const privacy = usePrivacyMode()

const { url, isFallback } = useMediaUrl(() => props.image.mediaHash, 'original')
const revealKey = computed(() => `aigc:${props.image.id}`)
const masked = computed(() => privacy.isMasked(revealKey.value, props.image.nsfw))
</script>

<template>
  <div class="relative h-full w-full overflow-hidden">
    <img
      v-if="url"
      :src="url"
      :alt="image.filename"
      class="h-full w-full object-contain select-none"
      :class="masked && 'privacy-mask [--privacy-blur:40px]'"
      draggable="false"
    />
    <div v-else class="flex h-full items-center justify-center text-dim">
      <ImageIcon class="h-6 w-6" />
    </div>
    <PrivacyVeil v-if="masked && veil" @reveal="privacy.reveal(revealKey)" />
    <span
      v-if="isFallback && url"
      class="absolute bottom-2 left-2 rounded-full bg-background/90 px-2 py-0.5 text-[11px] text-muted-foreground"
    >
      {{ t('canvas.thumbFallback') }}
    </span>
  </div>
</template>
