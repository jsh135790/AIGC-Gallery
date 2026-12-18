<script setup lang="ts">
import { useToast, toastsLifted } from '@/composables/useToast'
import { X, CheckCircle, AlertCircle, AlertTriangle, Info } from 'lucide-vue-next'

const { toasts, removeToast } = useToast()

const iconMap = {
  success: CheckCircle,
  error: AlertCircle,
  warning: AlertTriangle,
  info: Info,
}

/*
 * 语义色只走图标,不铺色纱也不染边框;底色是 .panel-float 的实底 popover + 发丝线 + 落影。
 */
const colorMap = {
  success: 'text-success',
  error: 'text-destructive',
  warning: 'text-warning',
  info: 'text-info',
}
</script>

<template>
  <Teleport to="body">
    <!-- 页面底部有浮动条时抬到 bottom-20(见 liftToastsWhile),否则同在 bottom-4 会压住条上的按钮 -->
    <div class="fixed right-4 z-[200] flex flex-col gap-2 max-w-sm transition-[bottom] duration-300 ease-[var(--ease-out-expo)]" :class="toastsLifted ? 'bottom-20' : 'bottom-4'">
      <TransitionGroup name="slide-up">
        <div
          v-for="toast in toasts"
          :key="toast.id"
          class="panel-float flex items-center gap-3 rounded-xl px-4 py-3"
          :class="colorMap[toast.type]"
        >
          <component :is="iconMap[toast.type]" class="h-4 w-4 shrink-0" />
          <span class="text-sm flex-1 text-foreground">{{ toast.message }}</span>
          <button
            class="shrink-0 rounded-full p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            @click="removeToast(toast.id)"
          >
            <X class="h-3.5 w-3.5" />
          </button>
        </div>
      </TransitionGroup>
    </div>
  </Teleport>
</template>
