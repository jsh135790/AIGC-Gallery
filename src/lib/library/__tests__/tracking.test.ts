import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createLibraryDatabase, setFolderTracking, type LibraryDatabase } from '@/lib/db'

let db: LibraryDatabase
const stamp = new Date('2025-01-02T03:04:05.000Z')
const image = (filename: string) => ({
  folderId: null, filename, mediaHash: 'a'.repeat(64), source: 'unknown' as const, prompt: '', negativePrompt: '',
  parameters: {}, rawMetadata: '', tags: [], isFavorite: false, createdAt: stamp, updatedAt: stamp,
})
const dirtyKeys = async () => (await db.dirty.toCollection().primaryKeys()).sort()

beforeEach(() => { db = createLibraryDatabase(`test-tracking-${crypto.randomUUID()}`) })
afterEach(async () => { await db.delete() })

describe('dirty tracking middleware', () => {
  it('records nothing in browser mode', async () => {
    await db.aigcImages.add(image('a.png'))
    expect(await db.dirty.count()).toBe(0)
  })

  it('records every kind of write, including auto-increment keys, in folder mode', async () => {
    setFolderTracking(db, true)
    const [first, second] = await db.aigcImages.bulkAdd([image('a.png'), image('b.png')], { allKeys: true })
    await db.tags.add({ name: '手工', type: 'manual', count: 1 })
    expect(await dirtyKeys()).toEqual([`aigcImages:${first}`, `aigcImages:${second}`, 'tags:1'])

    await db.dirty.clear()
    await db.aigcImages.update(first!, { isFavorite: true })
    await db.aigcImages.bulkUpdate([{ key: second!, changes: { folderId: 3 } }])
    await db.aigcImages.where('folderId').equals(3).modify({ folderId: null })
    expect(await dirtyKeys()).toEqual([`aigcImages:${first}`, `aigcImages:${second}`])

    await db.dirty.clear()
    await db.aigcImages.delete(first!)
    await db.media.put({ hash: 'b'.repeat(64), type: '', size: 1, ext: 'png', thumb: new Blob([]) })
    expect(await dirtyKeys()).toEqual([`aigcImages:${first}`, `media:${'b'.repeat(64)}`])

    await db.dirty.clear()
    await db.aigcFolders.clear()
    expect(await dirtyKeys()).toEqual(['aigcFolders:*'])

    await db.dirty.clear()
    const canvas = await db.canvases.add({ name: '画布', nodes: [], createdAt: stamp, updatedAt: stamp })
    expect(await dirtyKeys()).toEqual([`canvases:${canvas}`])
  })

  it('rolls back the record together with the row when the transaction fails', async () => {
    setFolderTracking(db, true)
    await expect(db.transaction('rw', db.aigcImages, db.tags, async () => {
      await db.aigcImages.add(image('a.png'))
      throw new Error('boom')
    })).rejects.toThrow('boom')
    expect(await db.aigcImages.count()).toBe(0)
    expect(await db.dirty.count()).toBe(0)
  })

  it('does not track meta or the dirty table itself', async () => {
    setFolderTracking(db, true)
    await db.meta.put({ key: 'mode', value: 'folder' })
    expect(await db.dirty.count()).toBe(0)
  })
})
