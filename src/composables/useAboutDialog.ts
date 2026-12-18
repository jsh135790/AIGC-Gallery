import { ref } from 'vue'

/**
 * 从别处(图库页的迁移建议条等)打开「关于」弹窗并落到指定 tab。
 * AppHeader 持有弹窗本身,这里只递一个请求;n 让同一个 tab 连续请求两次也能触发。
 */
export type AboutTab = 'settings' | 'storage' | 'author'
const request = ref<{ tab: AboutTab; n: number } | null>(null)
let counter = 0

export function openAboutAt(tab: AboutTab) {
  request.value = { tab, n: ++counter }
}

export function useAboutRequest() {
  return request
}
