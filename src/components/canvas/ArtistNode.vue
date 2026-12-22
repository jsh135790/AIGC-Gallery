<script setup lang="ts">
import { computed, inject } from 'vue'
import { Copy, Check, Palette } from 'lucide-vue-next'
import PrivacyVeil from '@/components/common/PrivacyVeil.vue'
import { useI18n } from '@/composables/useI18n'
import { useMediaUrl } from '@/composables/useMediaUrl'
import { usePrivacyMode } from '@/composables/usePrivacyMode'
import { useCopyFeedback } from '@/composables/useCopyFeedback'
import { ARTIST_PORT_BOTTOM } from '@/lib/canvas/layout'
import type { CanvasNodeOf } from '@/types'
import { CANVAS_BOARD } from './context'
import CanvasPort from './CanvasPort.vue'

const props = defineProps<{ node: CanvasNodeOf<'artist'> }>()
const board = inject(CANVAS_BOARD)!
const { t } = useI18n()
const privacy = usePrivacyMode()
const { copiedKey, copy } = useCopyFeedback()

const artist = computed(() => board.artistsById.value.get(props.node.artistId) ?? null)
const { url } = useMediaUrl(() => artist.value?.mediaHashes[0])
// 与画师卡片共用揭示键:在卡片上揭开过的,这里也揭开
const revealKey = computed(() => `artist:${props.node.artistId}`)
const masked = computed(() => privacy.isMasked(revealKey.value, artist.value?.nsfw))
const connectingOut = computed(() => board.connecting.value?.from === props.node.id)
const connected = computed(() => board.connectedPorts.value.has(`${props.node.id}:out`))
</script>

<template>
  <div class="relative w-[200px]">
    <div class="relative h-[120px] overflow-hidden rounded-t-[5px] bg-muted">
      <img
        v-if="url"
        :src="url"
        :alt="artist?.name ?? ''"
        class="h-full w-full object-cover"
        :class="masked && 'privacy-mask'"
        draggable="false"
      />
      <div v-else class="flex h-full items-center justify-center text-dim">
        <Palette class="h-6 w-6" />
      </div>
      <PrivacyVeil v-if="masked" @reveal="privacy.reveal(revealKey)" />
    </div>
    <div class="flex flex-col gap-1.5 px-3 pt-2.5 pb-3 transition-opacity duration-150" :class="board.compact.value && 'opacity-0'" :inert="board.compact.value">
      <div class="flex items-center justify-between gap-2">
        <span class="truncate text-[13px] font-medium">{{ artist?.name ?? '…' }}</span>
        <span class="shrink-0 text-[11px] text-muted-foreground">{{ t('canvas.artist') }}</span>
      </div>
      <button
        type="button"
        class="flex min-w-0 items-center gap-1.5 rounded-lg bg-muted px-2 py-[5px] text-left font-mono text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        :title="t('common.copy')"
        :aria-label="t('common.copy')"
        @click="artist && copy(artist.prompt, 'prompt')"
      >
        <Check v-if="copiedKey === 'prompt'" class="h-3 w-3 shrink-0" />
        <Copy v-else class="h-3 w-3 shrink-0" />
        <span class="truncate" :class="masked && 'privacy-mask-text'">{{ artist?.prompt || '—' }}</span>
      </button>
    </div>
    <!-- 低缩放:缩略图留着,下面只剩放大的名字 -->
    <Transition name="canvas-compact">
      <div v-if="board.compact.value" class="pointer-events-none absolute inset-x-0 top-[120px] bottom-0 flex items-center px-3">
        <span class="truncate text-3xl leading-tight font-medium tracking-[-0.02em]">{{ artist?.name ?? '…' }}</span>
      </div>
    </Transition>
    <CanvasPort
      side="right"
      :bottom="ARTIST_PORT_BOTTOM"
      draggable
      :connected="connected"
      :active="connectingOut"
      :label="t('canvas.portHint')"
      @grab="board.startConnect($event, node, 'input')"
    />
  </div>
</template>
