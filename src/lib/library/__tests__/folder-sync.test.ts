import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createLibraryDatabase, setFolderTracking, type LibraryDatabase } from '@/lib/db'
import type { AIGCImage, Canvas } from '@/types'
import { tombstoneReferences } from '@/lib/canvas/references'
import { MemoryDirectory } from '@/lib/storage/__tests__/helpers'
import { FolderLibrary, folderOriginals, LIBRARY_FORMAT, type LibraryDirectory, type LibraryMarker } from '../folder'
import { addMissingMedia, materializeMedia, prepareMedia, releaseUnreferenced, type Thumbnailer } from '../media'
import { flushRound, readFolderSnapshot, replaceWorkingCopy, type FlushOptions } from '../sync'

let db: LibraryDatabase
let root: MemoryDirectory
let folder: FolderLibrary
let revision: number
const stamp = new Date('2025-01-02T03:04:05.000Z')
const thumbnailer: Thumbnailer = async blob => ({ blob: new Blob([`thumb:${blob.size}`], { type: 'image/webp' }), width: 1, height: 1 })
const png = (text: string) => new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), text], `${text}.png`, { type: 'image/png', lastModified: 42 })

const marker = (patch: Partial<LibraryMarker> = {}): LibraryMarker => ({
  format: LIBRARY_FORMAT, version: 2, kind: 'library', libraryId: 'lib-1', revision: 0,
  appVersion: 'test', updatedAt: stamp.toISOString(), lastWriter: 'other', ...patch,
})
const options = (patch: Partial<FlushOptions> = {}): FlushOptions => ({
  libraryId: 'lib-1', expectedRevision: revision, writer: 'me', appVersion: 'test', ...patch,
})

/** 与 aigcStore.addImages 相同的形状:锁内落盘原图,media 行与图片行同一事务 */
async function importImage(file: File, tags: string[] = []): Promise<number> {
  const media = await prepareMedia(db, file, { thumbnailer })
  const records = await materializeMedia(db, folderOriginals(folder), [media])
  return db.transaction('rw', db.aigcImages, db.media, db.tags, async () => {
    await addMissingMedia(db, records)
    for (const name of tags) {
      const existing = await db.tags.where('name').equals(name).first()
      if (existing) await db.tags.update(existing.id!, { count: existing.count + 1 })
      else await db.tags.add({ name, type: 'manual', count: 1 })
    }
    return await db.aigcImages.add({
      folderId: null, filename: file.name, mediaHash: media.record.hash, source: 'sd', prompt: `prompt ${file.name}`,
      negativePrompt: '', parameters: { seed: '1' }, rawMetadata: '', tags, isFavorite: false, createdAt: stamp, updatedAt: stamp,
    } as AIGCImage) as number
  })
}

async function deleteImage(id: number) {
  const hash = (await db.aigcImages.get(id))!.mediaHash
  await db.transaction('rw', db.aigcImages, db.artists, db.media, async () => {
    await db.aigcImages.delete(id)
    await releaseUnreferenced(db, [hash])
  })
}

async function flushAll(patch: Partial<FlushOptions> = {}) {
  for (;;) {
    const result = await flushRound(db, folder, options(patch))
    revision = result.revision
    if (!result.remaining) return
  }
}

beforeEach(async () => {
  db = createLibraryDatabase(`test-folder-${crypto.randomUUID()}`)
  setFolderTracking(db, true)
  root = new MemoryDirectory()
  folder = new FolderLibrary(root as unknown as LibraryDirectory)
  await folder.writeMarker(marker())
  revision = 0
})
afterEach(async () => { await db.delete() })

describe('folder write-back', () => {
  it('writes records, media info, thumbnails and tags, then commits the revision', async () => {
    const file = png('一')
    const id = await importImage(file, ['手工'])
    const hash = (await db.aigcImages.get(id))!.mediaHash
    // 原图在行事务之前就已落盘
    expect(await folder.originalFile(hash, 'png')).not.toBeNull()

    await flushAll()
    expect(revision).toBe(1)
    expect(await db.dirty.count()).toBe(0)
    expect(JSON.parse((await root.text(`records/aigcImages/${id}.json`))!)).toMatchObject({ mediaHash: hash, prompt: 'prompt 一.png', createdAt: stamp.toISOString() })
    expect(JSON.parse((await root.text(`records/media/${hash}.json`))!)).toEqual({ hash, type: 'image/png', size: file.size, ext: 'png', name: '一.png', lastModified: 42 })
    expect(await root.text(`thumbs/${hash.slice(0, 2)}/${hash}.webp`)).toBe(`thumb:${file.size}`)
    expect(JSON.parse((await root.text('records/tags.json'))!)).toEqual([{ name: '手工', type: 'manual' }])
    expect((await folder.readMarker())!).toMatchObject({ revision: 1, lastWriter: 'me' })
  })

  it('deletes a released original only after the commit, and keeps shared ones', async () => {
    const a = await importImage(png('共用'))
    const b = await importImage(png('共用'))
    const c = await importImage(png('独有'))
    await flushAll()
    const shared = (await db.aigcImages.get(a))!.mediaHash
    const unique = (await db.aigcImages.get(c))!.mediaHash

    await deleteImage(a)
    await deleteImage(c)
    await flushAll()
    expect(await root.text(`records/aigcImages/${a}.json`)).toBeNull()
    expect(await root.text(`records/aigcImages/${b}.json`)).not.toBeNull()
    expect(await folder.originalFile(shared, 'png')).not.toBeNull()
    expect(await folder.originalFile(unique, 'png')).toBeNull()
    expect(await folder.readThumb(unique)).toBeNull()
    expect(await root.text(`records/media/${unique}.json`)).toBeNull()
  })

  it('never commits a record that points at a deleted original, even in small rounds', async () => {
    const ids = [await importImage(png('甲')), await importImage(png('乙')), await importImage(png('丙'))]
    await flushAll()
    for (const id of ids) await deleteImage(id)
    for (;;) {
      const result = await flushRound(db, folder, options({ limit: 2 }))
      revision = result.revision
      // 每次提交之后,盘上每条记录引用的原图都还在
      for (const id of await folder.listRecordIds('aigcImages')) {
        const row = (await folder.readRecord<AIGCImage>('aigcImages', id))!
        expect(await folder.originalFile(row.mediaHash, 'png')).not.toBeNull()
      }
      if (!result.remaining) break
    }
    expect(await folder.listRecordIds('aigcImages')).toEqual([])
    expect(await folder.listMediaHashes()).toEqual([])
  })

  it('continues after its own commit when the new revision was never recorded', async () => {
    await importImage(png('一'))
    await flushAll()
    await importImage(png('二'))
    // 上一轮提交了,但标签页在记下修订号之前关了:同一份工作副本的另一个标签页拿着旧修订号来写
    const result = await flushRound(db, folder, options({ expectedRevision: revision - 1 }))
    expect(result.revision).toBe(revision + 1)
    expect(await folder.listRecordIds('aigcImages')).toHaveLength(2)
  })

  it('stops without writing when someone else committed in the meantime', async () => {
    await importImage(png('一'))
    await folder.writeMarker(marker({ revision: 5 }))
    await expect(flushRound(db, folder, options())).rejects.toMatchObject({ code: 'conflict' })
    expect(await folder.listRecordIds('aigcImages')).toEqual([])
    expect(await db.dirty.count()).toBeGreaterThan(0)
  })

  it('refuses a folder that belongs to another library or is a backup snapshot', async () => {
    await importImage(png('一'))
    await folder.writeMarker(marker({ libraryId: 'someone-else' }))
    await expect(flushRound(db, folder, options())).rejects.toMatchObject({ code: 'wrong-library' })
    await folder.writeMarker(marker({ kind: 'snapshot' }))
    await expect(flushRound(db, folder, options())).rejects.toMatchObject({ code: 'snapshot' })
  })

  it('leaves a folder that reads back intact wherever a write-back stops', async () => {
    let checked = 0
    for (let stopAfter = 0; ; stopAfter++) {
      await db.delete()
      db = createLibraryDatabase(`test-folder-${crypto.randomUUID()}`)
      setFolderTracking(db, true)
      root = new MemoryDirectory()
      folder = new FolderLibrary(root as unknown as LibraryDirectory)
      await folder.writeMarker(marker())
      revision = 0

      const [a] = [await importImage(png('甲'), ['旧']), await importImage(png('乙')), await importImage(png('丙'))]
      await flushAll()
      // 一轮里同时有:删图(释放独有原图)、新图(新原图)、共用已有原图的新图、标签变化
      await deleteImage(a)
      await importImage(png('丁'), ['新'])
      await importImage(png('乙'))
      await db.aigcFolders.add({ name: '新文件夹', sortOrder: 0, createdAt: stamp, updatedAt: stamp } as never)

      root.failAfter = stopAfter
      const completed = await flushRound(db, folder, options()).then(() => true, () => false)
      root.failAfter = undefined

      // 任何一个停点,从文件夹读回来都是引用完整的库,每条记录的原图都在
      const snapshot = await readFolderSnapshot(folder)
      for (const row of snapshot.aigcImages) expect(await folder.originalFile(row.mediaHash, 'png')).not.toBeNull()
      checked++
      if (completed) break
      // 下一次写回把剩下的补完,结果与工作副本一致
      await flushAll()
      expect((await readFolderSnapshot(folder)).aigcImages).toEqual(await db.aigcImages.toArray())
    }
    expect(checked).toBeGreaterThan(8)
  })

  it('keeps every dirty key when a disk write fails, and completes on the next try', async () => {
    const id = await importImage(png('一'))
    root.failure = new DOMException('disk full', 'QuotaExceededError')
    await expect(flushRound(db, folder, options())).rejects.toHaveProperty('name', 'QuotaExceededError')
    root.failure = undefined
    expect((await folder.readMarker())!.revision).toBe(0)
    await flushAll()
    expect(await folder.listRecordIds('aigcImages')).toEqual([String(id)])
  })
})

describe('rebuilding the working copy from the folder', () => {
  it('restores rows, media without in-browser originals, thumbnails and derived tag counts', async () => {
    const first = await importImage(png('一'), ['手工', '共有'])
    await importImage(png('二'), ['共有'])
    await db.tags.add({ name: '零引用', type: 'manual', count: 0 })
    await flushAll()

    const fresh = createLibraryDatabase(`test-rebuild-${crypto.randomUUID()}`)
    try {
      const snapshot = await readFolderSnapshot(folder, { thumbnailer })
      expect(snapshot.marker.revision).toBe(revision)
      setFolderTracking(fresh, true)
      await replaceWorkingCopy(fresh, snapshot)

      expect(await fresh.aigcImages.toArray()).toEqual(await db.aigcImages.toArray())
      expect(await fresh.dirty.count()).toBe(0)
      const media = (await fresh.media.get((await fresh.aigcImages.get(first))!.mediaHash))!
      expect(media.blob).toBeUndefined()
      expect(await media.thumb.text()).toMatch(/^thumb:/)
      const tags = Object.fromEntries((await fresh.tags.toArray()).map(tag => [tag.name, [tag.type, tag.count]]))
      expect(tags).toEqual({ 手工: ['manual', 1], 共有: ['manual', 2] })

      const original = await folderOriginals(folder).read(media)
      expect(original).toMatchObject({ name: '一.png', type: 'image/png', lastModified: 42 })
    } finally { await fresh.delete() }
  })

  it('refuses a folder whose records reference media it does not have', async () => {
    const id = await importImage(png('一'))
    await flushAll()
    const hash = (await db.aigcImages.get(id))!.mediaHash
    await folder.deleteMediaInfo(hash)
    await expect(readFolderSnapshot(folder)).rejects.toMatchObject({ code: 'missing-file' })
  })
})

describe('canvases in a folder library', () => {
  const canvas = (imageId: number): Canvas => ({
    name: '实验', createdAt: stamp, updatedAt: stamp,
    nodes: [
      { id: 'r', x: 0, y: 0, kind: 'recipe', title: '配方', syntax: 'sd', inputs: [], results: ['i'] },
      { id: 'i', x: 300, y: 0, kind: 'image', imageId },
    ],
  })

  it('writes each canvas to records/canvases and reads it back on rebuild', async () => {
    const id = await importImage(png('一'))
    const canvasId = await db.canvases.add(canvas(id)) as number
    expect(await db.dirty.toCollection().primaryKeys()).toContain(`canvases:${canvasId}`)
    await flushAll()
    expect(JSON.parse((await root.text(`records/canvases/${canvasId}.json`))!)).toMatchObject({ name: '实验', createdAt: stamp.toISOString() })

    const fresh = createLibraryDatabase(`test-rebuild-${crypto.randomUUID()}`)
    try {
      await replaceWorkingCopy(fresh, await readFolderSnapshot(folder, { thumbnailer }))
      expect(await fresh.canvases.toArray()).toEqual(await db.canvases.toArray())
    } finally { await fresh.delete() }
  })

  /*
   * 删掉最大 id 的图,再从文件夹重建到新库:新库从「现存最大 id + 1」计数,下一张新图拿到的
   * 正是被删的那个 id。画布节点要是还留着旧 id,就会悄悄指向这张新图。
   */
  it('turns a deleted image into a tombstone, so a reused id never lands on the canvas', async () => {
    const kept = await importImage(png('留着'))
    const doomed = await importImage(png('要删'))
    const canvasId = await db.canvases.add(canvas(doomed)) as number
    await flushAll()

    const hash = (await db.aigcImages.get(doomed))!.mediaHash
    await db.transaction('rw', [db.aigcImages, db.artists, db.media, db.canvases], async () => {
      await db.aigcImages.delete(doomed)
      await releaseUnreferenced(db, [hash])
      await tombstoneReferences(db, 'image', new Map([[doomed, '要删.png']]))
    })
    await flushAll()

    const fresh = createLibraryDatabase(`test-reuse-${crypto.randomUUID()}`)
    try {
      await replaceWorkingCopy(fresh, await readFolderSnapshot(folder, { thumbnailer }))
      const media = await prepareMedia(fresh, png('新来的'), { thumbnailer })
      const reused = await fresh.transaction('rw', fresh.aigcImages, fresh.media, async () => {
        await addMissingMedia(fresh, [{ ...media.record, blob: media.source }])
        return await fresh.aigcImages.add({ ...(await fresh.aigcImages.get(kept))!, id: undefined, mediaHash: media.record.hash, filename: '新来的.png' })
      })
      // 前提成立:新图确实拿到了被删的 id
      expect(reused).toBe(doomed)
      const nodes = (await fresh.canvases.get(canvasId))!.nodes
      expect(nodes.find(node => node.id === 'i')).toEqual({ id: 'i', x: 300, y: 0, kind: 'gone', was: 'image', label: '要删.png' })
      expect(nodes.some(node => node.kind === 'image')).toBe(false)
      // 配方对它的结果引用不断,仍指向墓碑节点
      expect(nodes.find(node => node.id === 'r')).toMatchObject({ results: ['i'] })
    } finally { await fresh.delete() }
  })
})
