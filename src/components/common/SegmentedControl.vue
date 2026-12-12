<script setup lang="ts" generic="T extends string">
import type { Component } from 'vue'

/*
 * 分段切换。查看器的「单图 / 全库」和清除工具的三档预设原来各手写一份,
 * 都用 10px 的 .micro —— 那是给拉丁大写标签的,主操作用它太小。这里统一 text-xs、h-8 总高,
 * 放进 AppShell 标题栏也和栏里其余 h-8 按钮齐平。
 */
defineProps<{
  modelValue: T
  options: ReadonlyArray<{ value: T; label: string; icon?: Component }>
  disabled?: boolean
  ariaLabel?: string
  /**
   * 撑满父宽。各段用 flex-auto 而不是等分:窄设置栏里「Hide prompts」比「Custom」宽一倍,
   * 等分会把长的那段挤溢出。
   */
  stretch?: boolean
}>()

const emit = defineEmits<{
  'update:modelValue': [value: T]
}>()
</script>

<template>
  <div
    role="group"
    :aria-label="ariaLabel"
    class="shrink-0 rounded-full bg-muted p-0.5"
    :class="stretch ? 'flex w-full' : 'inline-flex w-fit'"
  >
    <button
      v-for="option in options"
      :key="option.value"
      type="button"
      class="flex h-7 items-center justify-center gap-1.5 rounded-full px-3 text-xs whitespace-nowrap transition-colors disabled:pointer-events-none disabled:opacity-45"
      :class="[
        option.value === modelValue ? 'bg-thumb font-medium text-foreground shadow-thumb' : 'text-muted-foreground hover:text-foreground',
        stretch && 'flex-auto',
      ]"
      :aria-pressed="option.value === modelValue"
      :disabled="disabled"
      @click="emit('update:modelValue', option.value)"
    >
      <component :is="option.icon" v-if="option.icon" class="h-3.5 w-3.5" />
      {{ option.label }}
    </button>
  </div>
</template>
