import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createLibraryDatabase, setFolderTracking, type LibraryDatabase } from '@/lib/db'
import { BackupService } from '../backup'
import { LibraryCoordinator } from '../coordination'
import { LAST_BACKUP_KEY, readSettings } from '../settings'
import { validateManifest } from '../manifest'
import type { BackupDirectory } from '../directory'
import { MemoryDirectory, MemoryStorage, memoryLocks, deferred, writeV1Backup, type MemoryFile } from './helpers'
import { DEFAULT_SWATCH } from '@/lib/colors'
import { addMissingMedia, prepareMedia, type Thumbnailer } from '@/lib/library/media'
import { upgradeLibrary } from '@/lib/library/upgrade'
import { FolderLibrary, folderOriginals, MARKER_FILE, type LibraryMarker } from '@/lib/library/folder'
import { flushRound, readFolderSnapshot, replaceWorkingCopy } from '@/lib/library/sync'
import type { Canvas, Tag } from '@/types'

let source: LibraryDatabase
let target: LibraryDatabase
let storage: MemoryStorage
let coordinator: LibraryCoordinator
let service: BackupService
let destination: BackupService
let root: MemoryDirectory
let locks: LockManager
const stamp = new Date('2025-01-02T03:04:05.000Z')
const bytes = new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), '原始隐写和工作流字节'], { type: '' })
const thumbnailer: Thumbnailer = async blob => ({ blob: new Blob([`thumb:${blob.size}`], { type: 'image/webp' }), width: 1, height: 1 })
const originalOf = async (db: LibraryDatabase, hash: string) => (await db.media.get(hash))!.blob!
const tagNamed = async (db: LibraryDatabase, name: string) => (await db.tags.toArray()).find(tag => tag.name === name)

/** 换掉一张图的原图(测试用,走与编辑器写回相同的 media 表路径) */
async function setOriginal(db: LibraryDatabase, id: number, blob: Blob) {
  const media = await prepareMedia(db, blob, { thumbnail: new Blob(['thumb'], { type: 'image/webp' }) })
  await db.transaction('rw', db.aigcImages, db.media, async () => {
    await addMissingMedia(db, [{ ...media.record, blob }])
    await db.aigcImages.update(id, { mediaHash: media.record.hash })
  })
}

async function readJson(directory: BackupDirectory, path: string) {
  return JSON.parse(await (directory as MemoryDirectory).text(path) ?? 'null')
}

beforeEach(async () => {
  source = createLibraryDatabase(`test-source-${crypto.randomUUID()}`)
  target = createLibraryDatabase(`test-target-${crypto.randomUUID()}`)
  storage = new MemoryStorage()
  locks = memoryLocks()
  coordinator = new LibraryCoordinator(locks, storage)
  service = new BackupService(source, storage, coordinator, { thumbnailer })
  destination = new BackupService(target, storage, coordinator, { thumbnailer })
  root = new MemoryDirectory()
  await source.artistPages.bulkAdd([
    { id: 2, name: '画师/中文', sortOrder: 0, color: '#123456', icon: 'Folder', createdAt: stamp, updatedAt: stamp },
    { id: 3, name: '空分组', sortOrder: 1, createdAt: stamp, updatedAt: stamp },
  ])
  await source.aigcFolders.add({ id: 7, name: '作品', description: '保留空格 /', color: '#abcdef', icon: 'Folder', sortOrder: 1, createdAt: stamp, updatedAt: stamp })
  await source.artists.add({
    id: 4, name: '画师', prompt: '用户编辑的提示词', category: '水彩风', rating: 4,
    tags: ['手工'], images: [bytes, new Blob(['第二张'], { type: 'image/webp' })],
    thumbnails: ['data:image/webp;base64,AAAA'], isFavorite: true, pageId: 2, createdAt: stamp, updatedAt: stamp,
  } as never)
  for (const id of [8, 9]) await source.aigcImages.add({
    id, filename: '同名图片.png', folderId: id === 8 ? 7 : null,
    imageData: bytes, thumbnail: new Blob(['thumb'], { type: 'image/webp' }),
    source: 'nai', prompt: '库里单独编辑过，不能重解析覆盖', negativePrompt: '负面',
    rawMetadata: 'unknown Comment 字段', parameters: { seed: '1234567890123456789', custom: { nested: [1, '中文'] } },
    v4Data: { basePrompt: 'base', baseNegative: 'negative', useOrder: true, useCoords: false, legacyUc: false, characters: [{ idx: 0, prompt: '角色', negative: '负面', centers: [{ x: 0.5, y: 0.5 }] }] },
    stealth: true, width: 10, height: 20, tags: ['手工', '自动'], isFavorite: true, createdAt: stamp, updatedAt: stamp,
  } as never)
  await source.tags.bulkAdd([{ id: 1, name: '手工', type: 'manual', count: 999 }, { id: 2, name: '自动', type: 'auto', count: 2 }, { id: 3, name: '未使用但已保存', type: 'manual', count: 0 }])
  storage.setItem('theme', 'light')
  storage.setItem('locale', 'zh-CN')
  storage.setItem('artistGallery.selectedPageId', '3')
  storage.setItem('foreign-secret', 'do not export')
  // 上面按 v2 形状写入,这里升级成 v3,备份走正常路径;旧形状的备份单独测
  await upgradeLibrary(source, { thumbnailer })
})

afterEach(async () => { await source.delete(); await target.delete() })

/** 用当前写法(v2 快照)或旧写法(v1 清单)做一份备份并核对 */
async function makeBackup(format: 'v2' | 'v1') {
  const directory = format === 'v2' ? (await service.create(root)).directory : (await writeV1Backup(source, storage, root)).directory
  return { directory, inspected: await destination.inspect(directory) }
}

/** 引用画师 4 与图片 8 的画布:恢复必须带着原 id 回来,节点里的引用才对得上 */
const canvasRow = (): Canvas => ({
  id: 5, name: '角色立绘实验', createdAt: stamp, updatedAt: stamp,
  nodes: [
    { id: 'a', x: 0, y: 0, kind: 'artist', artistId: 4 },
    { id: 'r', x: 300, y: 0, kind: 'recipe', title: '配方', syntax: 'nai', inputs: [{ nodeId: 'a', weight: 1.2 }], results: ['i'] },
    { id: 'i', x: 600, y: 0, kind: 'image', imageId: 8 },
    { id: 'n', x: 0, y: 300, kind: 'note', text: '便签', w: 240 },
  ],
})

/** 删掉备份里一张图库图片的原图 */
async function dropOriginal(format: 'v2' | 'v1', directory: BackupDirectory) {
  const hash = (await source.aigcImages.get(8))!.mediaHash
  const dir = (format === 'v2'
    ? await (await directory.getDirectoryHandle('media')).getDirectoryHandle(hash.slice(0, 2))
    : await directory.getDirectoryHandle('aigc')) as MemoryDirectory
  dir.files.delete(format === 'v2' ? `${hash}.png` : '8.png')
}

/** 把行与源库逐表比较(标签按名字比:v2 不带标签 id) */
async function expectSameLibrary(db: LibraryDatabase) {
  expect(await db.artists.toArray()).toEqual(await source.artists.toArray())
  expect(await db.aigcImages.toArray()).toEqual(await source.aigcImages.toArray())
  expect(await db.artistPages.toArray()).toEqual(await source.artistPages.toArray())
  expect(await db.aigcFolders.toArray()).toEqual(await source.aigcFolders.toArray())
}

describe.each(['v2', 'v1'] as const)('restoring a %s backup', format => {
  it('round trips both libraries, original bytes, ordering, dates, relationships, edits and settings', async () => {
    const expectedSettings = readSettings(storage)
    const { inspected } = await makeBackup(format)
    expect(inspected.summary).toMatchObject({ format: format === 'v2' ? 2 : 1, images: 2, artists: 1, pages: 2, folders: 1 })
    storage.setItem('theme', 'dark')
    const result = await destination.restore(inspected)
    expect(result.failedSettings).toEqual([])
    expect(readSettings(storage)).toEqual(expectedSettings)
    expect(storage.getItem('foreign-secret')).toBe('do not export')
    // 内容寻址:同样的字节恢复出同样的哈希,所以恢复后的行与源库逐字段相等
    await expectSameLibrary(target)
    const [artist] = await target.artists.toArray()
    expect(await (await originalOf(target, artist.mediaHashes[0])).arrayBuffer()).toEqual(await bytes.arrayBuffer())
    expect(await (await originalOf(target, artist.mediaHashes[1])).text()).toBe('第二张')
    expect((await target.media.get(artist.mediaHashes[0]))!.type).toBe('')
    for (const row of await target.aigcImages.toArray()) {
      expect(row).not.toHaveProperty('imageData')
      expect(await (await target.media.get(row.mediaHash))!.thumb.text()).toBe('thumb')
    }
    // 画师第二张样图从来没有缩略图,升级时补生成过;恢复后也得有
    expect(await (await target.media.get(artist.mediaHashes[1]))!.thumb.text()).toBe('thumb:9')
    // 两张图与画师第一张样图是同一份字节,恢复后仍只存一份
    expect(await target.media.count()).toBe(2)
    expect(await tagNamed(target, '手工')).toMatchObject({ type: 'manual', count: 2 })
    expect(await tagNamed(target, '自动')).toMatchObject({ type: 'auto', count: 2 })
    expect(await tagNamed(target, '未使用但已保存')).toMatchObject({ type: 'manual', count: 0 })
  })

  it('accepts an untouched bootstrap page and replaces it in the restore transaction', async () => {
    await target.artistPages.add({ id: 1, name: '默认分组', color: DEFAULT_SWATCH, icon: 'Folder', sortOrder: 0, createdAt: stamp, updatedAt: stamp, isBootstrap: true })
    const { inspected } = await makeBackup(format)
    await destination.restore(inspected)
    expect((await target.artistPages.toArray()).map(page => page.id)).toEqual([2, 3])
  })

  it.each(['artist', 'folder', 'tag', 'page', 'edited-default', 'canvas'])('rejects a nonempty target (%s)', async kind => {
    const { inspected } = await makeBackup(format)
    if (kind === 'canvas') await target.canvases.add({ name: '只有便签', nodes: [], createdAt: stamp, updatedAt: stamp })
    if (kind === 'artist') await target.artists.add((await source.artists.get(4))!)
    if (kind === 'folder') await target.aigcFolders.add((await source.aigcFolders.get(7))!)
    if (kind === 'tag') await target.tags.add({ name: 'unused', type: 'manual', count: 0 })
    if (kind === 'page') await target.artistPages.add({ name: '自建空分组', sortOrder: 0, createdAt: stamp, updatedAt: stamp })
    if (kind === 'edited-default') await target.artistPages.add({ id: 1, name: '默认分组', color: DEFAULT_SWATCH, icon: 'Folder', sortOrder: 0, createdAt: stamp, updatedAt: stamp, isBootstrap: false })
    await expect(destination.restore(inspected)).rejects.toMatchObject({ code: 'not-empty' })
    expect(await target.aigcImages.count()).toBe(0)
  })

  it('rejects missing or changed images before writing any records', async () => {
    const { directory, inspected } = await makeBackup(format)
    await dropOriginal(format, directory)
    await expect(destination.restore(inspected)).rejects.toMatchObject({ code: 'checksum-mismatch' })
    expect(await target.artists.count()).toBe(0)
  })

  it('checks emptiness again inside the transaction if a non-cooperating writer changes the target', async () => {
    const { inspected } = await makeBackup(format)
    const beforeInvalidation = coordinator.invalidateBeforeRestore.bind(coordinator)
    coordinator.invalidateBeforeRestore = () => {
      // 模拟旧版本页面，不遵循新增的 Web Lock 协议。
      void target.tags.add({ name: 'late write', type: 'manual', count: 0 })
      beforeInvalidation()
    }
    await expect(destination.restore(inspected)).rejects.toMatchObject({ code: 'not-empty' })
    expect(await target.aigcImages.count()).toBe(0)
    expect(await target.tags.count()).toBe(1)
  })

  it.each([
    ['jpeg', [255, 216, 255, 224]],
    ['webp', [82, 73, 70, 70, 0, 0, 0, 0, 87, 69, 66, 80]],
    ['avif', [0, 0, 0, 20, 102, 116, 121, 112, 97, 118, 105, 102, 0, 0, 0, 0, 97, 118, 105, 102]],
  ] as const)('preserves %s bytes and ComfyUI metadata without invoking the PNG writer', async (_format, magic) => {
    const original = new Blob([new Uint8Array(magic), '未知节点与原始参数'], { type: 'image/png' })
    await setOriginal(source, 8, original)
    await source.aigcImages.update(8, { source: 'comfyui', rawMetadata: 'unmapped workflow', parameters: { nodeTypes: ['CustomNode'], workflow: { arbitrary: true } } })
    const { inspected } = await makeBackup(format)
    await destination.restore(inspected)
    const restored = (await target.aigcImages.get(8))!
    const restoredBlob = await originalOf(target, restored.mediaHash)
    expect(await restoredBlob.arrayBuffer()).toEqual(await original.arrayBuffer())
    expect(restoredBlob.type).toBe('image/png')
    expect(restored.source).toBe('comfyui')
    expect(restored.parameters).toEqual({ nodeTypes: ['CustomNode'], workflow: { arbitrary: true } })
  })

  it('rolls back all tables when a database write fails after earlier rows succeeded', async () => {
    const { inspected } = await makeBackup(format)
    target.aigcImages.hook('creating', () => { throw new DOMException('full', 'QuotaExceededError') })
    await expect(destination.restore(inspected)).rejects.toHaveProperty('name', 'QuotaExceededError')
    for (const table of target.tables) expect(await table.count()).toBe(0)
    await expect(coordinator.write(async () => 'still usable')).resolves.toBe('still usable')
  })

  it('cancels the restore transaction and leaves no partial rows', async () => {
    const { inspected } = await makeBackup(format)
    const abort = new AbortController()
    await expect(destination.restore(inspected, { signal: abort.signal, onProgress: p => { if (p.phase === 'restoring' && p.done === 3) abort.abort() } })).rejects.toHaveProperty('name', 'AbortError')
    for (const table of target.tables) expect(await table.count()).toBe(0)
  })

  it('retries failed settings without importing library rows twice', async () => {
    const expectedSettings = readSettings(storage)
    const { inspected } = await makeBackup(format)
    storage.failKey = 'theme'
    const result = await destination.restore(inspected)
    expect(result.failedSettings).toEqual(['theme'])
    expect(await target.aigcImages.count()).toBe(2)
    storage.failKey = ''
    expect(destination.retrySettings(result.settings)).toEqual([])
    expect(readSettings(storage)).toEqual(expectedSettings)
    expect(await target.aigcImages.count()).toBe(2)
  })

  it('blocks and invalidates writes from another tab queued behind restore', async () => {
    const { inspected } = await makeBackup(format)
    const otherTab = new LibraryCoordinator(locks, storage)
    const started = deferred()
    const restoring = destination.restore(inspected, { onProgress: p => { if (p.phase === 'checking') started.resolve() } })
    await started.promise
    let didWrite = false
    const lateWrite = otherTab.write(async () => { didWrite = true }).catch(error => error)
    await restoring
    expect(await lateWrite).toMatchObject({ code: 'stale-library' })
    expect(didWrite).toBe(false)
  })

  /*
   * 验收:恢复进文件夹模式的空库,写回,再从文件夹重建一份全新的工作副本 —— 与源库一致。
   * 恢复的行必须都记成待写回,否则下次打开从文件夹重建会把恢复的内容整个抹掉。
   */
  it('restores into a folder library that rebuilds to the same library', async () => {
    const { inspected } = await makeBackup(format)
    const libraryRoot = new MemoryDirectory('library')
    const folder = new FolderLibrary(libraryRoot)
    const marker: LibraryMarker = { format: 'aigc-gallery-library', version: 2, kind: 'library', libraryId: 'lib', revision: 0, appVersion: 'test', updatedAt: stamp.toISOString(), lastWriter: '' }
    await folder.writeMarker(marker)
    setFolderTracking(target, true)
    await new BackupService(target, storage, coordinator, { thumbnailer, originals: folderOriginals(folder) }).restore(inspected)
    // 原图在文件夹里,浏览器里只有缩略图
    for (const record of await target.media.toArray()) expect(record.blob).toBeUndefined()
    let revision = 0
    for (;;) {
      const result = await flushRound(target, folder, { libraryId: 'lib', expectedRevision: revision, writer: 'test', appVersion: 'test' })
      revision = result.revision
      if (!result.remaining) break
    }
    const rebuilt = createLibraryDatabase(`test-rebuilt-${crypto.randomUUID()}`)
    try {
      await replaceWorkingCopy(rebuilt, await readFolderSnapshot(folder, { thumbnailer }))
      await expectSameLibrary(rebuilt)
      const [artist] = await rebuilt.artists.toArray()
      const info = (await rebuilt.media.get(artist.mediaHashes[0]))!
      expect(await (await folder.originalFile(info.hash, info.ext))!.arrayBuffer()).toEqual(await bytes.arrayBuffer())
      expect(await tagNamed(rebuilt, '手工')).toMatchObject({ type: 'manual', count: 2 })
    } finally { await rebuilt.delete() }
  })
})

describe('v2 snapshots', () => {
  it('writes a standalone snapshot: marker last, counts and only the known settings', async () => {
    const { directory, historySaved } = await service.create(root)
    expect(historySaved).toBe(true)
    const marker = await readJson(directory, MARKER_FILE) as LibraryMarker
    expect(marker).toMatchObject({ kind: 'snapshot', snapshot: { counts: { artistPages: 2, aigcFolders: 1, artists: 1, aigcImages: 2, media: 2 } } })
    expect(marker.snapshot!.settings).toMatchObject({ theme: 'light', locale: 'zh-CN' })
    expect(marker.snapshot!.settings).not.toHaveProperty('foreign-secret')
    // 布局与活的文件夹库相同:原图按哈希命名,可以用 sha256sum 单独核对
    const hash = (await source.aigcImages.get(8))!.mediaHash
    expect(await (directory as MemoryDirectory).text(`media/${hash.slice(0, 2)}/${hash}.png`)).not.toBeNull()
    expect(await readJson(directory, 'records/aigcImages/8.json')).toMatchObject({ mediaHash: hash, prompt: '库里单独编辑过，不能重解析覆盖' })
    expect(await readJson(directory, 'records/aigcImages/8.json')).not.toHaveProperty('imageData')
    expect(JSON.parse(storage.getItem(LAST_BACKUP_KEY)!)).toMatchObject({ name: directory.name })
  })

  it('still backs up rows whose upgrade has not finished (old in-row originals)', async () => {
    const legacy = createLibraryDatabase(`test-legacy-${crypto.randomUUID()}`)
    try {
      await legacy.aigcImages.add({
        id: 1, filename: '旧图.png', folderId: null, imageData: bytes, thumbnail: new Blob(['旧缩略图']),
        source: 'unknown', prompt: '', negativePrompt: '', rawMetadata: '', parameters: {}, tags: [], isFavorite: false,
        createdAt: stamp, updatedAt: stamp,
      } as never)
      const { directory } = await new BackupService(legacy, storage, coordinator).create(root)
      const restored = await destination.restore(await destination.inspect(directory))
      expect(restored.failedSettings).toEqual([])
      const row = (await target.aigcImages.get(1))!
      expect(row).not.toHaveProperty('imageData')
      expect(await (await originalOf(target, row.mediaHash)).arrayBuffer()).toEqual(await bytes.arrayBuffer())
      expect(await (await target.media.get(row.mediaHash))!.thumb.text()).toBe('旧缩略图')
    } finally { await legacy.delete() }
  })

  it('backs up a folder library, reading originals from its folder', async () => {
    const libraryRoot = new MemoryDirectory('library')
    const folder = new FolderLibrary(libraryRoot)
    for (const record of await source.media.toArray()) {
      await folder.writeOriginal(record.hash, record.ext, record.blob!)
      await source.media.update(record.hash, { blob: undefined })
    }
    const { directory } = await new BackupService(source, storage, coordinator, { thumbnailer, originals: folderOriginals(folder) }).create(root)
    await destination.restore(await destination.inspect(directory))
    await expectSameLibrary(target)
    const [artist] = await target.artists.toArray()
    expect(await (await originalOf(target, artist.mediaHashes[0])).arrayBuffer()).toEqual(await bytes.arrayBuffer())
  })

  it('makes separate snapshots and waits for an in-flight write', async () => {
    const started = deferred(), finish = deferred()
    const saving = coordinator.write(async () => { started.resolve(); await finish.promise; await source.artists.update(4, { prompt: '保存结束' }) })
    await started.promise
    const creating = service.create(root)
    finish.resolve()
    await saving
    const first = await creating
    expect(await readJson(first.directory, 'records/artists/4.json')).toMatchObject({ prompt: '保存结束' })
    const second = await service.create(root)
    expect(first.directory.name).not.toBe(second.directory.name)
    expect(root.directories.size).toBe(2)
  })

  it.each(['QuotaExceededError', 'NotAllowedError'])('does not mark a failed disk write as complete (%s)', async name => {
    const first = await service.create(root)
    const history = storage.getItem(LAST_BACKUP_KEY)
    root.failure = new DOMException('failure', name)
    await expect(service.create(root)).rejects.toHaveProperty('name', name)
    expect(storage.getItem(LAST_BACKUP_KEY)).toBe(history)
    for (const dir of root.directories.values()) {
      if (dir.name !== first.directory.name) expect(dir.files.has(MARKER_FILE)).toBe(false)
    }
  })

  it('checks disk contents after writing and rejects corrupt output', async () => {
    root.corrupt = true
    await expect(service.create(root)).rejects.toMatchObject({ code: 'checksum-mismatch' })
    expect(storage.getItem(LAST_BACKUP_KEY)).toBeNull()
  })

  it('cancels backup between files without a marker, so the folder never counts as a backup', async () => {
    const abort = new AbortController()
    await expect(service.create(root, { signal: abort.signal, onProgress: p => { if (p.done === 1) abort.abort() } })).rejects.toHaveProperty('name', 'AbortError')
    const dir = [...root.directories.values()][0]
    expect(dir.files.has(MARKER_FILE)).toBe(false)
    await expect(destination.inspect(dir)).rejects.toMatchObject({ code: 'missing-file' })
  })

  it('notices a record file that went missing, which content addressing alone cannot', async () => {
    const { directory } = await service.create(root)
    const records = await (await directory.getDirectoryHandle('records')).getDirectoryHandle('aigcImages') as MemoryDirectory
    records.files.delete('9.json')
    await expect(destination.inspect(directory)).rejects.toMatchObject({ code: 'missing-file', details: ['records/aigcImages (1/2)'] })
  })

  it('names a record file whose content is no longer valid JSON', async () => {
    const { directory } = await service.create(root)
    const file = await (await (await directory.getDirectoryHandle('records')).getDirectoryHandle('artists')).getFileHandle('4.json') as MemoryFile
    file.data = new Blob(['{"id": 4, "name": "被截断'])
    await expect(destination.inspect(directory)).rejects.toMatchObject({ code: 'missing-file', details: ['records/artists/4.json'] })
  })

  it('detects snapshot changes between inspection and confirmation', async () => {
    const { directory, inspected } = await makeBackup('v2')
    const file = await (await (await directory.getDirectoryHandle('records')).getDirectoryHandle('artists')).getFileHandle('4.json') as MemoryFile
    const row = JSON.parse(await file.data.text())
    row.prompt = 'changed after inspection'
    file.data = new Blob([JSON.stringify(row)])
    await expect(destination.restore(inspected)).rejects.toMatchObject({ code: 'backup-changed' })
    expect(await target.artists.count()).toBe(0)
  })

  it('regenerates a lost thumbnail from the original without writing to the backup', async () => {
    const { directory } = await service.create(root)
    const hash = (await source.aigcImages.get(8))!.mediaHash
    const thumbs = await (await directory.getDirectoryHandle('thumbs')).getDirectoryHandle(hash.slice(0, 2)) as MemoryDirectory
    thumbs.files.delete(`${hash}.webp`)
    await destination.restore(await destination.inspect(directory))
    expect(await (await target.media.get(hash))!.thumb.text()).toBe(`thumb:${bytes.size}`)
    expect(thumbs.files.has(`${hash}.webp`)).toBe(false)
  })

  it('keeps the current value for a setting the snapshot carries in an invalid form', async () => {
    const { directory } = await service.create(root)
    const file = await directory.getFileHandle(MARKER_FILE) as MemoryFile
    const marker = JSON.parse(await file.data.text())
    marker.snapshot.settings.theme = 'neon'
    marker.snapshot.settings.secret = 'ignored'
    file.data = new Blob([JSON.stringify(marker)])
    storage.setItem('theme', 'dark')
    await destination.restore(await destination.inspect(directory))
    expect(storage.getItem('theme')).toBe('dark')
    expect(storage.getItem('secret')).toBeNull()
    expect(storage.getItem('locale')).toBe('zh-CN')
  })

  it.each([
    ['a live library folder', (m: any) => { m.kind = 'library' }, 'live-library'],
    ['a newer format', (m: any) => { m.version = 99 }, 'unsupported-version'],
    ['a marker without counts', (m: any) => { delete m.snapshot }, 'invalid-backup'],
  ])('refuses %s', async (_name, mutate, code) => {
    const { directory } = await service.create(root)
    const file = await directory.getFileHandle(MARKER_FILE) as MemoryFile
    const marker = JSON.parse(await file.data.text())
    mutate(marker)
    file.data = new Blob([JSON.stringify(marker)])
    await expect(destination.inspect(directory)).rejects.toMatchObject({ code })
  })
})

describe('canvases in backups', () => {
  it('round trips canvases with their ids in a v2 snapshot', async () => {
    await source.canvases.add(canvasRow())
    const { directory, inspected } = await makeBackup('v2')
    expect((await readJson(directory, MARKER_FILE) as LibraryMarker).snapshot!.counts).toMatchObject({ canvases: 1 })
    await destination.restore(inspected)
    expect(await target.canvases.toArray()).toEqual([canvasRow()])
    await expectSameLibrary(target)
  })

  it('restores a snapshot written before canvases existed', async () => {
    const { directory } = await makeBackup('v2')
    // 早于画布的快照:标记里的清点数没有 canvases,也没有 records/canvases/
    const file = await directory.getFileHandle(MARKER_FILE) as MemoryFile
    const marker = JSON.parse(await file.data.text())
    delete marker.snapshot.counts.canvases
    file.data = new Blob([JSON.stringify(marker)])
    await destination.restore(await destination.inspect(directory))
    expect(await target.canvases.count()).toBe(0)
    await expectSameLibrary(target)
  })

  it('notices a canvas record that went missing from a snapshot', async () => {
    await source.canvases.add(canvasRow())
    const { directory } = await makeBackup('v2')
    const records = await (await directory.getDirectoryHandle('records')).getDirectoryHandle('canvases') as MemoryDirectory
    records.files.delete('5.json')
    await expect(destination.inspect(directory)).rejects.toMatchObject({ code: 'missing-file', details: ['records/canvases (0/1)'] })
  })

  it('restores a v1 backup with no canvases', async () => {
    await source.canvases.add(canvasRow())
    const { inspected } = await makeBackup('v1')
    await destination.restore(inspected)
    expect(await target.canvases.count()).toBe(0)
  })
})

describe('v1 backups (read only)', () => {
  it('detects manifest changes between inspection and confirmation', async () => {
    const { directory, inspected } = await makeBackup('v1')
    const file = await directory.getFileHandle('index.json') as MemoryFile
    const manifest = JSON.parse(await file.data.text())
    manifest.tables.artists[0].prompt = 'changed after inspection'
    file.data = new Blob([JSON.stringify(manifest)])
    await expect(destination.restore(inspected)).rejects.toMatchObject({ code: 'backup-changed' })
    expect(await target.artists.count()).toBe(0)
  })

  it('keeps tag ids from the manifest and gives new tags ids after them', async () => {
    await source.aigcImages.update(9, { tags: ['手工', '自动', '清单外'] })
    const { directory, manifest } = await writeV1Backup(source, storage, root)
    manifest.tables.tags = manifest.tables.tags.filter(tag => tag.name !== '清单外')
    await writeFileText(directory, 'index.json', JSON.stringify(manifest))
    await destination.restore(await destination.inspect(directory))
    expect((await target.tags.toArray()).map((tag: Tag) => [tag.id, tag.name])).toEqual(
      [...manifest.tables.tags.map(tag => [tag.id, tag.name]), [Math.max(...manifest.tables.tags.map(tag => tag.id)) + 1, '清单外']])
  })

  it.each([
    ['version', (m: any) => { m.version = 999 }],
    ['path', (m: any) => { m.files[0].path = 'artists/../../private.txt' }],
    ['duplicate id', (m: any) => { m.tables.artists.push(m.tables.artists[0]) }],
    ['dangling folder', (m: any) => { m.tables.aigcImages[0].folderId = 999 }],
    ['date', (m: any) => { m.tables.artists[0].createdAt = 'invalid' }],
    ['nested v4', (m: any) => { m.tables.aigcImages[0].v4Data.characters = [{}] }],
    ['unexpected setting', (m: any) => { m.settings.secret = 'bad' }],
    ['incomplete', (m: any) => { m.complete = false }],
  ])('validates %s before restore', async (_name, mutate) => {
    const { manifest } = await writeV1Backup(source, storage, root)
    mutate(manifest)
    expect(() => validateManifest(manifest)).toThrow()
  })
})

describe('emptiness', () => {
  it('recognizes the unchanged default page created before bootstrap markers existed', async () => {
    await target.artistPages.add({ id: 1, name: '默认分组', color: '#6366f1', icon: 'Folder', sortOrder: 0, createdAt: stamp, updatedAt: stamp })
    await expect(destination.checkEmpty()).resolves.toBeUndefined()
    await target.artistPages.update(1, { updatedAt: new Date(stamp.getTime() + 1) })
    await expect(destination.checkEmpty()).rejects.toMatchObject({ code: 'not-empty' })
  })
})

async function writeFileText(directory: BackupDirectory, name: string, text: string) {
  (await directory.getFileHandle(name) as MemoryFile).data = new Blob([text])
}

