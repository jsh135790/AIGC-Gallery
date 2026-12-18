<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { FolderSync, Loader2, TriangleAlert, X } from 'lucide-vue-next'
import { Button } from '@/components/ui/button'
import { useI18n } from '@/composables/useI18n'
import { useToast } from '@/composables/useToast'
import { libraryErrorKey, useLibraryAccess } from '@/composables/useLibraryAccess'

/*
 * 文件夹模式的状态条,挂在 AppShell 主区顶上(每个页面都有)。只在需要用户知道或动手时出现:
 * 未连接、冲突、文件夹不对、写回失败、正在从文件夹载入、别处刚用过这个库。
 * 写入因未连接被拒时(refused 变化)闪一下,告诉用户为什么刚才的操作没生效。
 */
const { t } = useI18n()
const toast = useToast()
const {
  session, mode, access, folderName, problem, pending, rebuildProgress, recentOtherWriter, refused, connect, reselect,
} = useLibraryAccess()

const busy = ref(false)
const confirmDiscard = ref(false)
const flash = ref(false)
const dismissedRecent = ref<string | null>(null)

watch(refused, () => {
  flash.value = false
  requestAnimationFrame(() => { flash.value = true })
})
watch(problem, () => { confirmDiscard.value = false })

const writeError = computed(() => {
  const error = session.lastError.value
  return error && pending.value > 0 ? libraryErrorKey(error) : null
})

type BarState = 'loading' | 'conflict' | 'problem' | 'disconnected' | 'write-failed' | 'recent'
const state = computed<BarState | null>(() => {
  if (mode.value !== 'folder') return null
  if (rebuildProgress.value) return 'loading'
  if (problem.value === 'conflict') return 'conflict'
  if (problem.value) return 'problem'
  if (access.value !== 'granted') return 'disconnected'
  if (writeError.value) return 'write-failed'
  if (recentOtherWriter.value && dismissedRecent.value !== recentOtherWriter.value.at) return 'recent'
  return null
})

const minutesAgo = computed(() => recentOtherWriter.value
  ? String(Math.max(1, Math.round((Date.now() - Date.parse(recentOtherWriter.value.at)) / 60000))) : '')

async function run(action: () => Promise<unknown>) {
  if (busy.value) return
  busy.value = true
  try {
    await action()
  } catch (error) {
    const key = libraryErrorKey(error)
    if (key) toast.error(t(key))
  } finally {
    busy.value = false
  }
}

function onConnect() {
  // connect 内部先同步打开选择器/授权请求,再进 run 的 busy 状态
  const job = problem.value ? reselect() : connect()
  void run(() => job)
}

function onDiscard() {
  if (!confirmDiscard.value) {
    confirmDiscard.value = true
    return
  }
  void run(async () => {
    const { discarded } = await session.discardLocalAndReload()
    toast.info(t('library.bar.discarded', { count: String(discarded) }))
  })
}

function onRetry() {
  void run(() => session.flush())
}
</script>

<template>
  <div
    v-if="state"
    role="status"
    class="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b px-4 py-2 text-xs transition-shadow"
    :class="[
      state === 'conflict' || state === 'problem' || state === 'write-failed' ? 'bg-destructive/5' : 'bg-muted',
      flash && 'library-bar-flash',
    ]"
    @animationend="flash = false"
  >
    <Loader2 v-if="state === 'loading'" class="h-3.5 w-3.5 shrink-0 animate-spin" />
    <TriangleAlert v-else-if="state === 'conflict' || state === 'problem' || state === 'write-failed'" class="h-3.5 w-3.5 shrink-0 text-destructive" />
    <FolderSync v-else class="h-3.5 w-3.5 shrink-0" />

    <p class="min-w-0 flex-1 leading-relaxed">
      <template v-if="state === 'loading'">
        {{ t('library.bar.loading', { name: folderName }) }}
        <span v-if="rebuildProgress?.total" class="readout">{{ rebuildProgress.done }} / {{ rebuildProgress.total }}</span>
      </template>
      <template v-else-if="state === 'conflict'">{{ t('library.bar.conflict', { name: folderName, count: String(pending) }) }}</template>
      <template v-else-if="state === 'problem'">{{ t(`library.bar.problem.${problem}`, { name: folderName }) }}</template>
      <template v-else-if="state === 'disconnected'">{{ t('library.bar.disconnected', { name: folderName }) }}</template>
      <template v-else-if="state === 'write-failed'">{{ t('library.bar.writeFailed', { count: String(pending), reason: t(writeError!) }) }}</template>
      <template v-else>{{ t('library.bar.recent', { minutes: minutesAgo }) }}</template>
    </p>

    <div class="flex shrink-0 items-center gap-2">
      <Button v-if="state === 'conflict'" size="sm" :variant="confirmDiscard ? 'destructive' : 'outline'" :disabled="busy" @click="onDiscard">
        {{ t(confirmDiscard ? 'library.bar.discardConfirm' : 'library.bar.discard', { count: String(pending) }) }}
      </Button>
      <Button v-else-if="state === 'problem'" size="sm" variant="outline" :disabled="busy" @click="onConnect">{{ t('library.bar.reselect') }}</Button>
      <Button v-else-if="state === 'disconnected'" size="sm" :disabled="busy" @click="onConnect">{{ t('library.bar.connect') }}</Button>
      <Button v-else-if="state === 'write-failed'" size="sm" variant="outline" :disabled="busy" @click="onRetry">{{ t('library.bar.retry') }}</Button>
      <Button
        v-else-if="state === 'recent'" variant="ghost" size="icon" class="h-7 w-7" :aria-label="t('common.close')"
        @click="dismissedRecent = recentOtherWriter?.at ?? null"
      >
        <X class="h-3.5 w-3.5" />
      </Button>
    </div>
  </div>
</template>
