<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import SegmentedControl from '@/components/common/SegmentedControl.vue'
import { useAigcStore } from '@/stores/aigcStore'
import { useI18n } from '@/composables/useI18n'
import type { AIGCImage } from '@/types'
import CompareImage from './CompareImage.vue'

/*
 * 结果对比:选中的 2–4 张图并排;恰好 2 张时可以切成滑块,左右叠在一起拖分隔线看差别。
 * 滑块模式下两张都被遮时不放揭开按钮在上层那张上(会挡住分隔线),各自去并排模式里揭开。
 */
const props = defineProps<{ open: boolean; imageIds: number[] }>()
const emit = defineEmits<{ 'update:open': [value: boolean] }>()

const aigcStore = useAigcStore()
const { t } = useI18n()

const images = computed(() => {
  const byId = new Map(aigcStore.images.map(image => [image.id!, image]))
  return props.imageIds.flatMap(id => byId.get(id) ?? []) as AIGCImage[]
})
const mode = ref<'side' | 'slider'>('side')
const canSlide = computed(() => images.value.length === 2)
const modeOptions = computed(() => [
  { value: 'side' as const, label: t('canvas.compareSideBySide') },
  { value: 'slider' as const, label: t('canvas.compareSlider') },
])
watch(canSlide, value => { if (!value) mode.value = 'side' })

// ===== 滑块 =====
const split = ref(50)
const stage = ref<HTMLElement | null>(null)
function setFromPointer(event: PointerEvent) {
  const rect = stage.value?.getBoundingClientRect()
  if (!rect || !rect.width) return
  split.value = Math.min(100, Math.max(0, ((event.clientX - rect.left) / rect.width) * 100))
}
function onStageDown(event: PointerEvent) {
  if (event.button !== 0) return
  ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
  setFromPointer(event)
}
function onStageMove(event: PointerEvent) {
  if ((event.currentTarget as HTMLElement).hasPointerCapture(event.pointerId)) setFromPointer(event)
}
function onDividerKey(event: KeyboardEvent) {
  const step = event.shiftKey ? 10 : 2
  if (event.key === 'ArrowLeft') split.value = Math.max(0, split.value - step)
  else if (event.key === 'ArrowRight') split.value = Math.min(100, split.value + step)
  else return
  event.preventDefault()
}
</script>

<template>
  <Dialog :open="open" @update:open="emit('update:open', $event)">
    <DialogContent class="flex h-[min(86vh,880px)] w-[calc(100vw-2rem)] max-w-6xl flex-col gap-4">
      <DialogHeader class="flex-row items-center justify-between gap-4 pr-8">
        <div class="space-y-1">
          <DialogTitle>{{ t('canvas.compareTitle') }}</DialogTitle>
          <DialogDescription class="readout text-xs">{{ images.length }} / 4</DialogDescription>
        </div>
        <SegmentedControl
          v-if="canSlide"
          v-model="mode"
          :options="modeOptions"
          :aria-label="t('canvas.compareTitle')"
        />
      </DialogHeader>

      <div v-if="mode === 'side' || !canSlide" class="grid min-h-0 flex-1 gap-3" :style="{ gridTemplateColumns: `repeat(${Math.max(1, images.length)}, minmax(0, 1fr))` }">
        <figure v-for="image in images" :key="image.id" class="m-0 flex min-h-0 flex-col gap-2">
          <div class="min-h-0 flex-1 overflow-hidden rounded-xl bg-muted">
            <CompareImage :image="image" />
          </div>
          <figcaption class="readout truncate text-[11px] text-muted-foreground" :title="image.filename">{{ image.filename }}</figcaption>
        </figure>
      </div>

      <div v-else class="flex min-h-0 flex-1 flex-col gap-2">
        <div
          ref="stage"
          class="relative min-h-0 flex-1 cursor-ew-resize touch-none overflow-hidden rounded-xl bg-muted"
          @pointerdown="onStageDown"
          @pointermove="onStageMove"
        >
          <div class="absolute inset-0">
            <CompareImage :image="images[1]" :veil="false" />
          </div>
          <div class="absolute inset-0" :style="{ clipPath: `inset(0 ${100 - split}% 0 0)` }">
            <CompareImage :image="images[0]" :veil="false" />
          </div>
          <div class="pointer-events-none absolute inset-y-0 w-px bg-background shadow-[0_0_0_1px_hsl(var(--foreground)/0.3)]" :style="{ left: `${split}%` }" />
          <button
            type="button"
            class="absolute top-1/2 flex h-8 w-8 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-background shadow-[var(--shadow-float)]"
            :style="{ left: `${split}%` }"
            role="slider"
            :aria-label="t('canvas.compareDivider')"
            :aria-valuenow="Math.round(split)"
            aria-valuemin="0"
            aria-valuemax="100"
            @keydown="onDividerKey"
          >
            <span class="flex gap-0.5"><span class="h-3 w-px bg-foreground" /><span class="h-3 w-px bg-foreground" /></span>
          </button>
        </div>
        <div class="flex justify-between gap-4">
          <span class="readout truncate text-[11px] text-muted-foreground">{{ images[0]?.filename }}</span>
          <span class="readout truncate text-[11px] text-muted-foreground">{{ images[1]?.filename }}</span>
        </div>
      </div>
    </DialogContent>
  </Dialog>
</template>
