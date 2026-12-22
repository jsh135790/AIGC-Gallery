import { describe, expect, it } from 'vitest'
import type { CanvasNode } from '@/types'
import {
  boundsOf, clampZoom, fitViewport, gridStep, lerpViewport, MAX_ZOOM, MIN_ZOOM, nextCompact, toScreen, toWorld,
  visibleWorldRect, zoomAt, intersects,
} from '../geometry'
import { outputPort, recipeInputPort, resultPort } from '../layout'
import { clampWeight, cleanSegment, composeRecipe, formatWeight } from '../recipe'
import { canConnectInput, canConnectResult, lineage, linksOf, paintOrder, regionMembers, removeNodes, tombstoneNodes, withInput, withResults, type RecipeNode } from '../graph'

const recipe = (patch: Partial<RecipeNode> = {}): RecipeNode => ({
  id: 'r', x: 0, y: 0, kind: 'recipe', title: '配方', syntax: 'sd', inputs: [], results: [], ...patch,
})

describe('geometry', () => {
  it('round trips screen and world coordinates', () => {
    const viewport = { x: 120, y: -40, zoom: 1.7 }
    const point = { x: 33, y: 87 }
    const back = toScreen(viewport, toWorld(viewport, point))
    expect(back.x).toBeCloseTo(point.x)
    expect(back.y).toBeCloseTo(point.y)
  })

  it('keeps the world point under the cursor fixed while zooming', () => {
    const viewport = { x: 50, y: 20, zoom: 1 }
    const anchor = { x: 400, y: 300 }
    const before = toWorld(viewport, anchor)
    for (const zoom of [0.3, 2, 9, 0.001]) {
      const next = zoomAt(viewport, anchor, zoom)
      const after = toWorld(next, anchor)
      expect(after.x).toBeCloseTo(before.x)
      expect(after.y).toBeCloseTo(before.y)
      expect(next.zoom).toBeGreaterThanOrEqual(MIN_ZOOM)
      expect(next.zoom).toBeLessThanOrEqual(MAX_ZOOM)
    }
    expect(clampZoom(100)).toBe(MAX_ZOOM)
  })

  it('culls to the visible area plus a margin', () => {
    const area = visibleWorldRect({ x: 0, y: 0, zoom: 1 }, 1000, 800, 1)
    expect(area).toEqual({ x: -1000, y: -800, w: 3000, h: 2400 })
    expect(intersects(area, { x: 2100, y: 0, w: 50, h: 50 })).toBe(false)
    expect(intersects(area, { x: 1900, y: 0, w: 50, h: 50 })).toBe(true)
    // 缩小时同一块屏幕看到更大的世界
    expect(visibleWorldRect({ x: 0, y: 0, zoom: 0.5 }, 1000, 800, 0).w).toBe(2000)
  })

  it('fits content into the viewport without zooming past 100%', () => {
    const bounds = boundsOf([{ x: 100, y: 100, w: 200, h: 100 }, { x: 500, y: 300, w: 100, h: 100 }])!
    expect(bounds).toEqual({ x: 100, y: 100, w: 500, h: 300 })
    const small = fitViewport(bounds, 2000, 2000)
    expect(small.zoom).toBe(1)
    const tight = fitViewport(bounds, 628, 428, 64)
    expect(tight.zoom).toBeCloseTo(1)
    const center = toWorld(tight, { x: 314, y: 214 })
    expect(center.x).toBeCloseTo(350)
    expect(center.y).toBeCloseTo(250)
    expect(boundsOf([])).toBeNull()
  })

  it('moves the camera with the center travelling straight and zoom on a log scale', () => {
    const from = { x: 0, y: 0, zoom: 0.5 }
    const to = { x: -900, y: 200, zoom: 2 }
    expect(lerpViewport(from, to, 1000, 800, 0)).toBe(from)
    expect(lerpViewport(from, to, 1000, 800, 1)).toBe(to)
    const screen = { x: 500, y: 400 }
    const mid = lerpViewport(from, to, 1000, 800, 0.5)
    // 0.5 与 2 的几何中点是 1,不是 1.25
    expect(mid.zoom).toBeCloseTo(1)
    const [a, b, center] = [from, to, mid].map(viewport => toWorld(viewport, screen))
    expect(center.x).toBeCloseTo((a.x + b.x) / 2)
    expect(center.y).toBeCloseTo((a.y + b.y) / 2)
  })

  it('keeps grid dots apart when zoomed out, always on a multiple of the base step', () => {
    expect(gridStep(1)).toBe(20)
    expect(gridStep(0.7)).toBeCloseTo(14)
    expect(gridStep(2)).toBe(40)
    for (const zoom of [0.1, 0.2, 0.35, 0.69]) {
      const step = gridStep(zoom)
      expect(step).toBeGreaterThanOrEqual(14)
      expect(step).toBeLessThan(28)
      // 稀疏后的点必须是原来那些点的子集,否则缩放过阈值时整片错位
      expect(Math.log2(step / (20 * zoom)) % 1).toBeCloseTo(0)
    }
  })

  it('switches to the low-zoom view with hysteresis', () => {
    expect(nextCompact(false, 0.42)).toBe(false)
    expect(nextCompact(false, 0.39)).toBe(true)
    expect(nextCompact(true, 0.42)).toBe(true)
    expect(nextCompact(true, 0.45)).toBe(false)
  })
})

describe('ports', () => {
  const artist: CanvasNode = { id: 'a', x: 100, y: 50, kind: 'artist', artistId: 1 }
  const image: CanvasNode = { id: 'i', x: 700, y: 50, kind: 'image', imageId: 1 }
  const gone = (was: 'artist' | 'image'): CanvasNode => ({ id: 'g', x: 10, y: 20, kind: 'gone', was, label: '雾岛' })

  it('sit exactly on the node border so edges meet the card', () => {
    expect(outputPort(artist, { w: 202, h: 198 }).x).toBe(302)
    expect(outputPort(gone('artist'), { w: 202, h: 90 }).x).toBe(212)
    expect(resultPort(image, { w: 152, h: 257 }).x).toBe(700)
    expect(resultPort(gone('image'), { w: 152, h: 90 }).x).toBe(10)
    expect(recipeInputPort(recipe({ x: 400 }), 2).x).toBe(400)
  })

  it('keep the recipe output in place when the recipe grows', () => {
    const node = recipe({ x: 400, y: 120 })
    expect(outputPort(node, { w: 292, h: 260 })).toEqual(outputPort(node, { w: 292, h: 480 }))
  })
})

describe('recipe composition', () => {
  it('writes SD and NAI weights and leaves weight 1 untouched', () => {
    const parts = [
      { nodeId: 'a', text: 'artist:shirasagi', weight: 1.2 },
      { nodeId: 'b', text: 'artist:momo_tea', weight: 1 },
    ]
    expect(composeRecipe(parts, 'sd').text).toBe('(artist:shirasagi:1.2), artist:momo_tea')
    expect(composeRecipe(parts, 'nai').text).toBe('1.2::artist:shirasagi::, artist:momo_tea')
  })

  it('trims trailing zeros and commas around each segment', () => {
    expect(formatWeight(1.2)).toBe('1.2')
    expect(formatWeight(1.0)).toBe('1')
    expect(formatWeight(0.85)).toBe('0.85')
    expect(formatWeight(1.1 + 0.05 + 0.05)).toBe('1.2')
    expect(cleanSegment(' ,artist:a, artist:b ,， ')).toBe('artist:a, artist:b')
    expect(composeRecipe([{ nodeId: 'a', text: 'artist:a, artist:b,', weight: 0.8 }], 'sd').text).toBe('(artist:a, artist:b:0.8)')
  })

  it('clamps weights into range', () => {
    expect(clampWeight(0)).toBe(0.05)
    expect(clampWeight(99)).toBe(3)
    expect(clampWeight(Number.NaN)).toBe(1)
    expect(clampWeight(1.2000001)).toBe(1.2)
  })

  it('skips missing inputs and reports them, but keeps empty prompts silent', () => {
    const result = composeRecipe([
      { nodeId: 'a', text: 'artist:a', weight: 1.1 },
      { nodeId: 'gone', text: null, weight: 2 },
      { nodeId: 'empty', text: '  ,', weight: 1 },
    ], 'sd')
    expect(result).toEqual({ text: '(artist:a:1.1)', missing: ['gone'] })
  })
})

describe('graph', () => {
  it('removes nodes together with every recipe reference to them', () => {
    const nodes: CanvasNode[] = [
      { id: 'a', x: 0, y: 0, kind: 'artist', artistId: 1 },
      recipe({ inputs: [{ nodeId: 'a', weight: 1 }, { nodeId: 'b', weight: 1 }], results: ['i', 'j'] }),
      { id: 'i', x: 0, y: 0, kind: 'image', imageId: 1 },
    ]
    const next = removeNodes(nodes, new Set(['a', 'i']))
    expect(next.map(node => node.id)).toEqual(['r'])
    expect(next[0]).toMatchObject({ inputs: [{ nodeId: 'b' }], results: ['j'] })
    // 没受影响的配方保持同一个对象
    const untouched = recipe()
    expect(removeNodes([untouched], new Set(['x']))[0]).toBe(untouched)
  })

  it('allows only artist → recipe inputs and recipe → image results', () => {
    const artist: CanvasNode = { id: 'a', x: 0, y: 0, kind: 'artist', artistId: 1 }
    const image: CanvasNode = { id: 'i', x: 0, y: 0, kind: 'image', imageId: 1 }
    const gone: CanvasNode = { id: 'g', x: 0, y: 0, kind: 'gone', was: 'artist', label: '雾岛' }
    expect(canConnectInput(artist, recipe())).toBe(true)
    expect(canConnectInput(image, recipe())).toBe(false)
    expect(canConnectInput(gone, recipe())).toBe(false)
    expect(canConnectInput(artist, image)).toBe(false)
    expect(canConnectResult(recipe(), image)).toBe(true)
    expect(canConnectResult(recipe(), artist)).toBe(false)
    expect(canConnectResult(image, image)).toBe(false)
  })

  it('adds inputs and results once', () => {
    const one = withInput(recipe(), 'a', 1.2)
    expect(withInput(one, 'a')).toBe(one)
    expect(one.inputs).toEqual([{ nodeId: 'a', weight: 1.2 }])
    const results = withResults(recipe({ results: ['i'] }), ['i', 'j'])
    expect(results.results).toEqual(['i', 'j'])
  })

  describe('lineage', () => {
    // a、b → r1 → i、j;b → r2 → k;x 没有连线
    const nodes: CanvasNode[] = [
      ...['a', 'b', 'x'].map((id, index): CanvasNode => ({ id, x: 0, y: 0, kind: 'artist', artistId: index + 1 })),
      ...['i', 'j', 'k'].map((id, index): CanvasNode => ({ id, x: 0, y: 0, kind: 'image', imageId: index + 1 })),
      recipe({ id: 'r1', inputs: [{ nodeId: 'a', weight: 1 }, { nodeId: 'b', weight: 1 }], results: ['i', 'j'] }),
      recipe({ id: 'r2', inputs: [{ nodeId: 'b', weight: 1 }, { nodeId: 'missing', weight: 1 }], results: ['k'] }),
    ]
    const links = linksOf(nodes)
    const lit = (...ids: string[]) => [...lineage(links, ids)].sort()

    it('derives one link per reference that is still on the canvas', () => {
      expect(links.map(link => link.key)).toEqual(['r1>in>a', 'r1>in>b', 'r1>out>i', 'r1>out>j', 'r2>in>b', 'r2>out>k'])
    })

    it('follows an artist down to the results without its co-inputs', () => {
      expect(lit('a')).toEqual(['r1>in>a', 'r1>out>i', 'r1>out>j'])
      expect(lit('b')).toEqual(['r1>in>b', 'r1>out>i', 'r1>out>j', 'r2>in>b', 'r2>out>k'])
    })

    it('traces an image up to its artists without its siblings', () => {
      expect(lit('i')).toEqual(['r1>in>a', 'r1>in>b', 'r1>out>i'])
    })

    it('takes both sides of a recipe, and nothing for an unlinked node', () => {
      expect(lit('r2')).toEqual(['r2>in>b', 'r2>out>k'])
      expect(lit('x')).toEqual([])
      expect(lit()).toEqual([])
    })
  })

  it('picks region members by their center and never other regions', () => {
    const nodes: CanvasNode[] = [
      { id: 'in', x: 10, y: 10, kind: 'note', text: '', w: 100 },
      { id: 'edge', x: 150, y: 10, kind: 'note', text: '', w: 100 },
      { id: 'out', x: 250, y: 10, kind: 'note', text: '', w: 100 },
      { id: 'inner', x: 20, y: 20, kind: 'region', title: '', w: 10, h: 10 },
    ]
    const size = () => ({ w: 100, h: 40 })
    expect(regionMembers(nodes, { x: 0, y: 0, w: 220, h: 200 }, size)).toEqual(['in', 'edge'])
  })

  it('paints regions below everything else', () => {
    const nodes: CanvasNode[] = [
      { id: 'n', x: 0, y: 0, kind: 'note', text: '', w: 100 },
      { id: 'g', x: 0, y: 0, kind: 'region', title: '', w: 10, h: 10 },
    ]
    expect(paintOrder(nodes).map(node => node.id)).toEqual(['g', 'n'])
  })

  it('rewrites deleted references into tombstones that keep id and position', () => {
    const nodes: CanvasNode[] = [
      { id: 'a', x: 5, y: 6, kind: 'artist', artistId: 3 },
      { id: 'b', x: 0, y: 0, kind: 'artist', artistId: 4 },
      { id: 'i', x: 0, y: 0, kind: 'image', imageId: 3 },
      recipe({ inputs: [{ nodeId: 'a', weight: 1 }] }),
    ]
    const next = tombstoneNodes(nodes, 'artist', new Map([[3, '雾岛']]))!
    expect(next[0]).toEqual({ id: 'a', x: 5, y: 6, kind: 'gone', was: 'artist', label: '雾岛' })
    // 同一个数字 id 的图片不受影响:画师和图片是两张表
    expect(next[2]).toBe(nodes[2])
    expect(next[3]).toBe(nodes[3])
    expect(tombstoneNodes(nodes, 'image', new Map([[99, 'x']]))).toBeNull()
  })
})
