import { ref, watch } from 'vue'

const STORAGE_KEY = 'blur-effect-enabled'

function getInitial(): boolean {
  const stored = localStorage.getItem(STORAGE_KEY)
  if (stored !== null) return stored === 'true'
  // 只作用于顶栏和工具栏;Folio 默认平面实底,所以默认关
  return false
}

const blurEnabled = ref(getInitial())

/*
 * 关掉模糊时给 <html> 挂 .no-blur。index.css 里 .no-blur 把 --glass-alpha 翻成 1
 * 并关掉 backdrop-filter。玻璃面只剩顶栏和工具栏(.glass-surface),
 * 侧栏、浮层、Toast 一律实底,不受这个开关影响。
 */
function syncRootClass(val: boolean) {
  document.documentElement.classList.toggle('no-blur', !val)
}

syncRootClass(blurEnabled.value)

watch(blurEnabled, (val) => {
  localStorage.setItem(STORAGE_KEY, String(val))
  syncRootClass(val)
})

export function useBlurEffect() {
  return {
    blurEnabled,
    toggleBlur() {
      blurEnabled.value = !blurEnabled.value
    },
  }
}
