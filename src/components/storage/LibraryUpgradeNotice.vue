<script setup lang="ts">
import { computed, ref } from 'vue'
import { Loader2 } from 'lucide-vue-next'
import { Button } from '@/components/ui/button'
import { useI18n } from '@/composables/useI18n'
import { useLibraryUpgrade } from '@/lib/library/runtime'
import { UpgradeError } from '@/lib/library/upgrade'

/*
 * 图库页在 v3 数据升级期间显示的卡片。升级时库里的行还是旧形状,store 不会载入,
 * 页面若照常渲染就会显示「空图库」—— 那看起来和数据丢了一模一样,所以必须盖住。
 */
const { t } = useI18n()
const { state, progress, failure, retry, discardBroken } = useLibraryUpgrade()
const retrying = ref(false)
/** 移除是破坏性的:第一次点只展开确认,第二次点才执行 */
const confirmingDiscard = ref(false)

const brokenCount = computed(() => {
  const error = failure.value
  return error instanceof UpgradeError && error.code === 'missing-original' ? error.details.length : 0
})
/** 原图读不出时备份同样会失败,别建议先备份 */
const canBackupFirst = computed(() => brokenCount.value === 0)

const percent = computed(() => progress.value?.total ? Math.round(progress.value.done / progress.value.total * 100) : 0)

const reason = computed(() => {
  const error = failure.value
  if (!(error instanceof UpgradeError)) return t('library.upgrade.failedGeneric')
  if (error.code === 'insufficient-space' || error.code === 'quota') return t('library.upgrade.failedSpace')
  if (error.code === 'missing-original') return t('library.upgrade.failedMissing', { count: String(error.details.length) })
  return t('library.upgrade.failedCheck', { count: String(error.details.length) })
})

async function handleRetry() {
  retrying.value = true
  try { await retry() } catch { /* 失败原因已在卡片上 */ } finally { retrying.value = false }
}

async function handleDiscard() {
  if (!confirmingDiscard.value) {
    confirmingDiscard.value = true
    return
  }
  retrying.value = true
  try { await discardBroken() } catch { /* 失败原因已在卡片上 */ } finally {
    retrying.value = false
    confirmingDiscard.value = false
  }
}
</script>

<template>
  <div class="mx-auto mt-8 max-w-lg">
    <div class="panel space-y-4 rounded-lg p-6">
      <template v-if="state === 'failed'">
        <div class="space-y-1.5">
          <h2 class="text-base font-semibold">{{ t('library.upgrade.failedTitle') }}</h2>
          <p class="text-sm text-muted-foreground">{{ reason }}</p>
          <p class="text-sm text-muted-foreground">
            {{ t(canBackupFirst ? 'library.upgrade.safeWithBackup' : 'library.upgrade.safe') }}
          </p>
        </div>
        <div class="flex flex-wrap gap-2">
          <Button size="sm" :disabled="retrying" @click="handleRetry">
            <Loader2 v-if="retrying" class="h-4 w-4 animate-spin" />
            {{ t('library.upgrade.retry') }}
          </Button>
          <Button v-if="brokenCount" size="sm" variant="outline" :disabled="retrying" @click="handleDiscard">
            {{ confirmingDiscard ? t('library.upgrade.discardConfirm', { count: String(brokenCount) }) : t('library.upgrade.discard', { count: String(brokenCount) }) }}
          </Button>
        </div>
      </template>
      <template v-else>
        <div class="space-y-1.5">
          <h2 class="flex items-center gap-2 text-base font-semibold">
            <Loader2 class="h-4 w-4 animate-spin" />
            {{ t('library.upgrade.title') }}
          </h2>
          <p class="text-sm text-muted-foreground">{{ t('library.upgrade.body') }}</p>
        </div>
        <div v-if="progress" class="space-y-1.5">
          <div class="h-2 w-full overflow-hidden rounded-full bg-muted" role="progressbar" :aria-valuenow="percent" :aria-valuemin="0" :aria-valuemax="100" :aria-label="t(`library.upgrade.phase.${progress.phase}`)">
            <div class="h-full rounded-full bg-primary transition-[width]" :style="{ width: `${percent}%` }" />
          </div>
          <div class="flex justify-between gap-2 text-xs text-muted-foreground">
            <span>{{ t(`library.upgrade.phase.${progress.phase}`) }}</span>
            <span class="readout">{{ progress.done }} / {{ progress.total }}</span>
          </div>
        </div>
      </template>
    </div>
  </div>
</template>
