import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createLibraryDatabase, type LibraryDatabase } from '@/lib/db'
import type { CanvasNode } from '@/types'
import { diffNodes, revertInDb, revertPatches, sameValue } from '../history'
import { cascade, raiseToTop, recipeBeside, regionAround, removeNodes, tombstoneNodes, REGION_TITLE_SPACE, type RecipeNode } from '../graph'
import { edgeMidpoint } from '../geometry'

const artist = (id: string, artistId: number, x = 0, y = 0): CanvasNode => ({ id, kind: 'artist', artistId, x, y })
const image = (id: string, imageId: number, x = 0, y = 0): CanvasNode => ({ id, kind: 'image', imageId, x, y })
const recipe = (patch: Partial<RecipeNode> = {}): RecipeNode => ({
  id: 'r', x: 400, y: 0, kind: 'recipe', title: '', syntax: 'sd', inputs: [], results: [], ...patch,
})
const always = () => true

describe('undo patches', () => {
  const start: CanvasNode[] = [
    artist('a', 1),
    image('i', 7, 700, 0),
    recipe({ inputs: [{ nodeId: 'a', weight: 1.1 }], results: ['i'] }),
  ]

  it('compares nodes regardless of key order', () => {
    expect(sameValue({ id: 'a', x: 1, y: 2 }, { y: 2, x: 1, id: 'a' })).toBe(true)
    expect(sameValue({ id: 'a', x: 1 }, { id: 'a', x: 2 })).toBe(false)
    expect(sameValue([1, 2], [2, 1])).toBe(false)
  })

  it('reverts moves, removals and additions back to the earlier list', () => {
    const moved = start.map(node => node.id === 'a' ? { ...node, x: 50 } : node)
    const removed = removeNodes(moved, new Set(['i']))
    const added = [...removed, { id: 'n', kind: 'note' as const, x: 0, y: 300, text: '', w: 240 }]
    for (const after of [moved, removed, added]) {
      const patches = diffNodes(start, after)
      const { nodes, skipped } = revertPatches(after, patches, always)
      expect(skipped).toBe(0)
      expect(sameValue(nodes, start)).toBe(true)
    }
  })

  it('ignores pure reordering, so raising a node is not an undo step', () => {
    expect(diffNodes(start, raiseToTop(start, new Set(['a'])))).toEqual([])
  })

  it('redo is undo of the inverse diff', () => {
    const after = removeNodes(start, new Set(['a']))
    const undone = revertPatches(after, diffNodes(start, after), always).nodes
    const redone = revertPatches(undone, diffNodes(after, undone), always).nodes
    expect(sameValue(redone, after)).toBe(true)
  })

  it('skips a node someone else changed since, and leaves their change alone', () => {
    const after = start.map(node => node.id === 'a' ? { ...node, x: 50 } : node)
    const patches = diffNodes(start, after)
    const elsewhere = after.map(node => node.id === 'a' ? { ...node, x: 90 } : node)
    const { nodes, skipped } = revertPatches(elsewhere, patches, always)
    expect(skipped).toBe(1)
    expect(nodes.find(node => node.id === 'a')).toMatchObject({ x: 90 })
  })

  it('never turns a tombstone back into an id reference', () => {
    const after = start.map(node => node.id === 'i' ? { ...node, x: 900 } : node)
    const patches = diffNodes(start, after)
    const tombstoned = tombstoneNodes(after, 'image', new Map([[7, 'gone.png']]))!
    const { nodes, skipped } = revertPatches(tombstoned, patches, always)
    expect(skipped).toBe(1)
    expect(nodes.find(node => node.id === 'i')?.kind).toBe('gone')
  })

  it('does not restore a node whose row is gone, and drops references to it', () => {
    const after = removeNodes(start, new Set(['i']))
    const { nodes, skipped } = revertPatches(after, diffNodes(start, after), (kind, id) => !(kind === 'image' && id === 7))
    expect(skipped).toBe(1)
    expect(nodes.some(node => node.id === 'i')).toBe(false)
    expect((nodes.find(node => node.id === 'r') as RecipeNode).results).toEqual([])
  })
})

describe('undo in the library', () => {
  let db: LibraryDatabase
  const stamp = new Date('2025-01-02T03:04:05.000Z')
  beforeEach(() => { db = createLibraryDatabase(`test-history-${crypto.randomUUID()}`) })
  afterEach(async () => { await db.delete() })

  it('checks rows inside the transaction: an image deleted in another tab is not restored', async () => {
    const imageId = await db.aigcImages.add({
      folderId: null, filename: 'r.png', mediaHash: 'a'.repeat(64), source: 'unknown', prompt: '', negativePrompt: '',
      parameters: {}, rawMetadata: '', tags: [], isFavorite: false, createdAt: stamp, updatedAt: stamp,
    }) as number
    const before: CanvasNode[] = [image('i', imageId), recipe({ results: ['i'] })]
    const canvasId = await db.canvases.add({ name: '画布', nodes: before, createdAt: stamp, updatedAt: stamp }) as number
    // 本页:把图从画布移除
    const after = removeNodes(before, new Set(['i']))
    await db.canvases.update(canvasId, { nodes: after })
    const patches = diffNodes(before, after)
    // 别的标签页:图已不在画布上,删它不会写墓碑
    await db.aigcImages.delete(imageId)

    const result = await revertInDb(db, canvasId, patches)
    expect(result?.skipped).toBe(1)
    const nodes = (await db.canvases.get(canvasId))!.nodes
    expect(nodes.some(node => node.id === 'i')).toBe(false)
    expect((nodes.find(node => node.id === 'r') as RecipeNode).results).toEqual([])
  })

  it('restores a removed node whose row still exists, and reports the inverse for redo', async () => {
    const before: CanvasNode[] = [artist('a', 1), recipe({ inputs: [{ nodeId: 'a', weight: 1 }] })]
    await db.artists.add({ id: 1 } as never)
    const after = removeNodes(before, new Set(['a']))
    const canvasId = await db.canvases.add({ name: '画布', nodes: after, createdAt: stamp, updatedAt: stamp }) as number
    const result = await revertInDb(db, canvasId, diffNodes(before, after))
    expect(result?.skipped).toBe(0)
    expect(sameValue((await db.canvases.get(canvasId))!.nodes, before)).toBe(true)
    expect(result?.inverse.length).toBe(2)
    expect(await revertInDb(db, 999, [])).toBeNull()
  })
})

describe('placement helpers', () => {
  it('cascades past nodes already at the spot', () => {
    expect(cascade([artist('a', 1, 0, 0), artist('b', 2, 32, 32)], { x: 5, y: 5 })).toEqual({ x: 69, y: 69 })
    expect(cascade([], { x: 5, y: 5 })).toEqual({ x: 5, y: 5 })
  })

  it('orders recipe inputs top to bottom, then left to right, and places it to the right', () => {
    const made = recipeBeside([
      { id: 'low', rect: { x: 0, y: 300, w: 200, h: 196 } },
      { id: 'right', rect: { x: 240, y: 0, w: 200, h: 196 } },
      { id: 'left', rect: { x: 0, y: 0, w: 200, h: 196 } },
    ])
    expect(made?.inputs.map(input => input.nodeId)).toEqual(['left', 'right', 'low'])
    expect(made?.at).toEqual({ x: 520, y: 0 })
    expect(recipeBeside([])).toBeNull()
  })

  it('wraps a region around the selection with room for its title', () => {
    expect(regionAround([{ x: 100, y: 100, w: 200, h: 100 }, { x: 400, y: 150, w: 100, h: 100 }]))
      .toEqual({ x: 60, y: 60 - REGION_TITLE_SPACE, w: 480, h: 230 + REGION_TITLE_SPACE })
    expect(regionAround([{ x: 0, y: 0, w: 10, h: 10 }])).toMatchObject({ w: 200, h: 130 })
  })

  it('raises nodes to the end and keeps the rest in order', () => {
    const list = [artist('a', 1), artist('b', 2), artist('c', 3)]
    expect(raiseToTop(list, new Set(['a'])).map(node => node.id)).toEqual(['b', 'c', 'a'])
    expect(raiseToTop(list, new Set(['c']))).toBe(list)
  })

  it('puts the delete button at the middle of an edge', () => {
    expect(edgeMidpoint({ x: 0, y: 0 }, { x: 100, y: 40 })).toEqual({ x: 50, y: 20 })
  })
})
