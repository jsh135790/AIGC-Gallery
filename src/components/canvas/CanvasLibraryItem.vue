<script setup lang="ts">
import { computed } from 'vue'
import { Check, Plus, Palette, ImageIcon } from 'lucide-vue-next'
import { useI18n } from '@/composables/useI18n'
import { useMediaUrl } from '@/composables/useMediaUrl'
import { usePrivacyMode } from '@/composables/usePrivacyMode'
import type { CanvasItem } from '@/stores/canvasStore'
import { setCanvasDrag } from './drag'

/*
 * 素材栏的一格:方形缩略图 + 名称 + 一行等宽小字。可拖到画布上,也可点「+」放到视口中心(触屏与键盘)。
 * 已在画布上的条目,点它就把视口移到那个节点并选中。
 */
const props = defineProps<{
  item: CanvasItem
  name: string
  detail: string
  hash: string | undefined
  nsfw?: boolean
  onCanvas: boolean
}>()
const emit = defineEmits<{ add: []; locate: [] }>()
const { t } = useI18n()
const privacy = usePrivacyMode()

const { url } = useMediaUrl(() => props.hash)
const masked = computed(() => privacy.isMasked(`${props.item.kind === 'artist' ? 'artist' : 'aigc'}:${props.item.id}`, props.nsfw))
</script>

<template>
  <div
    class="group relative flex min-w-0 cursor-grab flex-col gap-1.5 active:cursor-grabbing"
    draggable="true"
    :title="onCanvas ? t('canvas.locate') : undefined"
    @dragstart="setCanvasDrag($event, [item])"
    @click="onCanvas && emit('locate')"
  >
    <div class="relative aspect-square overflow-hidden rounded-lg border border-[var(--hair-soft)] bg-muted">
      <img
        v-if="url"
        :src="url"
        :alt="name"
        class="h-full w-full object-cover"
        :class="masked && 'privacy-mask [--privacy-blur:12px]'"
        draggable="false"
        loading="lazy"
      />
      <div v-else class="flex h-full items-center justify-center text-dim">
        <Palette v-if="item.kind === 'artist'" class="h-5 w-5" />
        <ImageIcon v-else class="h-5 w-5" />
      </div>
      <span
        v-if="onCanvas"
        class="absolute top-1.5 left-1.5 flex h-[18px] w-[18px] items-center justify-center rounded-full bg-foreground text-background"
        :title="t('canvas.onCanvas')"
        :aria-label="t('canvas.onCanvas')"
      >
        <Check class="h-2.5 w-2.5" :stroke-width="3" />
      </span>
      <button
        type="button"
        class="absolute right-1.5 bottom-1.5 flex h-6 w-6 items-center justify-center rounded-full bg-background shadow-[var(--shadow-float)] transition-opacity group-hover:opacity-100 focus-visible:opacity-100 md:opacity-0"
        :title="t('canvas.addToCenter')"
        :aria-label="`${t('canvas.addToCenter')}: ${name}`"
        @click.stop="emit('add')"
      >
        <Plus class="h-3.5 w-3.5" />
      </button>
    </div>
    <div class="min-w-0 px-0.5">
      <div class="truncate text-xs font-medium">{{ name }}</div>
      <div class="readout truncate text-[10px] text-muted-foreground" :class="masked && 'privacy-mask-text'">{{ detail || '—' }}</div>
    </div>
  </div>
</template>
