import type { CanvasNode, CanvasNodeOf } from '@/types'
import { boundsOf, centerOf, containsPoint, type Point, type Rect } from './geometry'

/*
 * 画布节点之间的关系只活在配方里:输入线 = recipe.inputs,结果线 = recipe.results。
 * 这里是对这两个数组的纯函数操作,store 与测试共用。
 */

export type RecipeNode = CanvasNodeOf<'recipe'>

export function isRecipe(node: CanvasNode): node is RecipeNode {
  return node.kind === 'recipe'
}

/** 删节点:节点本身移除,所有配方里对它的输入与结果引用一并清掉 */
export function removeNodes(nodes: CanvasNode[], ids: Set<string>): CanvasNode[] {
  return nodes
    .filter(node => !ids.has(node.id))
    .map(node => {
      if (!isRecipe(node)) return node
      const inputs = node.inputs.filter(input => !ids.has(input.nodeId))
      const results = node.results.filter(id => !ids.has(id))
      return inputs.length === node.inputs.length && results.length === node.results.length ? node : { ...node, inputs, results }
    })
}

/** 只允许:画师 → 配方输入 */
export function canConnectInput(source: CanvasNode | undefined, recipe: CanvasNode | undefined): recipe is RecipeNode {
  return !!source && !!recipe && source.kind === 'artist' && recipe.kind === 'recipe'
}

/** 只允许:配方 → 任意图片节点作结果(包括从素材栏拖进来的旧图) */
export function canConnectResult(recipe: CanvasNode | undefined, target: CanvasNode | undefined): recipe is RecipeNode {
  return !!recipe && !!target && recipe.kind === 'recipe' && target.kind === 'image'
}

/** 加一条输入;已经连着的不重复加。返回新节点,没变化返回原节点 */
export function withInput(recipe: RecipeNode, nodeId: string, weight = 1): RecipeNode {
  if (recipe.inputs.some(input => input.nodeId === nodeId)) return recipe
  return { ...recipe, inputs: [...recipe.inputs, { nodeId, weight }] }
}

export function withResults(recipe: RecipeNode, nodeIds: string[]): RecipeNode {
  const fresh = nodeIds.filter(id => !recipe.results.includes(id))
  return fresh.length ? { ...recipe, results: [...recipe.results, ...fresh] } : recipe
}

/** 区域成员:手势开始时中心点落在框内的非区域节点。区域不嵌套,框内的区域不跟着走 */
export function regionMembers(nodes: CanvasNode[], region: Rect, sizeOf: (node: CanvasNode) => { w: number; h: number }): string[] {
  return nodes
    .filter(node => node.kind !== 'region')
    .filter(node => {
      const size = sizeOf(node)
      return containsPoint(region, centerOf({ x: node.x, y: node.y, w: size.w, h: size.h }))
    })
    .map(node => node.id)
}

/** 绘制顺序:区域永远在最底层,其余按数组顺序 */
export function paintOrder(nodes: CanvasNode[]): CanvasNode[] {
  return [...nodes.filter(node => node.kind === 'region'), ...nodes.filter(node => node.kind !== 'region')]
}

/**
 * 库里删了画师或图片:把引用它的节点改写成墓碑,保留节点 id 与位置(配方引用不断)。
 * `labels` 是被删行的 id → 显示名。没有任何节点受影响时返回 null,调用方据此决定写不写这一行。
 */
export function tombstoneNodes(nodes: CanvasNode[], was: 'artist' | 'image', labels: Map<number, string>): CanvasNode[] | null {
  let changed = false
  const next = nodes.map((node): CanvasNode => {
    const ref = was === 'artist'
      ? node.kind === 'artist' ? node.artistId : null
      : node.kind === 'image' ? node.imageId : null
    if (ref === null || !labels.has(ref)) return node
    changed = true
    return { id: node.id, x: node.x, y: node.y, kind: 'gone', was, label: labels.get(ref)! }
  })
  return changed ? next : null
}

/** 同一处连着放几个节点:左上角撞上已有节点就斜着错开,不整个盖住 */
export function cascade(nodes: CanvasNode[], at: Point, step = 32): Point {
  let { x, y } = at
  while (nodes.some(node => Math.abs(node.x - x) < 16 && Math.abs(node.y - y) < 16)) {
    x += step
    y += step
  }
  return { x, y }
}

/**
 * 选中几个画师后点「配方」:输入按从上到下(同一行从左到右)的顺序连好,权重都是 1,
 * 配方放在这组画师右侧 80px、与最上面那个顶边对齐。
 */
export function recipeBeside(artists: { id: string; rect: Rect }[]): { at: Point; inputs: { nodeId: string; weight: number }[] } | null {
  const bounds = boundsOf(artists.map(item => item.rect))
  if (!bounds) return null
  const ordered = [...artists].sort((a, b) => a.rect.y - b.rect.y || a.rect.x - b.rect.x)
  return {
    at: { x: Math.round(bounds.x + bounds.w + 80), y: Math.round(bounds.y) },
    inputs: ordered.map(item => ({ nodeId: item.id, weight: 1 })),
  }
}

/** 标题条占的高度:新区域框住选中内容时,顶上要留出它,标题才不压在节点上 */
export const REGION_TITLE_SPACE = 40

/** 选中一组节点后点「区域」:四边留 40,顶上再让出标题条,且不小于区域的最小尺寸 */
export function regionAround(rects: Rect[], padding = 40): Rect | null {
  const bounds = boundsOf(rects)
  if (!bounds) return null
  return {
    x: Math.round(bounds.x - padding),
    y: Math.round(bounds.y - padding - REGION_TITLE_SPACE),
    w: Math.max(200, Math.round(bounds.w + padding * 2)),
    h: Math.max(120, Math.round(bounds.h + padding * 2 + REGION_TITLE_SPACE)),
  }
}

/** 把这些节点挪到数组末尾(绘制顺序的最上层),其余保持原顺序。没变化时返回原数组 */
export function raiseToTop(nodes: CanvasNode[], ids: Set<string>): CanvasNode[] {
  const rest = nodes.filter(node => !ids.has(node.id))
  if (rest.length === nodes.length) return nodes
  const raised = nodes.filter(node => ids.has(node.id))
  const next = [...rest, ...raised]
  return next.every((node, index) => node === nodes[index]) ? nodes : next
}

/** 一条线两头是谁。`otherId` 是输入线的来源 / 结果线的目标 */
export interface CanvasLink {
  key: string
  kind: 'input' | 'result'
  recipeId: string
  otherId: string
}

/** 由配方推导出所有的线。引用的节点已经不在画布上的不算 */
export function linksOf(nodes: CanvasNode[]): CanvasLink[] {
  const ids = new Set(nodes.map(node => node.id))
  return nodes.filter(isRecipe).flatMap(recipe => [
    ...recipe.inputs.map((input): CanvasLink => ({ key: `${recipe.id}>in>${input.nodeId}`, kind: 'input', recipeId: recipe.id, otherId: input.nodeId })),
    ...recipe.results.map((id): CanvasLink => ({ key: `${recipe.id}>out>${id}`, kind: 'result', recipeId: recipe.id, otherId: id })),
  ]).filter(link => ids.has(link.otherId))
}

/**
 * 与这些节点有关的线(悬停 / 选中时加粗,其余变淡)。画师往下追:它连到的配方、这些配方的结果;
 * 图片往上追:它的配方、这些配方的输入;配方取两侧全部。
 * 不牵连同一配方里的其他画师或其他结果图 —— 那样几乎每次都是整片亮起,等于没说。
 */
export function lineage(links: CanvasLink[], nodeIds: Iterable<string>): Set<string> {
  const lit = new Set<string>()
  const byRecipe = new Map<string, CanvasLink[]>()
  const byOther = new Map<string, CanvasLink[]>()
  const push = (map: Map<string, CanvasLink[]>, id: string, link: CanvasLink) => {
    const list = map.get(id)
    if (list) list.push(link)
    else map.set(id, [link])
  }
  for (const link of links) {
    push(byRecipe, link.recipeId, link)
    push(byOther, link.otherId, link)
  }
  for (const id of nodeIds) {
    for (const link of byRecipe.get(id) ?? []) lit.add(link.key)
    for (const link of byOther.get(id) ?? []) {
      lit.add(link.key)
      for (const next of byRecipe.get(link.recipeId) ?? []) if (next.kind !== link.kind) lit.add(next.key)
    }
  }
  return lit
}
