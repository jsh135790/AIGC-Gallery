import { ref } from 'vue'
import { useI18n } from './useI18n'
import { useToast } from './useToast'

/*
 * 把一块区域变成图片拖放目标。DropZone、编辑器 / 查看器的工作台、清除工具的列表共用。
 *
 * - 只认 `Files`:站内拖拽不触发高亮,也不被吞。
 * - 进出用计数而不是一个布尔:拖过子元素时父元素会先收到 dragleave 再收到子元素的
 *   dragenter,单靠 dragleave 置 false 会让高亮一路闪。
 * - 空 `type` 一律放过 —— 部分拖拽源(资源管理器搜索结果、某些压缩工具、Windows 上
 *   未注册扩展名)根本不给 MIME。容器判定是解析层用魔数做的,这里只挡明显不是图片的东西;
 *   全被挡掉时必须出声,否则「点击选择能进、拖进来无声消失」最难排查。
 * - `disabled()` 为真时不 preventDefault,dragover 落到 App.vue 的全局兜底,光标显示不可放。
 */
export function useFileDrop(
  onFiles: (files: File[]) => void,
  options: { disabled?: () => boolean } = {},
) {
  const { t } = useI18n()
  const { error } = useToast()
  const isDragOver = ref(false)
  let depth = 0

  const carriesFiles = (event: DragEvent) => event.dataTransfer?.types.includes('Files') ?? false
  const blocked = () => options.disabled?.() ?? false

  function onDragEnter(event: DragEvent) {
    if (!carriesFiles(event) || blocked()) return
    event.preventDefault()
    depth++
    isDragOver.value = true
  }

  function onDragOver(event: DragEvent) {
    if (!carriesFiles(event) || blocked()) return
    event.preventDefault()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
  }

  function onDragLeave(event: DragEvent) {
    if (!carriesFiles(event)) return
    depth = Math.max(0, depth - 1)
    if (depth === 0) isDragOver.value = false
  }

  function onDrop(event: DragEvent) {
    if (!carriesFiles(event)) return
    event.preventDefault()
    depth = 0
    isDragOver.value = false
    if (blocked()) return

    const dropped = Array.from(event.dataTransfer?.files ?? [])
    const files = dropped.filter(file => !file.type || file.type.startsWith('image/'))
    if (files.length) onFiles(files)
    else if (dropped.length) error(t('dropzone.rejected'))
  }

  return {
    isDragOver,
    /** 直接 `v-on="dropHandlers"` 绑到目标元素上 */
    dropHandlers: {
      dragenter: onDragEnter,
      dragover: onDragOver,
      dragleave: onDragLeave,
      drop: onDrop,
    },
  }
}
