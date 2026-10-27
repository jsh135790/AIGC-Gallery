<script setup lang="ts">
import { onMounted, onUnmounted } from 'vue'
import { useThemeStore } from '@/stores/themeStore'
import { useBrandFavicon } from '@/composables/useBrandFavicon'
import AppHeader from '@/components/layout/AppHeader.vue'
import ToastContainer from '@/components/common/ToastContainer.vue'
import { startStorageStatus } from '@/composables/useStorageStatus'
import { startUpdateCheck } from '@/composables/useUpdateCheck'
import { installPrivacyShortcut } from '@/composables/usePrivacyMode'
import { libraryCoordinator } from '@/lib/storage/coordination'
import { useI18n } from '@/composables/useI18n'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'

startStorageStatus()
startUpdateCheck()
installPrivacyShortcut()
const { t } = useI18n()
const stale = libraryCoordinator.remoteStale
function reloadLibrary() { location.reload() }

/*
 * 这个调用本身就是副作用:themeStore 在 setup 里同步跑一次 applyTheme(),
 * 首帧就带上 .dark。返回值没人用,但**不能删调用** —— 删了主题就不会初始化。
 */
useThemeStore()
useBrandFavicon()

/*
 * 散落文件拖放的兜底。只有 DropZone 和几个工作台自己接拖放;落在别处时浏览器默认直接打开
 * 这张图 —— 整个应用被导航走,编辑器没导出的修改、清除列表全丢,而且没有任何提示。
 * 目标区先处理并 preventDefault,这里看到 defaultPrevented 就不再插手(否则 dropEffect
 * 会被改成 none,目标区反而接不住)。只拦 Files,不碰站内拖拽。
 */
function swallowStrayFileDrop(event: DragEvent) {
  if (event.defaultPrevented || !event.dataTransfer?.types.includes('Files')) return
  event.preventDefault()
  if (event.type === 'dragover') event.dataTransfer.dropEffect = 'none'
}

onMounted(() => {
  window.addEventListener('dragover', swallowStrayFileDrop)
  window.addEventListener('drop', swallowStrayFileDrop)
})
onUnmounted(() => {
  window.removeEventListener('dragover', swallowStrayFileDrop)
  window.removeEventListener('drop', swallowStrayFileDrop)
})
</script>

<template>
  <div class="min-h-screen bg-background text-foreground">
    <AppHeader />
    <router-view v-slot="{ Component, route }">
      <transition name="fade" mode="out-in">
        <component :is="Component" :key="route.path" />
      </transition>
    </router-view>
    <ToastContainer />
    <Dialog :open="stale">
      <DialogContent @escape-key-down.prevent @interact-outside.prevent>
        <DialogHeader>
          <DialogTitle>{{ t('storage.staleTitle') }}</DialogTitle>
          <DialogDescription>{{ t('storage.staleNote') }}</DialogDescription>
        </DialogHeader>
        <Button @click="reloadLibrary">{{ t('storage.reload') }}</Button>
      </DialogContent>
    </Dialog>
  </div>
</template>
