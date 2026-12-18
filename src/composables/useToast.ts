import { computed, onScopeDispose, ref, watch } from 'vue'

export interface Toast {
  id: number
  message: string
  type: 'success' | 'error' | 'warning' | 'info'
  duration: number
}

const toasts = ref<Toast[]>([])
let nextId = 0

/*
 * 页面底部有浮动条(画布工具条、图库多选条)时 toast 抬高,免得盖住条上的按钮 ——
 * 批量标记后弹的 toast 正好压在「删除」上。计数而不是布尔:离开页面的条和新页面的条会短暂同时在。
 */
const bottomBars = ref(0)
export const toastsLifted = computed(() => bottomBars.value > 0)

/** 在组件 setup 里调用:active 为真期间 toast 让开底部浮动条,组件卸载时自动撤销 */
export function liftToastsWhile(active: () => boolean) {
  let on = false
  const set = (next: boolean) => {
    if (next === on) return
    bottomBars.value += next ? 1 : -1
    on = next
  }
  watch(active, set, { immediate: true })
  onScopeDispose(() => set(false))
}

export function useToast() {
  function addToast(message: string, type: Toast['type'] = 'success', duration = 3000) {
    const id = nextId++
    toasts.value.push({ id, message, type, duration })
    setTimeout(() => {
      removeToast(id)
    }, duration)
  }

  function removeToast(id: number) {
    toasts.value = toasts.value.filter(t => t.id !== id)
  }

  function success(message: string) { addToast(message, 'success') }
  function error(message: string) { addToast(message, 'error') }
  function info(message: string) { addToast(message, 'info') }
  /** 操作成功但有副作用要用户知道(例如隐写只能抹掉),停留久一点 */
  function warning(message: string) { addToast(message, 'warning', 6000) }

  return { toasts, removeToast, success, error, info, warning }
}
