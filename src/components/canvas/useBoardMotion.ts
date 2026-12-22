import { onBeforeUnmount, shallowRef, type Ref } from 'vue'
import { lerpViewport, type Point, type Viewport } from '@/lib/canvas/geometry'
import { linksOf } from '@/lib/canvas/graph'
import type { CanvasNode } from '@/types'

/*
 * 画布板的三种动效,都只改「怎么画」,不碰画布行:
 *   - 镜头:适应视图、按钮缩放、定位时缓动过去
 *   - 滑回:撤销 / 重做 / Esc 取消拖动后,节点从原来画着的地方滑到真正的位置
 *   - 进出:新增的节点与连线淡入,移除的节点留一会儿淡出
 * 拖动、滚轮、框选不走这里,必须即时。
 * CSS 部分的「减少动态效果」由 index.css 末尾的全局规则管,这里只管 JS 驱动的那些:直接到终点。
 */

const easeOut = (t: number) => 1 - Math.pow(1 - t, 3)

function prefersReducedMotion() {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

/** 跑一段 rAF:step 收到 0 → 1 的线性进度,最后一次必定是 1。返回停止函数 */
function animate(duration: number, step: (progress: number) => void) {
  let frame = 0
  const start = performance.now()
  const tick = (now: number) => {
    const progress = Math.min(1, Math.max(0, (now - start) / duration))
    frame = progress < 1 ? requestAnimationFrame(tick) : 0
    step(progress)
  }
  frame = requestAnimationFrame(tick)
  return () => cancelAnimationFrame(frame)
}

export const ZOOM_MS = 160
export const TRAVEL_MS = 280

export function useCamera(viewport: Ref<Viewport>, width: Ref<number>, height: Ref<number>) {
  let target: Viewport | null = null
  let halt = () => {}

  /** 停在当前这一帧。滚轮和任何手势开始时都要叫,否则镜头会跟手抢视口 */
  function stop() {
    halt()
    target = null
  }

  function moveTo(to: Viewport, duration: number) {
    stop()
    if (prefersReducedMotion()) {
      viewport.value = to
      return
    }
    const from = viewport.value
    target = to
    halt = animate(duration, progress => {
      viewport.value = lerpViewport(from, to, width.value, height.value, easeOut(progress))
      if (progress === 1) target = null
    })
  }

  /** 镜头要去的地方(没在动就是现在的位置)。连点放大按它累加,按当前帧算会越点越少 */
  const destination = () => target ?? viewport.value

  onBeforeUnmount(stop)
  return { moveTo, stop, destination }
}

const GLIDE_MS = 220

export function useGlide() {
  /** 每个节点画的时候要加的偏移 = offsets × left,left 从 1 衰减到 0 */
  const glide = shallowRef<{ offsets: Map<string, Point>; left: number } | null>(null)
  let halt = () => {}

  function stop() {
    halt()
    glide.value = null
  }

  function start(offsets: Map<string, Point>) {
    stop()
    if (!offsets.size || prefersReducedMotion()) return
    glide.value = { offsets, left: 1 }
    halt = animate(GLIDE_MS, progress => {
      glide.value = progress < 1 ? { offsets, left: 1 - easeOut(progress) } : null
    })
  }

  onBeforeUnmount(stop)
  return { glide, start, stop }
}

const ENTER_MS = 200
const LEAVE_MS = 150

/**
 * 比较前后两份节点,得出刚加的、刚移除的。不用 TransitionGroup:它每次重渲染都给所有子节点量一遍位置
 * (拖动时就是每帧),而且平移时节点按视口裁剪挂载卸载,会被误当成进出。
 */
export function usePresence() {
  const enteringNodes = shallowRef(new Set<string>())
  const enteringLinks = shallowRef(new Set<string>())
  /** 已经不在画布上、还在淡出的节点。index 是它原来在数组里的位置,插回去画,叠放次序才不变 */
  const leaving = shallowRef<{ node: CanvasNode; index: number }[]>([])
  const timers = new Set<ReturnType<typeof setTimeout>>()

  function later(run: () => void, ms: number) {
    const timer = setTimeout(() => { timers.delete(timer); run() }, ms)
    timers.add(timer)
  }
  function without(set: Set<string>, ids: string[]) {
    const next = new Set(set)
    for (const id of ids) next.delete(id)
    return next
  }
  function reset() {
    for (const timer of timers) clearTimeout(timer)
    timers.clear()
    enteringNodes.value = new Set()
    enteringLinks.value = new Set()
    leaving.value = []
  }

  /** visible 只用来省掉画面外的离场节点 */
  function update(before: CanvasNode[], after: CanvasNode[], visible: (node: CanvasNode) => boolean) {
    const had = new Set(before.map(node => node.id))
    const has = new Set(after.map(node => node.id))
    const added = after.filter(node => !had.has(node.id)).map(node => node.id)
    const removed = before.flatMap((node, index) => !has.has(node.id) && visible(node) ? [{ node, index }] : [])

    const hadLinks = new Set(linksOf(before).map(link => link.key))
    const addedLinks = linksOf(after).map(link => link.key).filter(key => !hadLinks.has(key))

    if (added.length) {
      enteringNodes.value = new Set([...enteringNodes.value, ...added])
      later(() => { enteringNodes.value = without(enteringNodes.value, added) }, ENTER_MS + 20)
    }
    if (addedLinks.length) {
      enteringLinks.value = new Set([...enteringLinks.value, ...addedLinks])
      later(() => { enteringLinks.value = without(enteringLinks.value, addedLinks) }, ENTER_MS + 20)
    }
    // 淡出途中又撤销回来的,从离场里拿掉,否则同一个 key 渲染两份
    const staying = leaving.value.filter(item => !has.has(item.node.id))
    if (removed.length || staying.length !== leaving.value.length) leaving.value = [...staying, ...removed]
    if (removed.length) {
      later(() => { leaving.value = leaving.value.filter(item => !removed.includes(item)) }, LEAVE_MS)
    }
  }

  onBeforeUnmount(reset)
  return { enteringNodes, enteringLinks, leaving, update, reset }
}
