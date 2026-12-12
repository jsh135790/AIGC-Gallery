import { ref, watch } from 'vue'
import { hexToHslString, contrastForeground } from '@/lib/colors'

/**
 * 自定义主题强调色。默认(null)= 墨色:沿用 index.css 的 --primary(浅色墨黑 / 深色近白),
 * --ring 回落 Folio 焦点蓝。用户选色后,把 --primary / --ring / --primary-foreground
 * 写到 :root 内联样式覆盖。
 * 内联样式作用于 documentElement,同时覆盖浅色与深色主题。
 */
const STORAGE_KEY = 'accent-color'

/**
 * 预设强调色。null = 墨色默认。琥珀是旧版默认色,降为普通预设保留,
 * 想要旧观感的用户点一下就回来(旧存储里的 null 现在解析为墨色)。
 */
export const ACCENT_PRESETS: { name: string; hex: string | null }[] = [
  { name: 'ink', hex: null },
  { name: 'amber', hex: '#ffb000' },
  { name: 'orange', hex: '#f97316' },
  { name: 'rose', hex: '#f43f5e' },
  { name: 'pink', hex: '#ec4899' },
  { name: 'violet', hex: '#8b5cf6' },
  { name: 'indigo', hex: '#6366f1' },
  { name: 'blue', hex: '#3b82f6' },
  { name: 'cyan', hex: '#06b6d4' },
  { name: 'emerald', hex: '#22c55e' },
]

function getInitial(): string | null {
  const stored = localStorage.getItem(STORAGE_KEY)
  return stored && stored.trim() ? stored : null
}

const accentColor = ref<string | null>(getInitial())

function apply(hex: string | null) {
  const root = document.documentElement
  if (!hex) {
    root.style.removeProperty('--primary')
    root.style.removeProperty('--ring')
    root.style.removeProperty('--primary-foreground')
    return
  }
  const hsl = hexToHslString(hex)
  root.style.setProperty('--primary', hsl)
  root.style.setProperty('--ring', hsl)
  root.style.setProperty('--primary-foreground', contrastForeground(hex))
}

// 启动即应用(在模块加载时执行一次)
apply(accentColor.value)

watch(accentColor, (val) => {
  if (val) localStorage.setItem(STORAGE_KEY, val)
  else localStorage.removeItem(STORAGE_KEY)
  apply(val)
})

export function useAccentColor() {
  return {
    accentColor,
    setAccent(hex: string | null) {
      accentColor.value = hex
    },
  }
}
