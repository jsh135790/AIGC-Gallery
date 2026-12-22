import { CanvasGoneError, useCanvasStore, type CanvasItem } from '@/stores/canvasStore'
import { librarySession } from '@/lib/library/runtime'
import type { Point } from '@/lib/canvas/geometry'
import { libraryErrorKey, requireLibraryChoice } from './useLibraryAccess'
import { useI18n } from './useI18n'
import { useToast } from './useToast'

/** 画布写入失败时给用户看的那句话:别处删了这张画布、库不可写,其余一律「画布保存失败」 */
export function canvasErrorKey(error: unknown) {
  if (error instanceof CanvasGoneError) return 'canvas.goneElsewhere'
  return libraryErrorKey(error) ?? 'canvas.saveFailed'
}

/*
 * 「添加到画布」:写进当前画布(没有就新建一张),toast 报数量,不跳页。
 * 图库多选栏、详情面板、画师编辑弹窗和画布页的素材栏共用。
 *
 * 没进过画布页时画布 store 还没载入,「当前画布」是空的 —— 直接加会每次新建一张,所以先载入。
 * 载入是异步的,ensureWritable 必须排在它前面:文件夹授权只能在点击的同步路径上请求。
 */
export function useAddToCanvas() {
  const store = useCanvasStore()
  const { t } = useI18n()
  const toast = useToast()

  async function addToCanvas(items: CanvasItem[], at?: Point) {
    if (!items.length || !requireLibraryChoice()) return
    try {
      await librarySession.ensureWritable()
      if (!store.loaded) await store.loadAll()
      const result = await store.addToCanvas(items, { untitledName: t('canvas.untitled'), at })
      if (!result.added) toast.info(t('canvas.allOnCanvas', { name: result.canvas.name }))
      else if (result.skipped) toast.success(t('canvas.addedPartly', { added: result.added, skipped: result.skipped }))
      else toast.success(t('canvas.addedTo', { name: result.canvas.name, count: result.added }))
    } catch (error) {
      toast.error(t(canvasErrorKey(error)))
    }
  }

  return { addToCanvas }
}
