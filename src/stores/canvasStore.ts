import { defineStore } from 'pinia'
import { computed, ref, shallowRef, watch } from 'vue'
import { db, stripProxy } from '@/lib/db'
import { libraryCoordinator } from '@/lib/storage/coordination'
import { librarySession } from '@/lib/library/runtime'
import { onCanvasesRewritten } from '@/lib/canvas/references'
import { cascade, removeNodes, withResults, isRecipe } from '@/lib/canvas/graph'
import { diffNodes, revertInDb, revertPatches, type NodePatch, type RowExists } from '@/lib/canvas/history'
import type { Point, Viewport } from '@/lib/canvas/geometry'
import { IMAGE_NODE_MAX_H, NODE_SIZES } from '@/lib/canvas/layout'
import type { Canvas, CanvasNode } from '@/types'

/*
 * 画布 store。写法照 artistStore 的 userWrite,但**不从内存整行覆盖**:
 *
 * 别的标签页的普通写入不会刷新本页内存(coordination.ts 只在恢复时换纪元),
 * 整行 put 内存里那份会抹掉那边刚加的节点。所以每次改动是一个纯函数 mutate:
 * 先作用在内存上让界面立刻更新,再在写锁里**重新读出这一行**、对读出的行再套一次、写回,
 * 最后把写进去的结果当成新的基准。
 *
 * 内存里的行 = 基准(上次确认在库里的样子)依次套上还没落库的 mutate。
 * 某个 mutate 写失败只把它自己摘掉,排在后面、还在路上的改动不受影响 ——
 * 比「失败就还原快照」稳:快照会把失败之后才发起的那次拖动一起抹掉。
 */

export type CanvasMutation = (canvas: Canvas) => Canvas

/** 本机状态,不进行、不进 SETTING_KEYS(见 CLAUDE.md 的 Update check 一节为什么) */
const VIEWPORT_KEY = 'aigc-gallery:canvas-viewport'
const LAST_KEY = 'aigc-gallery:canvas-last'

/** 画布行在别处被删了(另一个标签页) */
export class CanvasGoneError extends Error {
  constructor() { super('canvas-gone'); this.name = 'CanvasGoneError' }
}

export interface StoredViewport extends Viewport {
  /** 视口中心的世界坐标。别的页面「添加到画布」时放在这附近,那时拿不到画布区域的大小 */
  cx: number
  cy: number
}

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key)
    return raw ? JSON.parse(raw) as T : fallback
  } catch { return fallback }
}
function writeJson(key: string, value: unknown) {
  try { localStorage.setItem(key, JSON.stringify(value)) } catch { /* 存不下就只在本次会话里记着 */ }
}
function removeKey(key: string) {
  try { localStorage.removeItem(key) } catch { /* 同上 */ }
}

/** 用户发起的写入:文件夹模式下可能当场弹授权,所以 ensureWritable 必须是同步路径上的第一个调用 */
function userWrite<T>(operation: () => Promise<T>): Promise<T> {
  return librarySession.ensureWritable().then(() => libraryCoordinator.write(operation))
}

export type CanvasItem = { kind: 'artist'; id: number } | { kind: 'image'; id: number }

/**
 * 换库时清掉按画布 id 记的本机状态。由 useLibraryAccess 的统一钩子调用:
 * 这一页没建过画布 store(比如一直在工具箱)时,store 里的 watch 不存在,键会留着指向新库里的另一张画布。
 */
export function forgetCanvasLocalState() {
  removeKey(VIEWPORT_KEY)
  removeKey(LAST_KEY)
}

export const useCanvasStore = defineStore('canvas', () => {
  const canvases = ref<Canvas[]>([])
  const currentId = ref<number | null>(readJson<number | null>(LAST_KEY, null))
  const isLoading = ref(false)
  const loaded = ref(false)
  const viewports = ref<Record<string, StoredViewport>>(readJson(VIEWPORT_KEY, {}))

  const bases = new Map<number, Canvas>()
  const pending = new Map<number, { mutate: CanvasMutation }[]>()
  /** 每张画布最近排进写锁的那次写入(写锁先来先写,等它就等于等完全部) */
  const lastWrite = new Map<number, Promise<unknown>>()

  /*
   * 撤销 / 重做:只记当前画布、只在内存里。每一步是一组逐节点补丁(lib/canvas/history.ts),
   * 切画布、换库、画布被删时清空 —— 提问时就是这么跟用户说的,也省得跨画布的补丁对不上号。
   */
  const HISTORY_LIMIT = 100
  const undoStack = shallowRef<NodePatch[][]>([])
  const redoStack = shallowRef<NodePatch[][]>([])
  const canUndo = computed(() => undoStack.value.length > 0)
  const canRedo = computed(() => redoStack.value.length > 0)
  function clearHistory() {
    undoStack.value = []
    redoStack.value = []
  }
  /** 别的画布上的改动(比如切走以后才导入完的结果图)不记:撤销栈只属于眼前这张 */
  function record(id: number, patches: NodePatch[]) {
    if (!patches.length || id !== currentId.value) return
    undoStack.value = [...undoStack.value.slice(-(HISTORY_LIMIT - 1)), patches]
    redoStack.value = []
  }

  const sortedCanvases = computed(() => [...canvases.value].sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()))
  const current = computed(() => canvases.value.find(canvas => canvas.id === currentId.value) ?? null)

  watch(currentId, id => {
    if (id === null) removeKey(LAST_KEY)
    else writeJson(LAST_KEY, id)
  })
  // 同步清:切画布后紧接着的那次写入要记到新画布的栈里
  watch(currentId, clearHistory, { flush: 'sync' })

  /** 基准 + 未落库的改动 → 内存里显示的那份 */
  function recompute(id: number) {
    const base = bases.get(id)
    const index = canvases.value.findIndex(canvas => canvas.id === id)
    if (!base) {
      if (index >= 0) canvases.value.splice(index, 1)
      return
    }
    let row = base
    for (const entry of pending.get(id) ?? []) {
      try { row = entry.mutate(row) } catch (error) { console.warn('[Canvas] mutation failed on replay:', error) }
    }
    if (index >= 0) canvases.value[index] = row
    else canvases.value.push(row)
  }

  function adopt(rows: Canvas[]) {
    bases.clear()
    pending.clear()
    clearHistory()
    for (const row of rows) bases.set(row.id!, row)
    canvases.value = rows
    if (currentId.value !== null && !bases.has(currentId.value)) currentId.value = null
    if (currentId.value === null && rows.length) currentId.value = sortedCanvases.value[0].id!
  }

  function loadAll() {
    isLoading.value = true
    return libraryCoordinator.write(() => db.canvases.toArray())
      .then(rows => { adopt(rows); loaded.value = true })
      .finally(() => { isLoading.value = false })
  }

  // 删图 / 删画师时同一事务里改写成了墓碑:换掉基准,未落库的改动照常叠在上面
  onCanvasesRewritten(rows => {
    for (const row of rows) {
      if (!bases.has(row.id!)) continue
      bases.set(row.id!, row)
      recompute(row.id!)
    }
  })

  /*
   * 换了库:行 id 指向的已经是另一张画布。上次打开的画布与各画布的视口都按 id 记,一并作废。
   * 载入过的就重新载入。
   */
  watch(librarySession.generation, () => {
    currentId.value = null
    viewports.value = {}
    if (!loaded.value) return
    void loadAll().catch(error => console.error('[Canvas] Reload after library change failed:', error))
  })

  /**
   * 改一张画布。mutate 必须是纯函数:它会被套在内存那份上,也会被套在锁里重新读出的那一行上,
   * 两边可能不一样(别的标签页刚改过),之后还可能被重放。新节点的 id 要在外面生成好再传进去。
   * 在用户手势里调用,文件夹授权请求才弹得出来。
   * 默认记进撤销栈:补丁取「锁里读出的行」与「写进去的行」之差,只含这一次改动。
   */
  function commit(id: number, mutate: CanvasMutation, options: { history?: boolean } = {}): Promise<Canvas> {
    return enqueue(id, mutate, async () => {
      const row = await db.canvases.get(id)
      if (!row) throw new CanvasGoneError()
      const next = stripProxy({ ...mutate(row), id, updatedAt: new Date() })
      await db.canvases.put(next)
      if (options.history !== false) record(id, diffNodes(row.nodes, next.nodes))
      return next
    })
  }

  /** 内存先套上 mutate,再在写锁里执行 write;成功后写进去的那行成为新基准,失败只摘掉自己 */
  function enqueue(id: number, mutate: CanvasMutation, write: () => Promise<Canvas>): Promise<Canvas> {
    const entry = { mutate }
    const queue = pending.get(id) ?? []
    queue.push(entry)
    pending.set(id, queue)
    recompute(id)

    const written = userWrite(write).then(row => {
      bases.set(id, row)
      return row
    }, error => {
      if (error instanceof CanvasGoneError) {
        bases.delete(id)
        if (currentId.value === id) clearHistory()
      }
      throw error
    }).finally(() => {
      const list = pending.get(id) ?? []
      const at = list.indexOf(entry)
      if (at >= 0) list.splice(at, 1)
      if (!list.length) pending.delete(id)
      recompute(id)
      if (!bases.has(id) && currentId.value === id) currentId.value = sortedCanvases.value[0]?.id ?? null
    })
    lastWrite.set(id, written)
    return written
  }

  /**
   * 撤销(或重做)当前画布的上一步。界面先按内存里的存在性立刻退回;落库时在同一个事务里
   * 按库里的画师 / 图片判断能不能恢复(别的标签页可能刚删了那张图),跳过的数目以库里那次为准。
   * 写失败(比如文件夹没连上)时这一步放回栈里,下次还能撤。
   */
  async function step(direction: 'undo' | 'redo', exists: RowExists): Promise<{ skipped: number } | null> {
    const id = currentId.value
    if (id === null) return null
    // 还有没落库的改动(比如文件夹写回正占着锁)就先等:改动落库时才进栈,不等会撤到更早的那一步
    while (pending.get(id)?.length) {
      const last = lastWrite.get(id)
      if (!last) break
      await last.catch(() => {})
    }
    const from = direction === 'undo' ? undoStack : redoStack
    const to = direction === 'undo' ? redoStack : undoStack
    if (currentId.value !== id || !from.value.length) return null
    const patches = from.value[from.value.length - 1]
    from.value = from.value.slice(0, -1)
    let skipped = 0
    try {
      await enqueue(id, canvas => ({ ...canvas, nodes: revertPatches(canvas.nodes, patches, exists).nodes }), async () => {
        const result = await revertInDb(db, id, patches)
        if (!result) throw new CanvasGoneError()
        skipped = result.skipped
        if (result.inverse.length && currentId.value === id) to.value = [...to.value, result.inverse]
        return result.row
      })
    } catch (error) {
      if (!(error instanceof CanvasGoneError) && currentId.value === id) from.value = [...from.value, patches]
      throw error
    }
    return { skipped }
  }
  const undo = (exists: RowExists) => step('undo', exists)
  const redo = (exists: RowExists) => step('redo', exists)

  /** 只改节点列表的 commit */
  function commitNodes(id: number, mutate: (nodes: CanvasNode[]) => CanvasNode[], options?: { history?: boolean }) {
    return commit(id, canvas => ({ ...canvas, nodes: mutate(canvas.nodes) }), options)
  }

  /** 新建画布。重名时补序号(「未命名画布 2」),切换列表里才分得清 */
  function createCanvas(base: string): Promise<Canvas> {
    const taken = new Set(canvases.value.map(canvas => canvas.name))
    let name = base
    for (let n = 2; taken.has(name); n++) name = `${base} ${n}`
    return userWrite(async () => {
      const now = new Date()
      const row: Canvas = { name, nodes: [], createdAt: now, updatedAt: now }
      const id = await db.canvases.add(row) as number
      return { ...row, id }
    }).then(row => {
      bases.set(row.id!, row)
      recompute(row.id!)
      currentId.value = row.id!
      return row
    })
  }

  function renameCanvas(id: number, name: string) {
    return commit(id, canvas => ({ ...canvas, name }))
  }

  /** 只删画布这一行。节点引用的画师与图片永远不动 */
  function deleteCanvas(id: number) {
    return userWrite(() => db.canvases.delete(id)).then(() => {
      bases.delete(id)
      pending.delete(id)
      recompute(id)
      if (currentId.value === id) clearHistory()
      const views = { ...viewports.value }
      delete views[id]
      viewports.value = views
      writeJson(VIEWPORT_KEY, views)
      if (currentId.value === id) currentId.value = sortedCanvases.value[0]?.id ?? null
    })
  }

  function select(id: number) {
    if (bases.has(id)) currentId.value = id
  }

  function viewportOf(id: number): StoredViewport | null {
    return viewports.value[id] ?? null
  }

  /** 视口只进 localStorage:每次滚动都写行会让文件夹写回跟着跑 */
  function saveViewport(id: number, viewport: StoredViewport) {
    viewports.value = { ...viewports.value, [id]: viewport }
    writeJson(VIEWPORT_KEY, viewports.value)
  }

  /**
   * 把画师 / 图片加到当前画布(没有就新建一张),放在上次视口中心附近错开排列。
   * 已经在这张画布上的跳过。返回实际加了几个、跳过几个,调用方据此提示。
   */
  async function addToCanvas(items: CanvasItem[], options: { untitledName: string; at?: Point }) {
    // 记住的那张不在了(换库、别处删了)时落到最近改过的那张,真的一张都没有才新建
    const canvas = current.value ?? sortedCanvases.value[0] ?? await createCanvas(options.untitledName)
    if (currentId.value !== canvas.id) currentId.value = canvas.id!
    const id = canvas.id!
    const view = viewportOf(id)
    const origin = options.at ?? { x: (view?.cx ?? 0) - 100, y: (view?.cy ?? 0) - 100 }
    const has = (nodes: CanvasNode[], item: CanvasItem) => nodes.some(node => item.kind === 'artist'
      ? node.kind === 'artist' && node.artistId === item.id
      : node.kind === 'image' && node.imageId === item.id)
    // 提示按用户此刻看到的那份算;mutate 本身会被重放多次,不能在里面计数
    const skipped = items.filter(item => has(canvas.nodes, item)).length
    // 节点 id 在 mutate 外生成:mutate 会套两遍(内存、库),里面生成的话两边 id 不一样
    const nodeIds = items.map(() => crypto.randomUUID())
    const written = await commit(id, row => {
      const nodes = [...row.nodes]
      let slot = 0
      for (const [index, item] of items.entries()) {
        if (has(nodes, item)) continue
        // 图片节点按最高的算,否则竖图多了上下两行会叠住
        const size = item.kind === 'image' ? { w: NODE_SIZES.image.w, h: IMAGE_NODE_MAX_H } : NODE_SIZES[item.kind]
        // 一行四个,按节点类型的宽高错开,不叠在一起
        // 同一处连点几次「添加到画布中心」:左上角撞上已有节点就斜着错开,不整个盖住
        const { x, y } = cascade(nodes, {
          x: origin.x + (slot % 4) * (size.w + 32),
          y: origin.y + Math.floor(slot / 4) * (size.h + 32),
        })
        slot++
        nodes.push(item.kind === 'artist'
          ? { id: nodeIds[index], x, y, kind: 'artist', artistId: item.id }
          : { id: nodeIds[index], x, y, kind: 'image', imageId: item.id })
      }
      return { ...row, nodes }
    })
    return { added: items.length - skipped, skipped, canvas: written }
  }

  /**
   * 结果图挂到配方下:已在图库里的行(新导入的与「早就在库里」的)都变成图片节点,
   * 已经在画布上的直接连上,新的排在配方右侧。
   * 画布 id 由调用方在放下文件那一刻记下:导入要等哈希和缩略图,这期间用户可能已经切到别的画布。
   */
  function attachResults(canvasId: number, recipeNodeId: string, imageIds: number[]) {
    const nodeIds = imageIds.map(() => crypto.randomUUID())
    return commitNodes(canvasId, nodes => {
      const recipe = nodes.find(node => node.id === recipeNodeId)
      if (!recipe || !isRecipe(recipe)) return nodes
      const next = [...nodes]
      const resultIds: string[] = []
      let slot = recipe.results.length
      for (const [index, imageId] of imageIds.entries()) {
        const existing = next.find(node => node.kind === 'image' && node.imageId === imageId)
        if (existing) { resultIds.push(existing.id); continue }
        // 竖着排一列(满四张换一列):横排的话,连到第二张的线要从第一张底下穿过去
        const node: CanvasNode = {
          id: nodeIds[index], kind: 'image', imageId,
          x: recipe.x + NODE_SIZES.recipe.w + 80 + Math.floor(slot / 4) * (NODE_SIZES.image.w + 40),
          y: recipe.y + (slot % 4) * (IMAGE_NODE_MAX_H + 24),
        }
        slot++
        next.push(node)
        resultIds.push(node.id)
      }
      return next.map(node => node.id === recipe.id ? withResults(recipe, resultIds) : node)
    })
  }

  /** 没有配方时(拖文件到画布空白处):新图片节点放在放下的位置附近。画布 id 同上,由调用方记下 */
  function placeImages(canvasId: number, imageIds: number[], at: Point) {
    const nodeIds = imageIds.map(() => crypto.randomUUID())
    return commitNodes(canvasId, nodes => {
      const next = [...nodes]
      let slot = 0
      for (const [index, imageId] of imageIds.entries()) {
        if (next.some(node => node.kind === 'image' && node.imageId === imageId)) continue
        next.push({
          id: nodeIds[index], kind: 'image', imageId,
          x: at.x + (slot % 4) * (NODE_SIZES.image.w + 30),
          y: at.y + Math.floor(slot / 4) * (IMAGE_NODE_MAX_H + 30),
        })
        slot++
      }
      return next
    })
  }

  /** 从画布移除节点,同时清掉配方里对它们的引用。永远不删图库或画师库里的行 */
  function removeFromCanvas(canvasId: number, ids: string[]) {
    const set = new Set(ids)
    return commitNodes(canvasId, nodes => removeNodes(nodes, set))
  }

  return {
    canvases, sortedCanvases, current, currentId, isLoading, loaded,
    loadAll, commit, commitNodes, createCanvas, renameCanvas, deleteCanvas, select,
    canUndo, canRedo, undo, redo,
    viewportOf, saveViewport, addToCanvas, attachResults, placeImages, removeFromCanvas,
  }
})
