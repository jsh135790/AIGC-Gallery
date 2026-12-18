<script setup lang="ts">
import { computed } from 'vue'
import { AppWindow, FolderInput, FolderOpen, FolderSync, Loader2, Undo2 } from 'lucide-vue-next'
import { Button } from '@/components/ui/button'
import { useI18n } from '@/composables/useI18n'
import { useToast } from '@/composables/useToast'
import { useLibraryAccess, useLibraryJobs, type JobResult } from '@/composables/useLibraryAccess'
import { directorySupport } from '@/lib/storage/directory'

/*
 * 「存储与备份」顶部的图库存储一节:当前存在哪、迁到文件夹 / 迁回浏览器、打开其他库。
 * 迁移期间整库持独占锁,其他写入排队等它;进度和取消在这里。
 */
const { t } = useI18n()
const toast = useToast()
const { mode, access, folderName, pending, problem, connect } = useLibraryAccess()
const { job, progress, errorKey, needsDiscardConfirm, toFolder, toBrowser, openOther, cancel, dismissDiscard } = useLibraryJobs()
const folderSupported = directorySupport() === 'available'
const percent = computed(() => progress.value?.total ? Math.round(progress.value.done / progress.value.total * 100) : 0)

function report(result: JobResult | null) {
  if (!result) return
  if (result.kind === 'to-folder') toast.success(t('library.panel.movedToFolder', { name: result.folderName }))
  else if (result.kind === 'to-browser') toast.success(t('library.panel.movedToBrowser', { name: result.folderName }))
  else toast.success(t(result.created ? 'library.created' : 'library.opened', { name: result.folderName }))
}

const onToFolder = () => { void toFolder().then(report) }
const onToBrowser = () => { void toBrowser().then(report) }
const onOpenOther = (discard = false) => { void openOther(discard).then(report) }
const onConnect = () => { void connect().catch(() => {}) }
</script>

<template>
  <section class="space-y-3">
    <h3 class="flex items-center gap-2 font-medium"><FolderSync class="h-4 w-4 text-muted-foreground" />{{ t('library.panel.title') }}</h3>

    <div class="rounded-lg border bg-muted/30 p-3 text-xs leading-relaxed space-y-1">
      <p class="flex items-center gap-1.5 font-medium text-sm">
        <AppWindow v-if="mode === 'browser'" class="h-3.5 w-3.5" />
        <FolderOpen v-else class="h-3.5 w-3.5" />
        {{ mode === 'browser' ? t('library.panel.inBrowser') : t('library.panel.inFolder', { name: folderName }) }}
      </p>
      <p v-if="mode === 'browser'" class="text-muted-foreground">{{ t('library.panel.browserNote') }}</p>
      <template v-else>
        <p class="text-muted-foreground">{{ t('library.panel.folderNote') }}</p>
        <p v-if="access !== 'granted' && !problem">
          {{ t('library.panel.notConnected') }}
          <Button variant="link" size="sm" class="ml-1.5 h-auto p-0 text-xs" @click="onConnect">{{ t('library.bar.connect') }}</Button>
        </p>
        <p v-else-if="pending > 0" class="readout">{{ t('library.panel.pending', { count: String(pending) }) }}</p>
      </template>
    </div>

    <!-- 迁回浏览器不用选文件夹,文件夹模式下总能用;其余两项要文件夹选择器 -->
    <div v-if="folderSupported || mode === 'folder'" class="flex flex-wrap gap-2">
      <Button v-if="mode === 'browser'" class="gap-2" :disabled="!!job" @click="onToFolder">
        <FolderInput class="h-4 w-4" />{{ t('library.panel.toFolder') }}
      </Button>
      <Button v-else variant="outline" class="gap-2" :disabled="!!job || !!problem" @click="onToBrowser">
        <Undo2 class="h-4 w-4" />{{ t('library.panel.toBrowser') }}
      </Button>
      <Button v-if="folderSupported" variant="outline" class="gap-2" :disabled="!!job" @click="onOpenOther()">
        <FolderOpen class="h-4 w-4" />{{ t('library.panel.openOther') }}
      </Button>
    </div>
    <p v-if="!folderSupported" class="text-xs leading-relaxed text-muted-foreground">{{ t('library.panel.unsupported') }}</p>
    <p v-if="mode === 'browser' && folderSupported" class="text-xs leading-relaxed text-muted-foreground">{{ t('library.panel.toFolderNote') }}</p>
    <p v-else-if="mode === 'folder'" class="text-xs leading-relaxed text-muted-foreground">{{ t('library.panel.toBrowserNote') }}</p>

    <div v-if="needsDiscardConfirm" role="alert" class="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-xs leading-relaxed space-y-2">
      <p>{{ t('library.panel.notEmpty') }}</p>
      <div class="flex flex-wrap gap-2">
        <Button size="sm" variant="destructive" :disabled="!!job" @click="onOpenOther(true)">{{ t('library.panel.discardAndOpen') }}</Button>
        <Button size="sm" variant="ghost" @click="dismissDiscard">{{ t('common.cancel') }}</Button>
      </div>
    </div>

    <div v-if="job" class="rounded-lg border border-primary/30 bg-primary/5 p-3 space-y-2" role="status" aria-live="polite">
      <div class="flex items-center justify-between gap-3 text-xs">
        <span class="flex items-center gap-2"><Loader2 class="h-3.5 w-3.5 animate-spin" />{{ t(`library.panel.job.${job}`) }}</span>
        <Button v-if="job !== 'open'" variant="ghost" size="sm" @click="cancel">{{ t('storage.cancel') }}</Button>
      </div>
      <div v-if="progress?.total" class="h-1.5 w-full overflow-hidden rounded-full bg-muted" role="progressbar" :aria-valuenow="percent" :aria-valuemin="0" :aria-valuemax="100">
        <div class="h-full rounded-full bg-primary transition-all" :style="{ width: `${percent}%` }" />
      </div>
      <p v-if="progress?.total" class="readout text-xs text-muted-foreground">{{ progress.done }} / {{ progress.total }}</p>
      <p class="text-xs text-muted-foreground">{{ t('library.panel.jobNote') }}</p>
    </div>

    <p v-if="errorKey" role="alert" class="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-xs leading-relaxed text-destructive">
      {{ t(errorKey) }}
    </p>
  </section>
</template>
