import type { LibraryDatabase } from '@/lib/db'
import type { Canvas } from '@/types'
import { tombstoneNodes } from './graph'

/*
 * 删画师 / 删图时把画布上的引用改成墓碑。必须在删行的**同一个事务**里做(事务要列上 db.canvases):
 * id 复用发生在别的浏览器或从文件夹重建之后 —— 新工作副本从「现存最大 id + 1」重新计数,
 * 那时再挂到 generation 上事后清理已经来不及,旧 id 的节点已经指向了下一张新图。
 */
export async function tombstoneReferences(db: LibraryDatabase, was: 'artist' | 'image', labels: Map<number, string>): Promise<Canvas[]> {
  if (!labels.size) return []
  const changed: Canvas[] = []
  for (const canvas of await db.canvases.toArray()) {
    const nodes = tombstoneNodes(canvas.nodes, was, labels)
    // 不动 updatedAt:画布本身没被编辑,画布列表的排序不该因为别处删了图而变
    if (nodes) changed.push({ ...canvas, nodes })
  }
  if (changed.length) await db.canvases.bulkPut(changed)
  return changed
}

/*
 * 改写提交后通知画布 store 换掉内存里的那几行。用事件而不是让图库 store 直接引用画布 store:
 * 画布 store 要调图库 store 导入结果图,互相引用会绕成环。
 */
type Listener = (rows: Canvas[]) => void
const listeners = new Set<Listener>()

export function onCanvasesRewritten(listener: Listener) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function notifyCanvasesRewritten(rows: Canvas[]) {
  if (!rows.length) return
  for (const listener of listeners) listener(rows)
}
