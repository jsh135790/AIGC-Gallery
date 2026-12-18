import { onUnmounted, ref, watch, type WatchSource } from 'vue'
import { getOriginal, getThumbnail } from '@/lib/library/runtime'

/**
 * 按内容哈希取媒体的 blob URL:哈希变了换新的,组件卸载时回收。
 *
 * 'original' 取不到原图时(文件夹模式还没连接)退回缩略图,`isFallback` 告诉调用方
 * 现在显示的是缩略图。取是异步的,期间哈希可能又变了,用 token 丢弃过期结果,
 * 否则快速切图时旧图会盖掉新图,旧 URL 也没人回收。
 */
export function useMediaUrl(hash: WatchSource<string | undefined>, kind: 'thumb' | 'original' = 'thumb') {
  const url = ref('')
  const isFallback = ref(false)
  let token = 0

  const revoke = () => {
    if (url.value) URL.revokeObjectURL(url.value)
    url.value = ''
  }

  async function load(next: string): Promise<{ blob?: Blob; fallback: boolean }> {
    if (kind === 'thumb') return { blob: await getThumbnail(next), fallback: false }
    try {
      return { blob: await getOriginal(next), fallback: false }
    } catch {
      return { blob: await getThumbnail(next), fallback: true }
    }
  }

  watch(hash, async next => {
    const current = ++token
    revoke()
    isFallback.value = false
    if (!next) return
    let result: { blob?: Blob; fallback: boolean } = { fallback: false }
    try { result = await load(next) } catch { /* 媒体行缺失:显示占位 */ }
    if (current !== token) return
    if (result.blob) url.value = URL.createObjectURL(result.blob)
    isFallback.value = result.fallback
  }, { immediate: true })

  onUnmounted(() => {
    token++
    revoke()
  })

  return { url, isFallback }
}
