import type { CanvasItem } from '@/stores/canvasStore'

/*
 * 素材栏拖到画布板上用的数据类型。自定义 MIME:系统文件、站内其它拖拽(配方输入排序)都不会被认成它;
 * App.vue 的全局兜底只拦带 Files 的拖放,这个不受影响。
 */
export const CANVAS_ITEM_MIME = 'application/x-aigc-canvas-item'

export function setCanvasDrag(event: DragEvent, items: CanvasItem[]) {
  if (!event.dataTransfer) return
  event.dataTransfer.setData(CANVAS_ITEM_MIME, JSON.stringify(items))
  event.dataTransfer.effectAllowed = 'copy'
}
