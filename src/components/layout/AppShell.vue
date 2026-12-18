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
  /** toolbar 标题;手机上占住第一行剩下的宽度,放不下就截断,不把右侧按钮挤到下一行 */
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
    <main class="relative flex min-w-0 flex-1 flex-col overflow-hidden">
      <!-- 文件夹模式的状态条:未连接、冲突、写回失败等;没事时不占位 -->
      <LibraryConnectBar />

      <!--
        Toolbar。手机上(< md)允许换行:#search 排到最后、独占第二行,第一行只剩图标按钮。
        标题 basis-0 起算,换行判断时不占宽度,永远不会是它把按钮挤下去。
        横向滚动只作兜底(隐藏滚动条):真放不下时宁可能拖,也不让按钮消失。
      -->
      <div class="glass-surface shrink-0 border-b">
        <div class="scrollbar-none flex min-h-12 flex-wrap items-center gap-x-3 gap-y-2 overflow-x-auto px-4 py-1.5 md:h-12 md:flex-nowrap md:py-0">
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

          <h2 v-if="title" class="min-w-0 grow basis-0 truncate text-sm font-semibold text-foreground md:shrink-0 md:grow-0 md:basis-auto">
            {{ title }}
          </h2>

          <!-- 工具出口(见 toolbar-targets.ts)。没有工具往里送时 empty:hidden,不多占一份 gap -->
          <div :id="TOOLBAR_STATUS_ID" class="flex shrink-0 items-center gap-2.5 border-l pl-3 empty:hidden" />

          <!-- 桌面在标题后的原位;手机上 order-last + basis-full,单独一行全宽 -->
          <div v-if="$slots.search" class="w-full max-w-xs max-md:order-last max-md:max-w-none max-md:basis-full">
            <slot name="search" />
          </div>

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

      <!--
        浮动层(图库多选条等):贴在内容区底部居中,不随内容滚动。相对 main 定位,桌面上自然让开侧栏;
        手机上侧栏是浮层,main 就是整屏宽。本身是容器,条可按这块宽度决定平铺还是收进 ⋯。
        z-20:手机侧栏的遮罩(z-30)打开时盖住它。内容区底部要留出条的高度,由页面自己加 padding。
      -->
      <div v-if="$slots.floating" class="@container pointer-events-none absolute inset-x-4 bottom-4 z-20 flex justify-center">
        <slot name="floating" />
      </div>
    </main>
  </div>
</template>
