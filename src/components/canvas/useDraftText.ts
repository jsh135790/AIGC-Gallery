import { computed, ref } from 'vue'
import { librarySession } from '@/lib/library/runtime'

/*
 * 画布上可编辑的文字(便签、区域标题、配方标题)。
 *
 * **进入编辑时**(点击 / 聚焦,带用户激活)先 ensureWritable():文件夹模式下授权请求只能在用户手势里弹。
 * 回车或失焦时提交。提交失败**保留草稿**、标成未保存,不回滚输入,等下一次提交 ——
 * 窗口切走导致的失焦没有用户激活,授权弹不出来,回滚会把刚打的字清掉。不做定时防抖写入。
 */
export function useDraftText(read: () => string, save: (text: string) => Promise<unknown>) {
  const editing = ref(false)
  const unsaved = ref(false)
  const draft = ref('')

  const shown = computed(() => editing.value || unsaved.value ? draft.value : read())

  function begin() {
    if (editing.value) return
    // 授权失败也照常进入编辑:字先打着,提交时再报
    void librarySession.ensureWritable().catch(() => {})
    if (!unsaved.value) draft.value = read()
    editing.value = true
  }

  async function finish() {
    if (!editing.value) return
    editing.value = false
    if (!unsaved.value && draft.value === read()) return
    try {
      await save(draft.value)
      unsaved.value = false
    } catch (error) {
      unsaved.value = true
      console.warn('[Canvas] text not saved, keeping the draft:', error)
    }
  }

  /** Esc:放弃这次编辑。已经有未保存的草稿时保留它(那是之前没存上的字) */
  function cancel() {
    if (!unsaved.value) draft.value = read()
    editing.value = false
  }

  return { editing, unsaved, draft, shown, begin, finish, cancel }
}
