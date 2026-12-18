import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it } from 'vitest'
import { createLibraryDatabase, type LibraryDatabase } from '@/lib/db'
import { LibraryCoordinator } from '@/lib/storage/coordination'
import { MemoryDirectory, MemoryStorage, memoryLocks } from '@/lib/storage/__tests__/helpers'
import type { AIGCImage } from '@/types'
import { FolderLibrary, type LibraryDirectory } from '../folder'
import { addMissingMedia, materializeMedia, prepareMedia, type Thumbnailer } from '../media'
import { DEFAULT_SUBFOLDER, LibrarySession, type PermissionedDirectory } from '../session'
import { hashBlob as hashBlobForTest } from '../hash'
import { isFolderTracking } from '@/lib/db'

const stamp = new Date('2025-01-02T03:04:05.000Z')
const thumbnailer: Thumbnailer = async blob => ({ blob: new Blob([`thumb:${blob.size}`], { type: 'image/webp' }), width: 1, height: 1 })
const png = (text: string) => new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), text], `${text}.png`, { type: 'image/png' })

interface Browser {
  db: LibraryDatabase; locks: LockManager; storage: MemoryStorage; sessions: LibrarySession[]
  estimate?: () => Promise<StorageEstimate>
}
const browsers: Browser[] = []

/** 一个浏览器 = 一份工作副本(IndexedDB)+ 一套跨标签页的锁和 localStorage */
function browser(): Browser {
  const created: Browser = { db: createLibraryDatabase(`test-session-${crypto.randomUUID()}`), locks: memoryLocks(), storage: new MemoryStorage(), sessions: [] }
  browsers.push(created)
  return created
}

/** 这个浏览器里新开一个标签页(或刷新一次页面) */
async function tab(target: Browser) {
  const session = new LibrarySession({
    db: target.db,
    coordinator: new LibraryCoordinator(target.locks, target.storage),
    thumbnailer,
    appVersion: 'test',
    persistHandle: false,
    folderSupported: true,
    estimate: target.estimate,
  })
  target.sessions.push(session)
  await session.init()
  return session
}

const pick = (directory: MemoryDirectory) => () => Promise.resolve(directory as unknown as PermissionedDirectory)
const markerOf = async (directory: MemoryDirectory) => new FolderLibrary(directory as unknown as LibraryDirectory).readMarker()

async function importImage(target: Browser, session: LibrarySession, name: string) {
  await session.ensureWritable()
  const media = await prepareMedia(target.db, png(name), { thumbnailer })
  const records = await materializeMedia(target.db, session.backend(), [media])
  return target.db.transaction('rw', target.db.aigcImages, target.db.media, async () => {
    await addMissingMedia(target.db, records)
    return await target.db.aigcImages.add({
      folderId: null, filename: `${name}.png`, mediaHash: media.record.hash, source: 'unknown', prompt: '', negativePrompt: '',
      parameters: {}, rawMetadata: '', tags: [], isFavorite: false, createdAt: stamp, updatedAt: stamp,
    } as AIGCImage) as number
  })
}

const addFolder = (target: Browser, name: string) =>
  target.db.aigcFolders.add({ name, sortOrder: 0, createdAt: stamp, updatedAt: stamp } as never)

afterEach(async () => {
  for (const target of browsers.splice(0)) {
    for (const session of target.sessions) await session.dispose()
    await target.db.delete()
  }
})

describe('creating and opening folder libraries', () => {
  it('creates a library in an empty folder and writes the existing bootstrap page back', async () => {
    const root = new MemoryDirectory('D盘图库')
    const a = browser()
    const session = await tab(a)
    await a.db.artistPages.add({ name: '默认分组', isBootstrap: true, icon: 'Folder', color: '#6366f1', sortOrder: 0, createdAt: stamp, updatedAt: stamp } as never)

    expect(await session.useFolder(pick(root))).toEqual({ kind: 'created', folderName: 'D盘图库' })
    expect(session.mode.value).toBe('folder')
    expect(session.pending.value).toBe(0)
    expect(await markerOf(root)).toMatchObject({ kind: 'library', revision: 1 })
    expect(await root.text('records/artistPages/1.json')).toContain('默认分组')
    expect((await a.db.meta.get('mode'))?.value).toBe('folder')

    // 之后的写入照常记账、写回
    await importImage(a, session, '一')
    await session.flush()
    expect(await markerOf(root)).toMatchObject({ revision: 2 })
    expect(await new FolderLibrary(root as unknown as LibraryDirectory).listRecordIds('aigcImages')).toEqual(['1'])
  })

  it('puts a new library in a subfolder when the picked folder holds other files, and finds it there again', async () => {
    const root = new MemoryDirectory('下载')
    await root.getFileHandle('notes.txt', { create: true })
    const a = browser()
    await (await tab(a)).useFolder(pick(root))
    const child = root.directories.get(DEFAULT_SUBFOLDER)!
    expect(await markerOf(child)).toMatchObject({ kind: 'library' })
    expect(await markerOf(root)).toBeNull()

    const b = browser()
    expect(await (await tab(b)).useFolder(pick(root))).toMatchObject({ kind: 'opened', folderName: DEFAULT_SUBFOLDER })
  })

  it('refuses to put a non-empty browser library aside', async () => {
    const root = new MemoryDirectory()
    const a = browser()
    const session = await tab(a)
    await addFolder(a, '旧库里的文件夹')
    await expect(session.useFolder(pick(root))).rejects.toMatchObject({ code: 'not-empty' })
    expect(session.mode.value).toBe('browser')
    expect(await markerOf(root)).toBeNull()
  })

  it('opens an existing library in another browser and rebuilds the working copy from it', async () => {
    const root = new MemoryDirectory()
    const a = browser()
    const writer = await tab(a)
    await writer.useFolder(pick(root))
    const id = await importImage(a, writer, '一')
    await writer.flush()

    const b = browser()
    const reader = await tab(b)
    expect(await reader.useFolder(pick(root))).toMatchObject({ kind: 'opened' })
    expect(reader.generation.value).toBe(1)
    expect(await b.db.aigcImages.get(id)).toEqual(await a.db.aigcImages.get(id))
    const media = (await b.db.media.toArray())[0]
    expect(media.blob).toBeUndefined()
    expect(await (await reader.backend().read(media)).text()).toContain('一')
    expect(await b.db.dirty.count()).toBe(0)
  })
})

describe('more than one place using the same library', () => {
  async function sharedLibrary() {
    const root = new MemoryDirectory()
    const a = browser()
    const first = await tab(a)
    await first.useFolder(pick(root))
    const b = browser()
    const second = await tab(b)
    await second.useFolder(pick(root))
    return { root, a, first, b, second }
  }

  it('stops writing when another browser committed first, and can discard local changes to reload', async () => {
    const { root, a, first, b, second } = await sharedLibrary()
    await addFolder(a, 'A 建的')
    await first.flush()
    const revision = (await markerOf(root))!.revision

    await addFolder(b, 'B 建的')
    await second.flush()
    expect(second.problem.value).toBe('conflict')
    expect((await markerOf(root))!.revision).toBe(revision)
    await expect(second.ensureWritable()).rejects.toMatchObject({ code: 'folder-conflict' })

    expect(await second.discardLocalAndReload()).toEqual({ discarded: 1 })
    expect(second.problem.value).toBeNull()
    expect((await b.db.aigcFolders.toArray()).map(folder => folder.name)).toEqual(['A 建的'])
    await expect(second.ensureWritable()).resolves.toBeUndefined()
  })

  it('rebuilds on reconnect when another browser wrote while this one had nothing pending', async () => {
    const { root, a, first, b } = await sharedLibrary()
    await addFolder(a, 'A 建的')
    await first.flush()

    const reloaded = await tab(b)
    expect(reloaded.access.value).toBe('missing')
    expect(await reloaded.connect(pick(root))).toEqual({ rebuilt: true })
    expect((await b.db.aigcFolders.toArray()).map(folder => folder.name)).toEqual(['A 建的'])
  })

  it('makes tabs that were already open reload when the library switches to a folder', async () => {
    const a = browser()
    const first = await tab(a)
    const otherTab = new LibraryCoordinator(a.locks, a.storage)
    await expect(otherTab.write(async () => 'ok')).resolves.toBe('ok')

    await first.useFolder(pick(new MemoryDirectory()))
    // 那个标签页内存里还是浏览器模式、不记账;不能让它继续写
    await expect(otherTab.write(async () => 'ok')).rejects.toMatchObject({ code: 'stale-library' })
  })

  it('lets two tabs of one browser take turns without ever seeing a conflict', async () => {
    const root = new MemoryDirectory()
    const a = browser()
    const one = await tab(a)
    await one.useFolder(pick(root))
    const two = await tab(a)
    expect(await two.connect(pick(root))).toEqual({ rebuilt: false })

    for (let round = 0; round < 3; round++) {
      await addFolder(a, `一号 ${round}`)
      await one.flush()
      await addFolder(a, `二号 ${round}`)
      await two.flush()
    }
    expect(one.problem.value).toBeNull()
    expect(two.problem.value).toBeNull()
    expect(await new FolderLibrary(root as unknown as LibraryDirectory).listRecordIds('aigcFolders')).toHaveLength(6)
  })

  it('recognizes its own commit when the page closed before recording the new revision', async () => {
    const root = new MemoryDirectory()
    const a = browser()
    const session = await tab(a)
    await session.useFolder(pick(root))
    await addFolder(a, '一')
    await session.flush()
    await a.db.meta.put({ key: 'knownRevision', value: 1 }) // 提交了 2,但没记下来

    const reloaded = await tab(a)
    expect(await reloaded.connect(pick(root))).toEqual({ rebuilt: false })
    expect(reloaded.generation.value).toBe(0)
    expect(reloaded.problem.value).toBeNull()
    expect((await a.db.meta.get('knownRevision'))?.value).toBe(2)
  })

  it('refuses a folder that holds a different library', async () => {
    const mine = new MemoryDirectory()
    const theirs = new MemoryDirectory()
    const a = browser()
    await (await tab(a)).useFolder(pick(mine))
    await (await tab(browser())).useFolder(pick(theirs))

    const reloaded = await tab(a)
    await expect(reloaded.connect(pick(theirs))).rejects.toMatchObject({ code: 'wrong-library' })
    expect(reloaded.problem.value).toBe('wrong-library')
    await expect(reloaded.ensureWritable()).rejects.toMatchObject({ code: 'folder-conflict' })
  })
})

describe('permission', () => {
  it('blocks writes until the folder is connected, then asks for permission on the next write', async () => {
    const root = new MemoryDirectory()
    const a = browser()
    await (await tab(a)).useFolder(pick(root))

    const reloaded = await tab(a)
    // file:// 下没有记住的句柄:写入前必须重新选文件夹
    await expect(reloaded.ensureWritable()).rejects.toMatchObject({ code: 'folder-not-connected' })
    await expect(reloaded.backend().read({ hash: 'x', ext: 'png' } as never)).rejects.toMatchObject({ code: 'folder-not-connected' })
    expect(reloaded.canWriteInBackground()).toBe(false)

    let answer: PermissionState = 'denied'
    const guarded = Object.assign(root, { requestPermission: async () => answer })
    await expect(reloaded.connect(pick(guarded))).rejects.toMatchObject({ code: 'folder-not-connected' })
    answer = 'granted'
    await reloaded.connect(pick(guarded))
    expect(reloaded.canWriteInBackground()).toBe(true)

    // 授权在会话中被收回:下一次写入当场重新请求
    reloaded.access.value = 'prompt'
    answer = 'denied'
    await expect(reloaded.ensureWritable()).rejects.toMatchObject({ code: 'folder-not-connected' })
    answer = 'granted'
    await expect(reloaded.ensureWritable()).resolves.toBeUndefined()
    expect(reloaded.access.value).toBe('granted')
  })
})

describe('choosing where a new library lives', () => {
  it('asks only for an empty, never-chosen browser library, and remembers the answer', async () => {
    const a = browser()
    const first = await tab(a)
    expect(first.needsChoice.value).toBe(true)
    await first.chooseBrowser()
    expect(first.needsChoice.value).toBe(false)
    expect((await tab(a)).needsChoice.value).toBe(false)

    const b = browser()
    await addFolder(b, '已有内容')
    expect((await tab(b)).needsChoice.value).toBe(false)
    expect((await b.db.meta.get('modeChosen'))?.value).toBe(true)
  })
})

describe('moving a library between the browser and a folder', () => {
  async function browserLibrary() {
    const a = browser()
    const session = await tab(a)
    await session.chooseBrowser()
    const ids = [await importImage(a, session, '一'), await importImage(a, session, '二'), await importImage(a, session, '三')]
    return { a, session, ids }
  }

  it('copies and verifies every original, switches, writes everything back, then drops the browser copies', async () => {
    const { a, session } = await browserLibrary()
    const otherTab = new LibraryCoordinator(a.locks, a.storage)
    const root = new MemoryDirectory()
    const progress: number[] = []

    await session.migrateToFolder(pick(root), { onProgress: ({ done }) => progress.push(done) })
    expect(progress[progress.length - 1]).toBe(3)
    expect(session.mode.value).toBe('folder')
    expect(session.pending.value).toBe(0)
    await expect(otherTab.write(async () => 'ok')).rejects.toMatchObject({ code: 'stale-library' })

    const folder = new FolderLibrary(root as unknown as LibraryDirectory)
    const media = await a.db.media.toArray()
    expect(media.every(row => row.blob === undefined)).toBe(true)
    for (const row of media) expect((await folder.originalFile(row.hash, 'png'))!.size).toBe(row.size)
    expect(await folder.listRecordIds('aigcImages')).toHaveLength(3)
    expect(await a.db.meta.get('migrationTarget')).toBeUndefined()

    // 文件夹已是完整的库:另一个浏览器打开它,图和原图都在
    const b = browser()
    const reader = await tab(b)
    await reader.useFolder(pick(root))
    expect(await b.db.aigcImages.toArray()).toEqual(await a.db.aigcImages.toArray())
  })

  it('stays a browser library when copying fails, and resumes into the same folder', async () => {
    const { a, session } = await browserLibrary()
    const root = new MemoryDirectory()
    root.failAfter = 3 // 标记文件 + 一两份原图之后磁盘满
    await expect(session.migrateToFolder(pick(root))).rejects.toHaveProperty('name', 'QuotaExceededError')
    expect(session.mode.value).toBe('browser')
    expect((await a.db.media.toArray()).every(row => row.blob instanceof Blob)).toBe(true)
    const libraryId = (await markerOf(root))!.libraryId
    expect((await a.db.meta.get('migrationTarget'))?.value).toBe(libraryId)

    root.failAfter = undefined
    await session.migrateToFolder(pick(root))
    expect(session.mode.value).toBe('folder')
    expect((await markerOf(root))!.libraryId).toBe(libraryId)
    expect((await a.db.meta.get('libraryId'))?.value).toBe(libraryId)
  })

  it('will not migrate into a folder that already holds another library', async () => {
    const { session } = await browserLibrary()
    const theirs = new MemoryDirectory()
    await (await tab(browser())).useFolder(pick(theirs))
    await expect(session.migrateToFolder(pick(theirs))).rejects.toMatchObject({ code: 'occupied' })
    expect(session.mode.value).toBe('browser')
  })

  it('moves back into the browser with verified originals and leaves the folder a complete library', async () => {
    const { a, session } = await browserLibrary()
    const root = new MemoryDirectory()
    await session.migrateToFolder(pick(root))
    const revision = (await markerOf(root))!.revision

    await session.migrateToBrowser()
    expect(session.mode.value).toBe('browser')
    expect(isFolderTracking(a.db)).toBe(false)
    const media = await a.db.media.toArray()
    for (const row of media) expect(await hashBlobForTest(row.blob!)).toBe(row.hash)
    expect((await a.db.meta.get('mode'))?.value).toBe('browser')
    expect(await a.db.meta.get('libraryId')).toBeUndefined()
    expect((await markerOf(root))!.revision).toBe(revision)

    // 之后的写入是普通浏览器库写入:不记账
    await addFolder(a, '迁回后')
    expect(await a.db.dirty.count()).toBe(0)
  })

  it('refuses to move back when the browser does not have room for the originals', async () => {
    const { a, session } = await browserLibrary()
    await session.migrateToFolder(pick(new MemoryDirectory()))
    a.estimate = async () => ({ quota: 100, usage: 99 })
    const cramped = await tab(a)
    await cramped.connect(pick((session as unknown as { handle: MemoryDirectory }).handle))
    await expect(cramped.migrateToBrowser()).rejects.toMatchObject({ code: 'insufficient-space' })
    expect(cramped.mode.value).toBe('folder')
  })

  it('replaces a non-empty browser library only when the user explicitly gives it up', async () => {
    const theirs = new MemoryDirectory()
    const other = browser()
    const owner = await tab(other)
    await owner.useFolder(pick(theirs))
    await addFolder(other, '库里的文件夹')
    await owner.flush()

    const { a, session } = await browserLibrary()
    await expect(session.useFolder(pick(theirs))).rejects.toMatchObject({ code: 'not-empty' })
    await session.useFolder(pick(theirs), { discardCurrent: true })
    expect(await a.db.aigcImages.count()).toBe(0)
    expect((await a.db.aigcFolders.toArray()).map(folder => folder.name)).toEqual(['库里的文件夹'])
  })
})
