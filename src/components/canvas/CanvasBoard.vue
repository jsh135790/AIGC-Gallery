<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, provide, reactive, ref, watch } from 'vue'
import { useResizeObserver } from '@vueuse/core'
import { useArtistStore } from '@/stores/artistStore'
import { useAigcStore } from '@/stores/aigcStore'
import { useCanvasStore, type CanvasItem } from '@/stores/canvasStore'
import { useI18n } from '@/composables/useI18n'
import { useToast } from '@/composables/useToast'
import { useFileDrop } from '@/composables/useFileDrop'
import { usePrivacyMode } from '@/composables/usePrivacyMode'
import { useAigcSettings } from '@/composables/useAigcSettings'
import { requireLibraryChoice, useLibraryAccess } from '@/composables/useLibraryAccess'
import { canvasErrorKey, useAddToCanvas } from '@/composables/useAddToCanvas'
import { librarySession } from '@/lib/library/runtime'
import { prepareImageImports } from '@/lib/library/import'
import {
  boundsOf, clampZoom, DEFAULT_VIEWPORT, edgeMidpoint, edgePath, fitViewport, gridStep, intersects, nextCompact,
  rectFromPoints, toWorld, visibleWorldRect, zoomAt, type Point, type Rect, type Viewport,
} from '@/lib/canvas/geometry'
import {
  canConnectInput, canConnectResult, cascade, isRecipe, linksOf, paintOrder, raiseToTop, recipeBeside, regionAround,
  regionMembers, withInput, withResults,
} from '@/lib/canvas/graph'
import type { RowExists } from '@/lib/canvas/history'
import { nodeSize, outputPort, PORT_HANDLE_R, recipeInputPort, resultPort, type Size } from '@/lib/canvas/layout'
import type { Canvas, CanvasNode } from '@/types'
import { CANVAS_BOARD, type CanvasEdge, type ConnectMode } from './context'
import { CANVAS_ITEM_MIME } from './drag'
import { TRAVEL_MS, useCamera, useGlide, usePresence, ZOOM_MS } from './useBoardMotion'
import CanvasNodeView from './CanvasNodeView.vue'
import CanvasEdges from './CanvasEdges.vue'

/*
 * 画布板:视口(平移、缩放)、手势(拖节点、连线、框选、拖区域角)、拖入(素材、系统文件)。
 * 手势过程中只改本地的偏移量,松手时提交一次 —— 每一帧都写库会让文件夹写回跟着跑。
 * 镜头缓动、撤销滑回、节点进出在 useBoardMotion.ts;手势一开始前两样立刻让位,滚轮只打断镜头。
 *
 * 空白处(区域内部也算空白)按下:抓手工具拖动 = 平移、Shift+拖 = 框选;选择工具拖动 = 框选,
 * Space / 中键拖 = 临时平移。按下没挪就松开 = 清空选中。拖节点在两种工具下都是移动节点。
 */
export type CanvasTool = 'select' | 'hand'

const props = defineProps<{ canvas: Canvas }>()
const tool = defineModel<CanvasTool>('tool', { required: true })

const store = useCanvasStore()
const artistStore = useArtistStore()
const aigcStore = useAigcStore()
const { t } = useI18n()
const toast = useToast()
const privacy = usePrivacyMode()
const { autoParseTags } = useAigcSettings()
const { addToCanvas } = useAddToCanvas()
const { generation } = useLibraryAccess()

const el = ref<HTMLElement | null>(null)
const fileInput = ref<HTMLInputElement | null>(null)
const width = ref(0)
const height = ref(0)
useResizeObserver(el, entries => {
  const rect = entries[0]?.contentRect
  if (!rect) return
  width.value = rect.width
  height.value = rect.height
})

const viewport = ref<Viewport>({ ...DEFAULT_VIEWPORT })
const camera = useCamera(viewport, width, height)
const { glide, start: startGlide, stop: stopGlide } = useGlide()
const presence = usePresence()
const { enteringNodes, enteringLinks, leaving } = presence
// sync:换画布时视口在 setup 里就定下来了,晚一拍的话低缩放的画布会先画一帧完整内容再收起来
const compact = ref(false)
watch(() => viewport.value.zoom, zoom => { compact.value = nextCompact(compact.value, zoom) }, { immediate: true, flush: 'sync' })
const selection = ref(new Set<string>())
const selectedEdge = ref<string | null>(null)
const editRequest = ref<string | null>(null)
const sizes = reactive(new Map<string, Size>())

const artistsById = computed(() => new Map(artistStore.artists.map(artist => [artist.id!, artist])))
const imagesById = computed(() => new Map(aigcStore.images.map(image => [image.id!, image])))

// ===== 手势的临时状态 =====
const drag = ref<{ ids: Set<string>; dx: number; dy: number } | null>(null)
const resizing = ref<{ id: string; w: number; h: number } | null>(null)
const connecting = ref<{ from: string; mode: ConnectMode } | null>(null)
const connectPointer = ref<Point | null>(null)
const connectTarget = ref<string | null>(null)
const fileTarget = ref<string | null>(null)
const marquee = ref<Rect | null>(null)
const spaceHeld = ref(false)
const panning = ref(false)

const nodes = computed(() => props.canvas.nodes)
const nodesById = computed(() => new Map(nodes.value.map(node => [node.id, node])))

/** 叠上拖动偏移、滑回途中的偏移与调整中的尺寸后、实际画出来的节点 */
const displayNodes = computed(() => nodes.value.map(node => {
  let next = node
  const offset = glide.value?.offsets.get(node.id)
  if (glide.value && offset) next = { ...next, x: next.x + offset.x * glide.value.left, y: next.y + offset.y * glide.value.left }
  if (drag.value?.ids.has(node.id)) next = { ...next, x: next.x + drag.value.dx, y: next.y + drag.value.dy }
  if (resizing.value?.id === node.id && next.kind === 'region') next = { ...next, w: resizing.value.w, h: resizing.value.h }
  return next
}))
const displayById = computed(() => new Map(displayNodes.value.map(node => [node.id, node])))

function sizeOf(node: CanvasNode) {
  return nodeSize(node, sizes.get(node.id))
}
function rectOf(node: CanvasNode): Rect {
  const size = sizeOf(node)
  return { x: node.x, y: node.y, w: size.w, h: size.h }
}

/*
 * 节点变了:新增的淡入、移除的淡出;撤销 / 重做引起的位移再加一段滑动。
 * 放在下面清理尺寸的那个 watch 前面:离场节点在不在画面里,要用它还没被清掉的尺寸判断。
 */
let glideNext = false
watch(() => [props.canvas.id, nodes.value] as const, ([id, after], [previousId, before]) => {
  if (id !== previousId) {
    presence.reset()
    stopGlide()
    return
  }
  presence.update(before, after, node => intersects(visibleRect.value, rectOf(node)))
  if (!glideNext) return
  const old = new Map(before.map(node => [node.id, node]))
  const offsets = new Map<string, Point>()
  for (const node of after) {
    const from = old.get(node.id)
    if (from && (from.x !== node.x || from.y !== node.y)) offsets.set(node.id, { x: from.x - node.x, y: from.y - node.y })
  }
  // 落库后同样的内容还会再换一次数组,那次没有位移,不能把正在滑的停掉
  if (!offsets.size) return
  glideNext = false
  startGlide(offsets)
})

/** 要画的节点:离场中的按原来的位置插回去,叠放次序不变 */
const renderedNodes = computed(() => {
  if (!leaving.value.length) return displayNodes.value
  const list = [...displayNodes.value]
  for (const item of leaving.value) list.splice(Math.min(item.index, list.length), 0, item.node)
  return list
})
const leavingIds = computed(() => new Set(leaving.value.map(item => item.node.id)))
/** 节点组件查来源用:一起删掉画师和配方时,淡出中的配方还查得到画师的名字 */
const lookup = computed(() => leaving.value.length
  ? new Map([...leaving.value.map(item => [item.node.id, item.node] as const), ...nodesById.value])
  : nodesById.value)

// ===== 渲染范围:视口外扩半屏;选中的节点(可能正在编辑)始终挂着 =====
// 置顶靠 z-index(CanvasNodeView),不在这里给列表重排:重排会在按下与点击之间把元素重新插进 DOM,吞掉点击、打断双击
const visibleRect = computed(() => visibleWorldRect(viewport.value, width.value || 1, height.value || 1, 0.5))
const ordered = computed(() => paintOrder(renderedNodes.value)
  .filter(node => selection.value.has(node.id) || intersects(visibleRect.value, rectOf(node))))
const visibleRegions = computed(() => ordered.value.filter(node => node.kind === 'region'))
const visibleNodes = computed(() => ordered.value.filter(node => node.kind !== 'region'))

const memberCounts = computed(() => {
  const counts = new Map<string, number>()
  for (const node of displayNodes.value) {
    if (node.kind === 'region') counts.set(node.id, regionMembers(displayNodes.value, rectOf(node), sizeOf).length)
  }
  return counts
})

// ===== 连线 =====
const links = computed(() => linksOf(nodes.value))
const edges = computed(() => links.value.flatMap((link): CanvasEdge[] => {
  const recipe = displayById.value.get(link.recipeId)
  const other = displayById.value.get(link.otherId)
  if (recipe?.kind !== 'recipe' || !other) return []
  const [from, to] = link.kind === 'input'
    ? [outputPort(other, sizeOf(other)), recipeInputPort(recipe, recipe.inputs.findIndex(input => input.nodeId === link.otherId))]
    : [outputPort(recipe, sizeOf(recipe)), resultPort(other, sizeOf(other))]
  return [{ ...link, d: edgePath(from, to), mid: edgeMidpoint(from, to) }]
}))

const connectedPorts = computed(() => {
  const ports = new Set<string>()
  for (const node of nodes.value) {
    if (!isRecipe(node)) continue
    if (node.results.length) ports.add(`${node.id}:out`)
    for (const input of node.inputs) ports.add(`${input.nodeId}:out`)
    for (const id of node.results) ports.add(`${id}:in`)
  }
  return ports
})

/** 正在连线时能接上的节点:还没连这个画师的配方 / 还不是这个配方结果的图片 */
const connectable = computed(() => {
  const set = new Set<string>()
  const active = connecting.value
  const from = active ? nodesById.value.get(active.from) : undefined
  if (!active || !from) return set
  for (const node of nodes.value) {
    if (node.id === from.id) continue
    if (active.mode === 'input') {
      if (canConnectInput(from, node) && !node.inputs.some(input => input.nodeId === from.id)) set.add(node.id)
    } else if (canConnectResult(from, node) && !from.results.includes(node.id)) set.add(node.id)
  }
  return set
})

const draftEdge = computed(() => {
  if (!connecting.value || !connectPointer.value) return null
  const from = displayById.value.get(connecting.value.from)
  if (!from) return null
  const target = connectTarget.value ? displayById.value.get(connectTarget.value) : undefined
  // 悬在可接上的目标上时吸到它的入口;配方吸到空闲入口(第 N 条)
  const end = !target
    ? connectPointer.value
    : target.kind === 'recipe'
      ? recipeInputPort(target, target.inputs.length)
      : resultPort(target, sizeOf(target))
  const start = outputPort(from, sizeOf(from))
  return { d: edgePath({ x: start.x + PORT_HANDLE_R, y: start.y }, end), snapped: !!target }
})

// ===== 悬停:停稳 100ms 才算,鼠标扫过一片卡片时关联线不会跟着闪 =====
const hoverNode = ref<string | null>(null)
let hoverTimer: ReturnType<typeof setTimeout> | undefined
function hoverSoon(id: string | null, ms: number) {
  clearTimeout(hoverTimer)
  hoverTimer = setTimeout(() => { hoverNode.value = id }, ms)
}

// ===== 视口 =====
const gridStyle = computed(() => {
  // 点画在每格正中。退半格让点落在世界坐标的整格上,间距翻倍后剩下的点还在原来的位置,不会整片错开
  const step = gridStep(viewport.value.zoom)
  return {
    '--grid-size': `${step}px`,
    '--grid-x': `${viewport.value.x - step / 2}px`,
    '--grid-y': `${viewport.value.y - step / 2}px`,
  }
})
const worldStyle = computed(() => ({
  transform: `translate(${viewport.value.x}px, ${viewport.value.y}px) scale(${viewport.value.zoom})`,
}))

function localPoint(event: { clientX: number; clientY: number }): Point {
  const rect = el.value?.getBoundingClientRect()
  return { x: event.clientX - (rect?.left ?? 0), y: event.clientY - (rect?.top ?? 0) }
}
function clientToWorld(event: { clientX: number; clientY: number }) {
  return toWorld(viewport.value, localPoint(event))
}
function screenCenter(): Point {
  return { x: width.value / 2, y: height.value / 2 }
}
function worldCenter(): Point {
  return toWorld(viewport.value, screenCenter())
}

/** 镜头过去。手势进行中直接到位:手势每一步都按起点重算视口,跟缓动会互相抢 */
function travel(to: Viewport, duration: number) {
  if (gesture || !width.value) {
    camera.stop()
    viewport.value = to
  } else camera.moveTo(to, duration)
}

/** 装下全部内容的视口;空画布回到原点 */
function fittedViewport(): Viewport {
  const bounds = boundsOf(nodes.value.map(rectOf))
  return bounds && width.value
    ? fitViewport(bounds, width.value, height.value)
    : { zoom: 1, x: width.value / 2, y: height.value / 2 }
}
function fit() {
  travel(fittedViewport(), TRAVEL_MS)
}

/* 换画布时:有记住的视口就用,否则等量到画布区域大小后适应内容。都直接到位,打开画布不该先看一段镜头 */
let needsInitialView = true
watch(() => props.canvas.id, id => {
  selection.value = new Set()
  selectedEdge.value = null
  camera.stop()
  const stored = id == null ? null : store.viewportOf(id)
  if (stored) {
    viewport.value = { x: stored.x, y: stored.y, zoom: clampZoom(stored.zoom) }
    needsInitialView = false
  } else {
    needsInitialView = true
    if (width.value) { viewport.value = fittedViewport(); needsInitialView = false }
  }
}, { immediate: true })
watch(width, value => {
  if (value && needsInitialView) { viewport.value = fittedViewport(); needsInitialView = false }
})

let saveTimer: ReturnType<typeof setTimeout> | undefined
watch(viewport, value => {
  clearTimeout(saveTimer)
  const id = props.canvas.id
  if (id == null || !width.value) return
  saveTimer = setTimeout(() => {
    const center = toWorld(value, screenCenter())
    store.saveViewport(id, { ...value, cx: center.x, cy: center.y })
  }, 250)
})

function zoomBy(factor: number) {
  const from = camera.destination()
  travel(zoomAt(from, screenCenter(), from.zoom * factor), ZOOM_MS)
}
function zoomTo(zoom: number) {
  travel(zoomAt(camera.destination(), screenCenter(), zoom), ZOOM_MS)
}

// 滚轮增量按 deltaMode 归一(同 ImageLightbox),一帧合并一次
let wheelFrame = 0
let wheelPan = { x: 0, y: 0 }
let wheelZoom = 0
let wheelAnchor: Point = { x: 0, y: 0 }
function onWheel(event: WheelEvent) {
  event.preventDefault()
  camera.stop()
  const multiplier = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? height.value : 1
  const dx = event.deltaX * multiplier
  const dy = event.deltaY * multiplier
  // Ctrl/⌘ + 滚轮 与触控板捏合(浏览器把它报成带 ctrlKey 的滚轮)缩放;其余平移
  if (event.ctrlKey || event.metaKey) {
    wheelZoom += dy
    wheelAnchor = localPoint(event)
  } else if (event.shiftKey && !dx) {
    wheelPan.x += dy
  } else {
    wheelPan.x += dx
    wheelPan.y += dy
  }
  if (!wheelFrame) wheelFrame = requestAnimationFrame(applyWheel)
}
function applyWheel() {
  wheelFrame = 0
  let next = viewport.value
  if (wheelPan.x || wheelPan.y) next = { ...next, x: next.x - wheelPan.x, y: next.y - wheelPan.y }
  if (wheelZoom) next = zoomAt(next, wheelAnchor, next.zoom * Math.exp(-wheelZoom * 0.0025))
  wheelPan = { x: 0, y: 0 }
  wheelZoom = 0
  viewport.value = next
}

// ===== 手势 =====
/** 进行中的手势。Esc 走 cancel:回到原样、不提交 */
let gesture: { cleanup: () => void; cancel: () => void } | null = null

/** 按下之后的移动与松开挂在 window 上:指针出了画布也不丢 */
function track(onMove: (event: PointerEvent) => void, onEnd: (cancelled: boolean) => void) {
  gesture?.cancel()
  camera.stop()
  stopGlide()
  glideNext = false
  const move = (event: PointerEvent) => onMove(event)
  const up = () => { cleanup(); onEnd(false) }
  const cancel = () => { cleanup(); onEnd(true) }
  const cleanup = () => {
    window.removeEventListener('pointermove', move)
    window.removeEventListener('pointerup', up)
    window.removeEventListener('pointercancel', cancel)
    gesture = null
  }
  window.addEventListener('pointermove', move)
  window.addEventListener('pointerup', up)
  window.addEventListener('pointercancel', cancel)
  gesture = { cleanup, cancel }
}

function commitNodes(mutate: (nodes: CanvasNode[]) => CanvasNode[]) {
  const id = props.canvas.id
  if (id == null) return Promise.resolve(null)
  return store.commitNodes(id, mutate).catch(error => {
    toast.error(t(canvasErrorKey(error)))
    throw error
  })
}
const quietly = (promise: Promise<unknown>) => { promise.catch(() => {}) }

function blurActive() {
  const active = document.activeElement as HTMLElement | null
  if (active && el.value?.contains(active)) active.blur()
}

function onBoardPointerDown(event: PointerEvent) {
  if (event.button === 1 || (event.button === 0 && spaceHeld.value)) {
    event.preventDefault()
    startPan(event, false)
    return
  }
  if (event.button !== 0) return
  const target = event.target as HTMLElement
  // 节点里的按钮、输入框、端口自己处理;节点本身的按下由节点外框交给 startNodeDrag。
  // 区域除外:区域内部当空白,只有标题条能拖动区域
  if (target.closest('button, input, textarea, select, a, [data-no-drag]')) return
  const hit = target.closest<HTMLElement>('[data-node-id]')
  if (hit && hit.dataset.nodeKind !== 'region') return
  blurActive()
  selectedEdge.value = null
  if (tool.value === 'hand' && !event.shiftKey) startPan(event, true)
  else startMarquee(event)
}

/** clearOnClick:抓手工具下按下没挪就松开 = 点了一下空白,清空选中 */
function startPan(event: PointerEvent, clearOnClick: boolean) {
  const start = { x: event.clientX, y: event.clientY }
  const origin = { ...viewport.value }
  let moved = false
  panning.value = true
  track(move => {
    if (!moved && Math.hypot(move.clientX - start.x, move.clientY - start.y) < 3) return
    moved = true
    viewport.value = { ...origin, x: origin.x + move.clientX - start.x, y: origin.y + move.clientY - start.y }
  }, cancelled => {
    panning.value = false
    if (cancelled) viewport.value = origin
    else if (!moved && clearOnClick) selection.value = new Set()
  })
}

function startMarquee(event: PointerEvent) {
  const additive = event.shiftKey || event.ctrlKey || event.metaKey
  const initial = selection.value
  const base = additive ? new Set(selection.value) : new Set<string>()
  if (!additive) selection.value = new Set()
  const startScreen = { x: event.clientX, y: event.clientY }
  const startWorld = clientToWorld(event)
  let moved = false
  track(move => {
    if (!moved && Math.hypot(move.clientX - startScreen.x, move.clientY - startScreen.y) < 4) return
    moved = true
    const rect = rectFromPoints(startWorld, clientToWorld(move))
    marquee.value = rect
    const next = new Set(base)
    for (const node of nodes.value) {
      const box = rectOf(node)
      // 区域要整个框住才算,否则在区域里框选几个节点时区域也被一起选上
      const hit = node.kind === 'region'
        ? box.x >= rect.x && box.y >= rect.y && box.x + box.w <= rect.x + rect.w && box.y + box.h <= rect.y + rect.h
        : intersects(rect, box)
      if (hit) next.add(node.id)
    }
    selection.value = next
  }, cancelled => {
    marquee.value = null
    if (cancelled) selection.value = initial
  })
}

function toggleSelect(id: string) {
  const next = new Set(selection.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  selection.value = next
  selectedEdge.value = null
}

function startNodeDrag(event: PointerEvent, node: CanvasNode) {
  if (spaceHeld.value) return
  event.stopPropagation()
  blurActive()
  selectedEdge.value = null
  const additive = event.shiftKey || event.ctrlKey || event.metaKey
  const wasSelected = selection.value.has(node.id)
  if (additive) {
    toggleSelect(node.id)
    if (wasSelected) return
  } else if (!wasSelected) {
    selection.value = new Set([node.id])
  }

  // 拖区域时带上手势开始时中心在框里的节点
  const ids = new Set(selection.value)
  for (const id of selection.value) {
    const selected = nodesById.value.get(id)
    if (selected?.kind === 'region') for (const member of regionMembers(nodes.value, rectOf(selected), sizeOf)) ids.add(member)
  }
  const start = { x: event.clientX, y: event.clientY }
  const zoom = viewport.value.zoom
  let moved = false
  track(move => {
    if (!moved && Math.hypot(move.clientX - start.x, move.clientY - start.y) < 3) return
    moved = true
    drag.value = { ids, dx: (move.clientX - start.x) / zoom, dy: (move.clientY - start.y) / zoom }
  }, cancelled => {
    const offset = drag.value
    drag.value = null
    if (!moved) {
      // 点一下多选中的某一个:只留它
      if (!additive && wasSelected && selection.value.size > 1) selection.value = new Set([node.id])
      return
    }
    if (!offset) return
    if (cancelled) {
      startGlide(new Map([...ids].map(id => [id, { x: offset.dx, y: offset.dy }])))
      return
    }
    // 只写「这些节点的最终坐标」:别的标签页同时挪了别的节点也不会被盖掉。
    // 顺带挪到数组末尾:取消选中以后,刚拖过的节点也还在上层
    const positions = new Map<string, Point>()
    for (const id of ids) {
      const current = nodesById.value.get(id)
      if (current) positions.set(id, { x: Math.round(current.x + offset.dx), y: Math.round(current.y + offset.dy) })
    }
    quietly(commitNodes(list => raiseToTop(
      list.map(item => positions.has(item.id) ? { ...item, ...positions.get(item.id)! } : item),
      new Set(positions.keys()),
    )))
  })
}

function startConnect(event: PointerEvent, node: CanvasNode, mode: ConnectMode) {
  event.stopPropagation()
  blurActive()
  selectedEdge.value = null
  connecting.value = { from: node.id, mode }
  connectPointer.value = clientToWorld(event)
  track(move => {
    connectPointer.value = clientToWorld(move)
    const hit = (document.elementFromPoint(move.clientX, move.clientY) as HTMLElement | null)?.closest<HTMLElement>('[data-node-id]')
    const id = hit?.dataset.nodeId ?? ''
    connectTarget.value = connectable.value.has(id) ? id : null
  }, cancelled => {
    const targetId = connectTarget.value
    connecting.value = null
    connectPointer.value = null
    connectTarget.value = null
    if (cancelled || !targetId) return
    quietly(commitNodes(list => list.map(item => {
      if (mode === 'input') return item.id === targetId && item.kind === 'recipe' ? withInput(item, node.id) : item
      return item.id === node.id && item.kind === 'recipe' ? withResults(item, [targetId]) : item
    })))
  })
}

function startResize(event: PointerEvent, node: CanvasNode) {
  if (node.kind !== 'region') return
  event.stopPropagation()
  const start = { x: event.clientX, y: event.clientY }
  const origin = { w: node.w, h: node.h }
  const zoom = viewport.value.zoom
  resizing.value = { id: node.id, ...origin }
  track(move => {
    resizing.value = {
      id: node.id,
      w: Math.max(200, Math.round(origin.w + (move.clientX - start.x) / zoom)),
      h: Math.max(120, Math.round(origin.h + (move.clientY - start.y) / zoom)),
    }
  }, cancelled => {
    const size = resizing.value
    resizing.value = null
    if (cancelled || !size || (size.w === origin.w && size.h === origin.h)) return
    quietly(commitNodes(list => list.map(item => item.id === node.id && item.kind === 'region' ? { ...item, w: size.w, h: size.h } : item)))
  })
}

function removeNodes(ids: string[]) {
  if (!ids.length) return
  const id = props.canvas.id
  if (id == null) return
  const set = new Set(ids)
  selection.value = new Set([...selection.value].filter(item => !set.has(item)))
  quietly(store.removeFromCanvas(id, ids).catch(error => {
    toast.error(t(canvasErrorKey(error)))
    throw error
  }))
}

// ===== 连线:选中、断开 =====
function selectEdge(key: string) {
  blurActive()
  selectedEdge.value = key
  selection.value = new Set()
}
function removeEdge(key: string) {
  const edge = edges.value.find(item => item.key === key)
  if (selectedEdge.value === key) selectedEdge.value = null
  if (!edge) return
  quietly(commitNodes(list => list.map(item => {
    if (item.id !== edge.recipeId || !isRecipe(item)) return item
    return edge.kind === 'input'
      ? { ...item, inputs: item.inputs.filter(input => input.nodeId !== edge.otherId) }
      : { ...item, results: item.results.filter(id => id !== edge.otherId) }
  })))
}
watch(edges, list => {
  if (selectedEdge.value && !list.some(edge => edge.key === selectedEdge.value)) selectedEdge.value = null
})

// ===== 撤销 / 重做 =====
/** 乐观退回内存时用的存在性;落库时 store 会在事务里按库里的行再判断一次 */
const rowExists: RowExists = (kind, id) => kind === 'artist' ? artistsById.value.has(id) : imagesById.value.has(id)

function runHistory(direction: 'undo' | 'redo') {
  if (gesture) return
  const run = direction === 'undo' ? store.undo : store.redo
  // store 可能先等还没落库的改动,所以不在这里比前后位置,留个记号让上面的 watch 在节点真变的那一刻接手
  glideNext = true
  run(rowExists).then(result => {
    if (result?.skipped) toast.info(t('canvas.undoSkipped', { count: result.skipped }))
  }).catch(error => toast.error(t(canvasErrorKey(error)))).finally(() => { glideNext = false })
}

// ===== 新建节点(工具条) =====
/**
 * 选中了画师再点「配方」:新配方放在它们右边、输入按位置连好;选中一组节点再点「区域」:正好框住它们。
 * 否则放在视口中心,连着点几次斜着错开。新便签直接进入编辑。
 */
function addNode(kind: 'recipe' | 'note' | 'region') {
  const center = worldCenter()
  const id = crypto.randomUUID()
  const selected = [...selection.value].flatMap(item => nodesById.value.get(item) ?? [])
  let node: CanvasNode
  let exact = false
  if (kind === 'recipe') {
    const made = recipeBeside(selected.filter(item => item.kind === 'artist').map(item => ({ id: item.id, rect: rectOf(item) })))
    node = { id, kind, x: made?.at.x ?? Math.round(center.x - 145), y: made?.at.y ?? Math.round(center.y - 160), title: '', syntax: 'sd', inputs: made?.inputs ?? [], results: [] }
  } else if (kind === 'note') {
    node = { id, kind, x: Math.round(center.x - 120), y: Math.round(center.y - 40), text: '', w: 240 }
  } else {
    const around = regionAround(selected.map(rectOf))
    exact = !!around
    node = around
      ? { id, kind, title: t('canvas.newRegion'), ...around }
      : { id, kind, x: Math.round(center.x - 240), y: Math.round(center.y - 160), title: t('canvas.newRegion'), w: 480, h: 320 }
  }
  selection.value = new Set([id])
  selectedEdge.value = null
  if (kind === 'note') editRequest.value = id
  // 错开在 mutate 里按当时的节点算(纯函数:内存、库两边结果一致);框住选中内容的区域不挪
  quietly(commitNodes(list => {
    if (list.some(item => item.id === id)) return list
    return [...list, exact ? node : { ...node, ...cascade(list, { x: node.x, y: node.y }) }]
  }))
}

/** 素材栏点「已在画布」:把视口移到引用它的节点上并选中;缩得太小时放大到 100% */
function locate(item: CanvasItem) {
  const node = nodes.value.find(candidate => item.kind === 'artist'
    ? candidate.kind === 'artist' && candidate.artistId === item.id
    : candidate.kind === 'image' && candidate.imageId === item.id)
  if (!node) return
  const rect = rectOf(node)
  const zoom = viewport.value.zoom < 0.5 ? 1 : viewport.value.zoom
  travel({
    zoom,
    x: width.value / 2 - (rect.x + rect.w / 2) * zoom,
    y: height.value / 2 - (rect.y + rect.h / 2) * zoom,
  }, TRAVEL_MS)
  selection.value = new Set([node.id])
  selectedEdge.value = null
}

// ===== 拖入:素材栏的条目、系统文件 =====
/** 这次放下的落点,按放下那一刻的指针位置算(不依赖 dragover 留下的状态) */
let dropTarget: { recipeId: string } | { at: Point } = { at: { x: 0, y: 0 } }

function recipeAt(event: { clientX: number; clientY: number }) {
  const hit = (document.elementFromPoint(event.clientX, event.clientY) as HTMLElement | null)?.closest<HTMLElement>('[data-node-kind="recipe"]')
  return hit?.dataset.nodeId ?? null
}

function onDragOver(event: DragEvent) {
  const types = event.dataTransfer?.types ?? []
  if (types.includes(CANVAS_ITEM_MIME)) {
    event.preventDefault()
    event.dataTransfer!.dropEffect = 'copy'
    return
  }
  if (types.includes('Files')) fileTarget.value = recipeAt(event)
}
function onDragLeave(event: DragEvent) {
  if (!el.value?.contains(event.relatedTarget as Node | null)) fileTarget.value = null
}
function onDrop(event: DragEvent) {
  // 系统文件:先记下落点,再交给 useFileDrop 过滤与报错(它只在有图片时回调)。
  // 顺序写死在这里,不靠模板里两个 drop 监听器的先后
  if (event.dataTransfer?.types.includes('Files')) {
    const recipeId = recipeAt(event)
    dropTarget = recipeId ? { recipeId } : { at: clientToWorld(event) }
    fileTarget.value = null
    dropHandlers.drop(event)
    return
  }
  fileTarget.value = null
  const raw = event.dataTransfer?.getData(CANVAS_ITEM_MIME)
  if (!raw) return
  event.preventDefault()
  // 别的窗口、别的库拖来的条目可能指向不存在的行,写进去就是一个永远「…」的节点
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { return }
  const items = (Array.isArray(parsed) ? parsed : []).filter((item): item is CanvasItem =>
    !!item && typeof item === 'object' && typeof item.id === 'number'
    && (item.kind === 'artist' ? artistsById.value.has(item.id) : item.kind === 'image' && imagesById.value.has(item.id)))
  if (!items.length) return
  const at = clientToWorld(event)
  // 落点是节点中心,不是左上角
  void addToCanvas(items, { x: Math.round(at.x - 100), y: Math.round(at.y - 60) })
}

// 系统文件:放到配方上 = 上传为它的结果;放到空白处 = 导入图库并放在落点
const { dropHandlers } = useFileDrop(files => {
  void importFiles(files, dropTarget)
}, { disabled: () => props.canvas.id == null })

/** 写入前的门:空库先选存储方式;文件夹未连接或有异常就提示,不暂存(拖放与选文件都不算用户激活,弹不出授权) */
function canImport() {
  if (!requireLibraryChoice()) return false
  if (!librarySession.canWriteInBackground()) {
    // 判断顺序同 ensureWritable:文件夹有异常时,重新连接解决不了
    toast.error(t(librarySession.problem.value ? 'library.error.folder-conflict' : 'library.error.folder-not-connected'))
    return false
  }
  return true
}

let uploadTarget: string | null = null
function uploadResults(recipeId: string) {
  if (!canImport()) return
  uploadTarget = recipeId
  fileInput.value?.click()
}
function onFilesPicked(event: Event) {
  const input = event.target as HTMLInputElement
  const files = Array.from(input.files ?? [])
  input.value = ''
  const recipeId = uploadTarget
  uploadTarget = null
  if (files.length && recipeId) void importFiles(files, { recipeId })
}

async function importFiles(files: File[], target: { recipeId: string } | { at: Point }) {
  if (!canImport()) return
  // 放下那一刻的画布与库:导入要等哈希和缩略图,这期间可能切了画布、换了库
  const canvasId = props.canvas.id
  const startedIn = generation.value
  if (canvasId == null) return
  try {
    // 结果图进图库「全部」,不分类;遮挡标记与自动标签跟图库的上传开关走
    const prepared = await prepareImageImports(files, { folderId: null, nsfw: privacy.uploadAsNsfw.value, autoTag: autoParseTags.value })
    let failed = prepared.failed
    let ids: number[] = []
    const duplicates = [...prepared.duplicates]
    if (prepared.items.length) {
      try {
        const result = await aigcStore.addImages(prepared.items)
        ids = result.ids
        duplicates.push(...result.duplicates)
      } catch (error) {
        failed += prepared.items.length
        console.error('[Canvas] Failed to save uploaded images:', error)
      }
    }
    // 图库里早就有的那几张直接连上
    const existing = [...new Set(duplicates.flatMap(item => item.existing ? [item.existing.id] : []))]
    const all = [...ids, ...existing]
    // 换了库:这些 id 属于新库(或旧库里的另一张),不能挂到任何画布上
    if (all.length && generation.value === startedIn) {
      await ('recipeId' in target ? store.attachResults(canvasId, target.recipeId, all) : store.placeImages(canvasId, all, target.at))
    }
    const onRecipe = 'recipeId' in target
    if (ids.length) toast.success(t(onRecipe ? 'canvas.resultsAdded' : 'canvas.imagesPlaced', { count: ids.length }))
    // 「已直接连接」只对配方说;放在空白处的旧图直接出现在落点,不另提示
    if (onRecipe && existing.length === 1) toast.info(t('canvas.resultLinked'))
    else if (onRecipe && existing.length > 1) toast.info(t('canvas.resultsLinked', { count: existing.length }))
    if (failed) toast.error(t('aigc.uploadAllFailed', { count: failed }))
  } catch (error) {
    toast.error(t(canvasErrorKey(error)))
  }
}

// ===== 键盘:只在本页挂;焦点在输入框里不响应;不碰老板键 =====
function isEditable(target: EventTarget | null) {
  return target instanceof HTMLElement && !!target.closest('input, textarea, select, [contenteditable="true"], [role="dialog"], [role="menu"], [role="listbox"]')
}
function onKeydown(event: KeyboardEvent) {
  if (event.defaultPrevented || event.isComposing || isEditable(event.target)) return
  const b = privacy.binding.value
  if (privacy.shortcutEnabled.value && event.code === b.code) return
  const mod = event.ctrlKey || event.metaKey
  if (event.key === 'Escape') {
    // 先取消进行中的手势(回到原样),再取消选中
    if (gesture) gesture.cancel()
    else if (selectedEdge.value) selectedEdge.value = null
    else if (selection.value.size) selection.value = new Set()
    else return
    event.preventDefault()
    return
  }
  if (event.code === 'Space' && !mod) {
    if ((event.target as HTMLElement | null)?.closest?.('button, a')) return
    event.preventDefault()
    spaceHeld.value = true
    return
  }
  // 工具快捷键按物理键位认(同老板键),不受输入法与键盘布局影响
  if (!mod && !event.altKey && !event.shiftKey && (event.code === 'KeyV' || event.code === 'KeyH')) {
    tool.value = event.code === 'KeyV' ? 'select' : 'hand'
    return
  }
  if (event.key === 'Delete' || event.key === 'Backspace') {
    if (selectedEdge.value) {
      event.preventDefault()
      removeEdge(selectedEdge.value)
    } else if (selection.value.size) {
      event.preventDefault()
      removeNodes([...selection.value])
    }
  } else if (mod && event.code === 'KeyA') {
    event.preventDefault()
    selection.value = new Set(nodes.value.map(node => node.id))
    selectedEdge.value = null
  } else if (mod && event.code === 'KeyZ') {
    event.preventDefault()
    runHistory(event.shiftKey ? 'redo' : 'undo')
  } else if (mod && event.code === 'KeyY') {
    event.preventDefault()
    runHistory('redo')
  } else if (mod && (event.key === '=' || event.key === '+')) {
    event.preventDefault()
    zoomBy(1.2)
  } else if (mod && event.key === '-') {
    event.preventDefault()
    zoomBy(1 / 1.2)
  } else if (mod && event.key === '0') {
    event.preventDefault()
    zoomTo(1)
  }
}
function onKeyup(event: KeyboardEvent) {
  if (event.code === 'Space') spaceHeld.value = false
}
function onWindowBlur() {
  spaceHeld.value = false
}

onMounted(() => {
  window.addEventListener('keydown', onKeydown)
  window.addEventListener('keyup', onKeyup)
  window.addEventListener('blur', onWindowBlur)
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown)
  window.removeEventListener('keyup', onKeyup)
  window.removeEventListener('blur', onWindowBlur)
  gesture?.cleanup()
  if (wheelFrame) cancelAnimationFrame(wheelFrame)
  clearTimeout(saveTimer)
  clearTimeout(hoverTimer)
})

// 节点被删(本页或别的标签页)后,量到的尺寸与选择里留着的 id 一并清掉
watch(nodesById, map => {
  for (const id of sizes.keys()) if (!map.has(id)) sizes.delete(id)
  // 元素被摘掉时浏览器不发 pointerleave
  if (hoverNode.value && !map.has(hoverNode.value)) hoverSoon(null, 0)
  if ([...selection.value].some(id => !map.has(id))) selection.value = new Set([...selection.value].filter(id => map.has(id)))
})

provide(CANVAS_BOARD, {
  artistsById, imagesById, selection, connectTarget, connecting, fileTarget, resizing,
  connectable, connectedPorts, editRequest, hoverNode, compact,
  enterNode: id => hoverSoon(id, 100),
  leaveNode: () => hoverSoon(null, 60),
  reportSize(id, size) {
    if (size) {
      const known = sizes.get(id)
      if (!known || known.w !== size.w || known.h !== size.h) sizes.set(id, size)
    } else sizes.delete(id)
  },
  startNodeDrag, startConnect, startResize, commitNodes, removeNodes, uploadResults, toggleSelect,
})

/** 选中的图片节点(对比用) */
const selectedImageIds = computed(() => [...selection.value]
  .map(id => nodesById.value.get(id))
  .flatMap(node => node?.kind === 'image' && imagesById.value.has(node.imageId) ? [node.imageId] : []))

const cursor = computed(() => connecting.value ? 'cursor-crosshair' : panning.value || drag.value ? 'cursor-grabbing' : spaceHeld.value || tool.value === 'hand' ? 'cursor-grab' : '')

defineExpose({
  viewport, selectedImageIds,
  zoomIn: () => zoomBy(1.2),
  zoomOut: () => zoomBy(1 / 1.2),
  zoomTo, fit, addNode, locate,
  undo: () => runHistory('undo'),
  redo: () => runHistory('redo'),
  centerWorld: worldCenter,
})
</script>

<template>
  <div
    ref="el"
    class="canvas-grid relative h-full w-full touch-none overflow-hidden outline-none"
    :class="cursor"
    :style="gridStyle"
    @pointerdown="onBoardPointerDown"
    @mousedown.middle.prevent
    @wheel="onWheel"
    @dragenter="dropHandlers.dragenter"
    @dragover="onDragOver($event); dropHandlers.dragover($event)"
    @dragleave="onDragLeave($event); dropHandlers.dragleave($event)"
    @drop="onDrop"
  >
    <div class="absolute top-0 left-0 origin-top-left" :style="worldStyle">
      <CanvasNodeView
        v-for="node in visibleRegions"
        :key="node.id"
        :node="node"
        :selected="selection.has(node.id)"
        :member-count="memberCounts.get(node.id) ?? 0"
        :nodes-by-id="lookup"
        :entering="enteringNodes.has(node.id)"
        :leaving="leavingIds.has(node.id)"
      />
      <CanvasEdges
        :edges="edges"
        :draft="draftEdge"
        :zoom="viewport.zoom"
        :selected="selectedEdge"
        :entering="enteringLinks"
        :busy="!!connecting || !!drag"
        @select="selectEdge"
        @remove="removeEdge"
      />
      <CanvasNodeView
        v-for="node in visibleNodes"
        :key="node.id"
        :node="node"
        :selected="selection.has(node.id)"
        :nodes-by-id="lookup"
        :entering="enteringNodes.has(node.id)"
        :leaving="leavingIds.has(node.id)"
      />
      <div
        v-if="marquee"
        class="pointer-events-none absolute top-0 left-0 z-[6] border border-foreground/60 bg-primary/10"
        :style="{ transform: `translate(${marquee.x}px, ${marquee.y}px)`, width: `${marquee.w}px`, height: `${marquee.h}px` }"
      />
    </div>
    <input ref="fileInput" type="file" accept="image/*" multiple class="hidden" @change="onFilesPicked" />
  </div>
</template>
