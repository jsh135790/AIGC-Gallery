<script setup lang="ts">
import { ref, computed } from 'vue'
import { ImagePlus, Loader2 } from 'lucide-vue-next'
import { useI18n } from '@/composables/useI18n'
import { useFileDrop } from '@/composables/useFileDrop'

const { t } = useI18n()

const props = withDefaults(defineProps<{
  accept?: string
  multiple?: boolean
  label?: string
  sublabel?: string
  /** 解析中:图标换成转圈 */
  scanning?: boolean
}>(), {
  accept: 'image/png,image/jpeg,image/webp',
  multiple: true,
  scanning: false,
})

// Use i18n defaults if not provided
const displayLabel = computed(() => props.label ?? t('dropzone.label'))
const displaySublabel = computed(() => props.sublabel ?? t('dropzone.sublabel'))

const emit = defineEmits<{
  files: [files: File[]]
}>()

const fileInput = ref<HTMLInputElement | null>(null)

// MIME 放行规则与「全被滤掉要出声」都在 useFileDrop 里,与工作台拖放共用
const { isDragOver, dropHandlers } = useFileDrop(files => emit('files', files))

function handleClick() {
  fileInput.value?.click()
}

function handleFileChange(e: Event) {
  const input = e.target as HTMLInputElement
  const files = Array.from(input.files || [])
  if (files.length) emit('files', files)
  input.value = ''
}
</script>

<template>
  <div
    class="relative flex flex-col items-center justify-center gap-3 overflow-hidden rounded-lg border border-dashed border-input p-8 transition-colors cursor-pointer select-none"
    :class="[
      isDragOver
        ? 'border-primary bg-primary/10'
        : 'bg-muted hover:bg-accent',
    ]"
    v-on="dropHandlers"
    @click="handleClick"
  >
    <div
      class="flex h-12 w-12 items-center justify-center rounded-full transition-colors"
      :class="isDragOver ? 'bg-primary text-primary-foreground' : 'bg-background text-muted-foreground'"
    >
      <Loader2 v-if="scanning" class="h-5 w-5 animate-spin" />
      <ImagePlus v-else class="h-5 w-5" />
    </div>
    <div class="text-center">
      <p class="text-sm font-medium text-foreground">
        {{ displayLabel }}
      </p>
      <p class="mt-1 text-xs text-muted-foreground">
        {{ displaySublabel }}
      </p>
    </div>
    <input
      ref="fileInput"
      type="file"
      :accept="accept"
      :multiple="multiple"
      class="hidden"
      @change="handleFileChange"
    />
  </div>
</template>
