/*
 * 画布的坐标系:节点坐标都是「世界坐标」,视口把世界坐标映射到屏幕 ——
 *   screen = world * zoom + (x, y)
 * 视口不进画布行(存 localStorage),每次滚动都写行会让文件夹写回跟着跑。
 */

export interface Viewport { x: number; y: number; zoom: number }
export interface Point { x: number; y: number }
export interface Rect { x: number; y: number; w: number; h: number }

export const MIN_ZOOM = 0.1
export const MAX_ZOOM = 2.5
export const DEFAULT_VIEWPORT: Viewport = { x: 0, y: 0, zoom: 1 }

export function clampZoom(zoom: number) {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom))
}

export function toWorld(viewport: Viewport, screen: Point): Point {
  return { x: (screen.x - viewport.x) / viewport.zoom, y: (screen.y - viewport.y) / viewport.zoom }
}

export function toScreen(viewport: Viewport, world: Point): Point {
  return { x: world.x * viewport.zoom + viewport.x, y: world.y * viewport.zoom + viewport.y }
}

/** 以屏幕上的 anchor 为不动点缩放:缩放前后,anchor 下面是同一个世界坐标 */
export function zoomAt(viewport: Viewport, anchor: Point, zoom: number): Viewport {
  const next = clampZoom(zoom)
  const world = toWorld(viewport, anchor)
  return { zoom: next, x: anchor.x - world.x * next, y: anchor.y - world.y * next }
}

export function boundsOf(rects: Rect[]): Rect | null {
  if (!rects.length) return null
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (const rect of rects) {
    minX = Math.min(minX, rect.x)
    minY = Math.min(minY, rect.y)
    maxX = Math.max(maxX, rect.x + rect.w)
    maxY = Math.max(maxY, rect.y + rect.h)
  }
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY }
}

export function intersects(a: Rect, b: Rect) {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
}

export function containsPoint(rect: Rect, point: Point) {
  return point.x >= rect.x && point.x <= rect.x + rect.w && point.y >= rect.y && point.y <= rect.y + rect.h
}

export function centerOf(rect: Rect): Point {
  return { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 }
}

/** 由两个对角点得到矩形(框选时拖动方向任意) */
export function rectFromPoints(a: Point, b: Point): Rect {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) }
}

/**
 * 视口里可见的世界范围,四周各外扩 margin 倍屏幕宽高。只渲染这个范围里的节点:
 * 平移时边缘的节点已经挂好,不会一拖就闪白。
 */
export function visibleWorldRect(viewport: Viewport, width: number, height: number, margin = 1): Rect {
  const topLeft = toWorld(viewport, { x: -width * margin, y: -height * margin })
  return { x: topLeft.x, y: topLeft.y, w: width * (1 + 2 * margin) / viewport.zoom, h: height * (1 + 2 * margin) / viewport.zoom }
}

/** 让 bounds 整个落进 width × height 的视口,四周留 padding;最大不超过 maxZoom(内容少时不放大到糊) */
export function fitViewport(bounds: Rect, width: number, height: number, padding = 64, maxZoom = 1): Viewport {
  const availableW = Math.max(1, width - padding * 2)
  const availableH = Math.max(1, height - padding * 2)
  const zoom = clampZoom(Math.min(maxZoom, availableW / Math.max(1, bounds.w), availableH / Math.max(1, bounds.h)))
  return {
    zoom,
    x: (width - bounds.w * zoom) / 2 - bounds.x * zoom,
    y: (height - bounds.h * zoom) / 2 - bounds.y * zoom,
  }
}

/** 连线:水平出、水平进的三次贝塞尔。控制点距离随两端水平距离变化,近距离时不打结 */
export function edgePath(from: Point, to: Point) {
  const bend = Math.max(40, Math.abs(to.x - from.x) / 2)
  return `M ${from.x} ${from.y} C ${from.x + bend} ${from.y}, ${to.x - bend} ${to.y}, ${to.x} ${to.y}`
}

/** 连线的中点(放断开按钮)。edgePath 的两个控制点关于中心对称,t = 0.5 处正好是两端点的中点 */
export function edgeMidpoint(from: Point, to: Point): Point {
  return { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 }
}

/**
 * 镜头从 from 移到 to 的途中,t ∈ [0, 1]。视口中心线性走、缩放按对数走:
 * 直接对 x / y / zoom 线性插值,放大时画面会先往旁边甩一下再回来。
 */
export function lerpViewport(from: Viewport, to: Viewport, width: number, height: number, t: number): Viewport {
  if (t <= 0) return from
  if (t >= 1) return to
  const screen = { x: width / 2, y: height / 2 }
  const a = toWorld(from, screen)
  const b = toWorld(to, screen)
  const zoom = from.zoom * Math.pow(to.zoom / from.zoom, t)
  return {
    zoom,
    x: screen.x - (a.x + (b.x - a.x) * t) * zoom,
    y: screen.y - (a.y + (b.y - a.y) * t) * zoom,
  }
}

/** 点阵的屏幕间距。缩小到不足 min 就翻倍,否则 35% 时只剩 7px,糊成一片灰 */
export function gridStep(zoom: number, base = 20, min = 14) {
  let step = base * Math.max(zoom, 0.01)
  while (step < min) step *= 2
  return step
}

/** 低缩放时节点只留图和名字。进出用两个阈值,停在边界上时不会来回闪 */
export const COMPACT_ENTER = 0.4
export const COMPACT_EXIT = 0.45
export function nextCompact(compact: boolean, zoom: number) {
  return zoom < (compact ? COMPACT_EXIT : COMPACT_ENTER)
}
