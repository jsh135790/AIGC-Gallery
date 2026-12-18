import { stripProxy, type LibraryDatabase } from '@/lib/db'
import type { Canvas, CanvasNode } from '@/types'
import { isRecipe } from './graph'

/*
 * 撤销 / 重做。记的不是整份画布快照,而是逐节点的补丁:这次改动前后每个节点长什么样。
 *
 * 回退一个补丁只在「当前节点仍是补丁的目标态」时进行,否则跳过 —— 别的标签页改过它、
 * 或者库里删图把它改写成了墓碑,都会让当前态对不上。整份快照覆盖会抹掉别人的改动,
 * 更糟的是会把墓碑改回一个 id 引用,而那个 id 将来可能被另一张图复用。
 */

export interface NodePatch {
  id: string
  /** 改动前的节点;没有 = 这次新增的 */
  before?: CanvasNode
  /** 改动后的节点;没有 = 这次移除的 */
  after?: CanvasNode
  /** 节点在改动前数组里的位置(新增的取改动后的位置),恢复被移除的节点时插回这里 */
  index: number
}

/** 只用于 JSON 形状的节点:与键顺序无关的深比较(展开写法会改变键的顺序) */
export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Array.isArray(a)) {
    const list = b as unknown[]
    return a.length === list.length && a.every((item, index) => sameValue(item, list[index]))
  }
  const left = a as Record<string, unknown>
  const right = b as Record<string, unknown>
  const keys = Object.keys(left).filter(key => left[key] !== undefined)
  const other = Object.keys(right).filter(key => right[key] !== undefined)
  return keys.length === other.length && keys.every(key => sameValue(left[key], right[key]))
}

/** 两份节点列表之间的补丁。只看节点内容,不看数组顺序(置顶只改顺序,不算一步) */
export function diffNodes(before: CanvasNode[], after: CanvasNode[]): NodePatch[] {
  const next = new Map(after.map(node => [node.id, node]))
  const prev = new Set(before.map(node => node.id))
  const patches: NodePatch[] = []
  before.forEach((node, index) => {
    const changed = next.get(node.id)
    if (!changed) patches.push({ id: node.id, before: node, index })
    else if (!sameValue(node, changed)) patches.push({ id: node.id, before: node, after: changed, index })
  })
  after.forEach((node, index) => {
    if (!prev.has(node.id)) patches.push({ id: node.id, after: node, index })
  })
  return patches
}

export type RowExists = (kind: 'artist' | 'image', id: number) => boolean

/**
 * 把节点列表从补丁的「改动后」退回「改动前」。
 * - 当前已经是改动前的样子:不用动;
 * - 当前是改动后的样子:退回;
 * - 都不是(别处改过):跳过,计入 skipped;
 * - 要恢复的画师 / 图片节点,它引用的行已经不在了:跳过,并清掉配方里对它的引用。
 */
export function revertPatches(nodes: CanvasNode[], patches: NodePatch[], exists: RowExists) {
  let list = [...nodes]
  let skipped = 0
  const dropped = new Set<string>()
  const touched = new Set<string>()
  // 按原位置从前往后插回,插入位置才对得上
  for (const patch of [...patches].sort((a, b) => a.index - b.index)) {
    const at = list.findIndex(node => node.id === patch.id)
    const current = at >= 0 ? list[at] : undefined
    if (sameValue(current, patch.before)) continue
    if (!sameValue(current, patch.after)) { skipped++; continue }
    const target = patch.before
    if (target && !refersToLiveRow(target, exists)) {
      skipped++
      dropped.add(target.id)
      continue
    }
    touched.add(patch.id)
    if (!target) list.splice(at, 1)
    else if (at >= 0) list[at] = target
    else list.splice(Math.min(patch.index, list.length), 0, target)
  }
  // 退回来的配方可能还指着没能恢复(或已被移除)的节点
  const present = new Set(list.map(node => node.id))
  list = list.map(node => {
    if (!isRecipe(node) || (!touched.has(node.id) && !dropped.size)) return node
    const inputs = node.inputs.filter(input => present.has(input.nodeId))
    const results = node.results.filter(id => present.has(id))
    return inputs.length === node.inputs.length && results.length === node.results.length ? node : { ...node, inputs, results }
  })
  return { nodes: list, skipped }
}

function refersToLiveRow(node: CanvasNode, exists: RowExists) {
  if (node.kind === 'artist') return exists('artist', node.artistId)
  if (node.kind === 'image') return exists('image', node.imageId)
  return true
}

/**
 * 在库里退回:画布行与它要恢复的画师、图片在**同一个事务**里读。存在性必须以库为准 ——
 * 别的标签页删掉一张已不在画布上的图时不写墓碑,本页内存也不会刷新,拿内存判断会恢复出指向死行的节点。
 * 删图 / 删画师的墓碑事务同样列着这几张表,两者由 IndexedDB 串行。
 * 返回 null 表示画布行已经不在了。
 */
export async function revertInDb(db: LibraryDatabase, canvasId: number, patches: NodePatch[]) {
  return db.transaction('rw', [db.canvases, db.artists, db.aigcImages], async () => {
    const row = await db.canvases.get(canvasId)
    if (!row) return null
    const artistIds = new Set<number>()
    const imageIds = new Set<number>()
    for (const patch of patches) {
      if (patch.before?.kind === 'artist') artistIds.add(patch.before.artistId)
      if (patch.before?.kind === 'image') imageIds.add(patch.before.imageId)
    }
    const artists = await db.artists.bulkGet([...artistIds])
    const images = await db.aigcImages.bulkGet([...imageIds])
    const liveArtists = new Set(artists.flatMap(item => item?.id != null ? [item.id] : []))
    const liveImages = new Set(images.flatMap(item => item?.id != null ? [item.id] : []))
    const result = revertPatches(row.nodes, patches, (kind, id) => (kind === 'artist' ? liveArtists : liveImages).has(id))
    const next: Canvas = stripProxy({ ...row, nodes: result.nodes, id: canvasId, updatedAt: new Date() })
    await db.canvases.put(next)
    return { row: next, skipped: result.skipped, inverse: diffNodes(row.nodes, result.nodes) }
  })
}
