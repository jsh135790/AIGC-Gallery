<script setup lang="ts">
import { computed, ref } from 'vue'
import { AppWindow, FolderOpen, FolderPlus, Loader2 } from 'lucide-vue-next'
import { useI18n } from '@/composables/useI18n'
import { useToast } from '@/composables/useToast'
import { libraryErrorKey, pickLibraryFolder, useLibraryAccess } from '@/composables/useLibraryAccess'

/*
 * 空库的选择页:三个选项按后果描述,不按技术名词。两个文件夹选项走同一个入口 ——
 * 选中的文件夹里有库就打开,空的就新建,其他情况在里面建子文件夹(见 session.useFolder)。
 */
const props = defineProps<{ inDialog?: boolean }>()
const emit = defineEmits<{ done: [] }>()

const { t } = useI18n()
const toast = useToast()
const { session, rebuildProgress } = useLibraryAccess()
const busy = ref(false)
const errorKey = ref<string | null>(null)
const progressText = computed(() => rebuildProgress.value?.total
  ? `${rebuildProgress.value.done} / ${rebuildProgress.value.total}` : '')

async function useFolder() {
  if (busy.value) return
  errorKey.value = null
  // 选择器要在点击的同步路径上打开,busy 只在拿到文件夹之后才算
  const picking = pickLibraryFolder()
  busy.value = true
  try {
    const result = await session.useFolder(() => picking)
    toast.success(t(result.kind === 'created' ? 'library.created' : 'library.opened', { name: result.folderName }))
    emit('done')
  } catch (error) {
    errorKey.value = libraryErrorKey(error)
  } finally {
    busy.value = false
  }
}

async function useBrowser() {
  if (busy.value) return
  await session.chooseBrowser()
  emit('done')
}
</script>

<template>
  <div class="panel mx-auto w-full max-w-lg space-y-4 rounded-lg p-5">
    <!-- 弹窗里已有给读屏用的 DialogTitle,这里只给眼睛看,免得标题读两遍 -->
    <div class="space-y-1" :aria-hidden="props.inDialog || undefined">
      <h2 class="text-base font-semibold">{{ t('library.choose.title') }}</h2>
      <p class="text-sm text-muted-foreground">{{ t('library.choose.body') }}</p>
    </div>

    <div class="space-y-2">
      <button class="flex w-full items-start gap-3 rounded-lg border p-3 text-left transition-colors hover:bg-accent disabled:opacity-45" :disabled="busy" @click="useFolder">
        <FolderPlus class="mt-0.5 h-4 w-4 shrink-0" />
        <span class="space-y-1">
          <span class="block text-sm font-medium">{{ t('library.choose.folder') }}</span>
          <span class="block text-xs leading-relaxed text-muted-foreground">{{ t('library.choose.folderNote') }}</span>
        </span>
      </button>
      <button class="flex w-full items-start gap-3 rounded-lg border p-3 text-left transition-colors hover:bg-accent disabled:opacity-45" :disabled="busy" @click="useFolder">
        <FolderOpen class="mt-0.5 h-4 w-4 shrink-0" />
        <span class="space-y-1">
          <span class="block text-sm font-medium">{{ t('library.choose.open') }}</span>
          <span class="block text-xs leading-relaxed text-muted-foreground">{{ t('library.choose.openNote') }}</span>
        </span>
      </button>
      <button class="flex w-full items-start gap-3 rounded-lg border p-3 text-left transition-colors hover:bg-accent disabled:opacity-45" :disabled="busy" @click="useBrowser">
        <AppWindow class="mt-0.5 h-4 w-4 shrink-0" />
        <span class="space-y-1">
          <span class="block text-sm font-medium">{{ t('library.choose.browser') }}</span>
          <span class="block text-xs leading-relaxed text-muted-foreground">{{ t('library.choose.browserNote') }}</span>
        </span>
      </button>
    </div>

    <p v-if="busy" role="status" class="flex items-center gap-2 text-xs text-muted-foreground">
      <Loader2 class="h-3.5 w-3.5 animate-spin" />
      {{ t('library.choose.working') }} <span v-if="progressText" class="readout">{{ progressText }}</span>
    </p>
    <p v-if="errorKey" role="alert" class="rounded-xl border border-destructive/30 bg-destructive/5 p-3 text-xs leading-relaxed text-destructive">
      {{ t(errorKey) }}
    </p>
  </div>
</template>
