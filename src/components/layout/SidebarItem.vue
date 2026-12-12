<script setup lang="ts">
import { inject } from 'vue'
import { cn } from '@/lib/utils'
import { SIDEBAR_NAVIGATE } from './sidebar-navigate'

withDefaults(defineProps<{
  active?: boolean
  label: string
  description?: string
  count?: number
  color?: string
}>(), {
  active: false,
})

const emit = defineEmits<{
  click: []
}>()

/*
 * 移动端点导航项后收起侧栏。这里主动上报,而不是让 AppShell 在 `<aside>` 上兜着 ——
 * 面板里的「新建文件夹」按钮不是导航,不该把整个面板连同它的对话框一起卸载。
 * 不在 AppShell 里(单元测试 / 其他容器)时 inject 拿不到,那就什么都不做。
 */
const notifyNavigate = inject(SIDEBAR_NAVIGATE, null)

function handleClick() {
  emit('click')
  notifyNavigate?.()
}
</script>

<template>
  <button
    type="button"
    :class="cn(
      'group flex w-full items-center gap-2.5 px-3 text-left text-sm transition-colors',
      description ? 'rounded-xl py-2' : 'h-9 rounded-full',
      // 活动项 = 主题色 10% 填充 + 主题色字;墨色下填充比 hover 的 soft-cloud 深一级,字从 graphite 变墨黑
      active
        ? 'bg-primary/10 text-primary'
        : 'text-sidebar-foreground hover:bg-muted hover:text-foreground',
    )"
    @click="handleClick"
  >
    <!-- 图标或色点 -->
    <span v-if="$slots.icon" class="shrink-0 [&_svg]:h-4 [&_svg]:w-4">
      <slot name="icon" />
    </span>
    <span
      v-else-if="color"
      class="h-2.5 w-2.5 shrink-0 rounded-full"
      :style="{ backgroundColor: color }"
    />

    <span class="min-w-0 flex-1">
      <span class="block truncate font-medium">{{ label }}</span>
      <span v-if="description" class="block truncate text-xs text-muted-foreground">{{ description }}</span>
    </span>

    <span
      v-if="count !== undefined"
      class="readout shrink-0 text-xs"
      :class="active ? 'text-primary' : 'text-dim'"
    >{{ count }}</span>

    <!-- 尾部操作(⋯ 菜单等,悬停显现) -->
    <span
      v-if="$slots.trailing"
      class="shrink-0 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100"
      @click.stop
    >
      <slot name="trailing" />
    </span>
  </button>
</template>
