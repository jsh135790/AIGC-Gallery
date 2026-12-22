import type { CanvasNode, CanvasNodeKind } from '@/types'
import type { Point } from './geometry'

/*
 * 节点的版式常量与端口位置。节点真实宽高由页面用 ResizeObserver 量(图片高度随原图比例变),
 * 量到之前用这里的默认值。端口是贴在边框上的小竖条,连线的端点就落在外框的左 / 右边线上 ——
 * 连线层在卡片下面,端点再往里缩一点,线和端口之间就会断开一截。
 * 纵向位置依赖节点组件里写死的几处高度,两边要一起改(下面的距离都从节点外框、含 1px 边框算起):
 *   - 画师节点:输出口在提示词那一行的中心,距外框底边 26(底内边距 12 + 半行 13 + 边框 1)
 *   - 配方节点:标题栏 41px(含底边),输入区上内边距 10px + 「输入 · N」一行 24px,每条输入 32px;
 *     输出口在标题栏的中线,距外框顶边 21。不跟着底边走:串文多换一行,结果线就会一起跳
 *   - 图片节点:输入口在底部文件名那一行(36px)的中心,距外框底边 19
 *   - 墓碑:端口在第一行文字的中心,距外框顶边 25
 */

export interface Size { w: number; h: number }

export const NODE_SIZES: Record<CanvasNodeKind, Size> = {
  artist: { w: 200, h: 196 },
  image: { w: 150, h: 236 },
  recipe: { w: 290, h: 320 },
  note: { w: 240, h: 96 },
  region: { w: 480, h: 320 },
  gone: { w: 200, h: 96 },
}

/** 可拖的出口悬停时换成的圆形把手,半径。拖线从把手外沿画起,不压住里面的 ＋ */
export const PORT_HANDLE_R = 9
export const ARTIST_PORT_BOTTOM = 26
export const GONE_PORT_Y = 25
export const IMAGE_CAPTION_H = 36
export const IMAGE_PORT_BOTTOM = 19
export const RECIPE_HEADER_H = 41
export const RECIPE_INPUTS_TOP = 1 + RECIPE_HEADER_H + 10 + 24
export const RECIPE_ROW_H = 32
export const RECIPE_OUTPUT_TOP = 21

/** 图片节点最高能有多高:排版时一张接一张往下排,按最高的算才不会叠住(2:3 竖图就有 261) */
export const IMAGE_NODE_MAX_H = 260 + IMAGE_CAPTION_H

/** 图片节点宽 150,图片区高按原图比例,夹在 100–260 之间(极端长图不撑爆画布) */
export function imageAreaHeight(width?: number, height?: number) {
  if (!width || !height) return 200
  return Math.round(Math.min(260, Math.max(100, 150 * height / width)))
}

/** 节点尺寸:能用节点自带的宽高就用(便签、区域),否则用量到的,再否则默认值 */
export function nodeSize(node: CanvasNode, measured?: Size): Size {
  if (node.kind === 'region') return { w: node.w, h: node.h }
  if (node.kind === 'note') return { w: node.w, h: measured?.h ?? NODE_SIZES.note.h }
  return measured ?? NODE_SIZES[node.kind]
}

/** 输出口(画师 → 配方,配方 → 结果)的世界坐标:外框右边线上,竖条的中点 */
export function outputPort(node: CanvasNode, size: Size): Point {
  const x = node.x + size.w
  if (node.kind === 'artist') return { x, y: node.y + size.h - ARTIST_PORT_BOTTOM }
  if (node.kind === 'gone') return { x, y: node.y + GONE_PORT_Y }
  if (node.kind === 'recipe') return { x, y: node.y + RECIPE_OUTPUT_TOP }
  return { x, y: node.y + size.h / 2 }
}

/** 配方第 index 条输入的入口。index = inputs.length 是拖线时显示的空闲入口 */
export function recipeInputPort(recipe: CanvasNode, index: number): Point {
  return { x: recipe.x, y: recipe.y + recipeInputTop(index) }
}

/** 第 index 条输入的入口中点距配方外框顶边多远 */
export function recipeInputTop(index: number) {
  return RECIPE_INPUTS_TOP + RECIPE_ROW_H * index + RECIPE_ROW_H / 2
}

/** 结果图(或其墓碑)的入口 */
export function resultPort(node: CanvasNode, size: Size): Point {
  const x = node.x
  if (node.kind === 'gone') return { x, y: node.y + GONE_PORT_Y }
  return { x, y: node.y + size.h - IMAGE_PORT_BOTTOM }
}
