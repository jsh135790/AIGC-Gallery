<script setup lang="ts">
import { provide, ref, watch } from 'vue'
import { useMediaQuery } from '@vueuse/core'
import { useRoute } from 'vue-router'
import { PanelLeft, PanelLeftClose } from 'lucide-vue-next'
import { Button } from '@/components/ui/button'
import { useI18n } from '@/composables/useI18n'
import LibraryConnectBar from '@/components/storage/LibraryConnectBar.vue'
import { SIDEBAR_NAVIGATE } from './sidebar-navigate'
import { TOOLBAR_ACTIONS_ID, TOOLBAR_STATUS_ID } from './toolbar-targets'

withDefaults(defineProps<{
  /** toolbar 标题(mono 呈现);也可用 #toolbar 插槽完全自定义 */
  title?: string
  /** 内容区 padding,传 false 由页面自管(如需要全幅内容) */
  padded?: boolean
}>(), {
  title: '',
  padded: true,
})

const { t } = useI18n()
const route = useRoute()

const isMobile = useMediaQuery('(max-width: 767px)')
const sidebarOpen = ref(!isMobile.value)

// 视口跨越断点时同步侧栏状态
watch(isMobile, (mobile) => {
  sidebarOpen.value = !mobile
})

// 移动端导航后自动收起
watch(() => route.fullPath, () => {
  if (isMobile.value) sidebarOpen.value = false
})

defineExpose({ sidebarOpen, isMobile })

function closeSidebarOnMobile() {
  if (isMobile.value) sidebarOpen.value = false
}

/*
 * 只有导航项自己上报时才收起。挂在 `<aside @click>` 上会把面板里「新建文件夹」这类
 * 按钮也算成导航,连带卸载整个面板 —— 详见 ./sidebar-navigate.ts。
 */
provide(SIDEBAR_NAVIGATE, closeSidebarOnMobile)
</script>

<template>
  <div class="flex h-[calc(100vh-var(--header-height))] overflow-hidden">
    <!--
      Sidebar。常驻 DOM,不再 v-if:卸载会让主区宽度瞬间跳变,这正是旧动画生硬的原因。
      桌面:外壳宽度 15rem ↔ 0 过渡,内层固定 w-60 不随宽度重排,内容同时淡出并左移 8px。
      移动:外壳是浮层,整体 translate 滑入滑出。收起时内层 inert,键盘与读屏都跳过。
    -->
    <div
      class="fixed top-[var(--header-height)] bottom-0 left-0 z-40 w-60 overflow-hidden transition-[width,translate] duration-300 ease-[var(--ease-out-expo)] md:relative md:top-0 md:z-auto md:shrink-0"
      :class="sidebarOpen ? 'translate-x-0 md:w-60' : '-translate-x-full md:w-0 md:translate-x-0'"
    >
      <aside
        class="h-full w-60 border-r bg-sidebar transition-[opacity,translate] duration-300 ease-[var(--ease-out-expo)]"
        :class="sidebarOpen ? 'translate-x-0 opacity-100' : 'md:-translate-x-2 md:opacity-0'"
        :inert="!sidebarOpen"
      >
        <slot name="sidebar" />
      </aside>
    </div>

    <!-- Mobile overlay(须位于侧栏之下,否则会拦截侧栏点击) -->
    <Transition name="fade">
      <div
        v-if="sidebarOpen && isMobile"
        class="fixed inset-0 z-30 bg-black/40 md:hidden"
        @click="sidebarOpen = false"
      />
    </Transition>

    <!-- Main -->
    <main class="flex min-w-0 flex-1 flex-col overflow-hidden">
      <!-- 文件夹模式的状态条:未连接、冲突、写回失败等;没事时不占位 -->
      <LibraryConnectBar />

      <!-- Toolbar -->
      <div class="glass-surface shrink-0 border-b">
        <div class="flex h-12 items-center gap-3 overflow-x-auto px-4 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          <Button
            variant="ghost"
            size="icon"
            class="h-8 w-8 shrink-0"
            :aria-label="t('common.toggleSidebar')"
            @click="sidebarOpen = !sidebarOpen"
          >
            <PanelLeft v-if="!sidebarOpen" class="h-4 w-4" />
            <PanelLeftClose v-else class="h-4 w-4" />
          </Button>

          <h2 v-if="title" class="shrink-0 text-sm font-semibold text-foreground">
            {{ title }}
          </h2>

          <!-- 工具出口(见 toolbar-targets.ts)。没有工具往里送时 empty:hidden,不多占一份 gap -->
          <div :id="TOOLBAR_STATUS_ID" class="flex shrink-0 items-center gap-2.5 border-l pl-3 empty:hidden" />

          <slot name="toolbar" />

          <div class="ml-auto flex shrink-0 items-center gap-1.5">
            <slot name="toolbar-end" />
            <div :id="TOOLBAR_ACTIONS_ID" class="flex shrink-0 items-center gap-2 empty:hidden" />
          </div>
        </div>

        <!-- 附加行:上传进度、标签筛选等 -->
        <slot name="toolbar-extra" />
      </div>

      <!-- Content -->
      <div class="flex-1 overflow-y-auto" :class="padded ? 'p-4 md:p-6' : ''">
        <slot />
      </div>
    </main>
  </div>
</template>
