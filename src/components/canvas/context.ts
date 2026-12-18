import type { ComputedRef, InjectionKey, Ref } from 'vue'
import type { AIGCImage, Artist, CanvasNode } from '@/types'
import type { Size } from '@/lib/canvas/layout'
import type { Point } from '@/lib/canvas/geometry'

/*
 * 画布板(CanvasBoard)交给节点组件的上下文。手势(拖动、连线、缩放区域)全在板上处理,
 * 节点只负责在按下时把事件交上来,并按这里的状态画出高亮 —— 避免每个节点各自挂一套 window 监听。
 */

export type ConnectMode = 'input' | 'result'

/** 一条由配方推导出来的线:输入线(画师 → 配方)或结果线(配方 → 图片) */
export interface CanvasEdge {
  key: string
  d: string
  /** 断开按钮放在这里 */
  mid: Point
  kind: ConnectMode
  recipeId: string
  /** 输入线的来源 / 结果线的目标 */
  otherId: string
}

export interface CanvasBoardContext {
  artistsById: ComputedRef<Map<number, Artist>>
  imagesById: ComputedRef<Map<number, AIGCImage>>
  selection: Ref<Set<string>>
  /** 正在连线时,指针下可以接上的节点 */
  connectTarget: Ref<string | null>
  /** 正在连线时从哪个节点、连成什么 */
  connecting: Ref<{ from: string; mode: ConnectMode } | null>
  /** 拖系统文件时,指针下的配方节点 */
  fileTarget: Ref<string | null>
  /** 区域正在被拖角时的临时尺寸 */
  resizing: Ref<{ id: string; w: number; h: number } | null>
  /** 正在连线时,所有能接上的节点(描虚线框、亮出入口) */
  connectable: ComputedRef<Set<string>>
  /** 已经连着线的端口:`<节点 id>:in` / `<节点 id>:out` */
  connectedPorts: ComputedRef<Set<string>>
  /** 刚从工具条加上、要直接进入编辑的便签 */
  editRequest: Ref<string | null>

  reportSize(id: string, size: Size | null): void
  startNodeDrag(event: PointerEvent, node: CanvasNode): void
  startConnect(event: PointerEvent, node: CanvasNode, mode: ConnectMode): void
  startResize(event: PointerEvent, node: CanvasNode): void
  commitNodes(mutate: (nodes: CanvasNode[]) => CanvasNode[]): Promise<unknown>
  removeNodes(ids: string[]): void
  /** 勾选圈:加进或移出选择,不动其余已选 */
  toggleSelect(id: string): void
  uploadResults(recipeId: string): void
}

export const CANVAS_BOARD: InjectionKey<CanvasBoardContext> = Symbol('canvas-board')
