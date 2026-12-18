import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createLibraryDatabase, type LibraryDatabase } from '@/lib/db'
import type { MediaRecord } from '@/types'
import { hashBlob } from '../hash'
import { browserOriginals, releaseUnreferenced, type OriginalsBackend, type Thumbnailer } from '../media'
import { discardMissingOriginals, inspectUpgrade, upgradeLibrary, upgradeNeeded, UpgradeError } from '../upgrade'

let db: LibraryDatabase
const stamp = new Date('2025-01-02T03:04:05.000Z')
const png = (text: string) => new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), text], { type: '' })
const shared = png('同一份字节')
const named = new File([png('带文件名')], '原名.png', { type: 'image/png', lastModified: 1234 })
const artistOnly = new Blob(['画师自己的样图'], { type: 'image/webp' })

let thumbCalls = 0
const thumbnailer: Thumbnailer = async blob => {
  thumbCalls++
  return { blob: new Blob([`thumb:${blob.size}`], { type: 'image/webp' }), width: 1, height: 1 }
}

async function sha256(blob: Blob) {
  const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

/** 直接写 v2 形状的行:v3 只加索引,不搬数据,升级前库里就是这个样子 */
async function seedLegacy() {
  const image = (id: number, imageData: Blob, thumbnail?: Blob) => ({
    id, folderId: null, filename: `图${id}.png`, imageData, ...(thumbnail ? { thumbnail } : {}),
    source: 'sd', prompt: `用户编辑过的 ${id}`, negativePrompt: '', parameters: { seed: String(id) }, rawMetadata: '',
    tags: ['手工'], isFavorite: id === 8, createdAt: stamp, updatedAt: stamp,
  })
  await db.aigcImages.bulkAdd([
    image(8, shared, new Blob(['旧缩略图'], { type: 'image/webp' })),
    image(9, shared, new Blob(['旧缩略图'], { type: 'image/webp' })),
    image(10, named),
  ] as never[])
  const artist = (id: number, images: Blob[] | undefined) => ({
    id, name: `画师${id}`, prompt: 'p', category: '其他', rating: 0, tags: [],
    ...(images ? { images, thumbnails: [] } : {}), isFavorite: false, pageId: null, createdAt: stamp, updatedAt: stamp,
  })
  await db.artists.bulkAdd([artist(4, [artistOnly, shared]), artist(5, []), artist(6, undefined)] as never[])
}

beforeEach(async () => {
  db = createLibraryDatabase(`test-upgrade-${crypto.randomUUID()}`)
  thumbCalls = 0
  await seedLegacy()
})
afterEach(async () => { await db.delete() })

describe('hashBlob', () => {
  it('matches crypto.subtle across chunk boundaries and for empty input', async () => {
    const big = new Uint8Array(9 * 1024 * 1024 + 7)
    for (let i = 0; i < big.length; i += 4093) big[i] = i % 251
    for (const blob of [new Blob([big]), new Blob([]), shared]) expect(await hashBlob(blob)).toBe(await sha256(blob))
  })
})

describe('v2 → v3 upgrade', () => {
  it('moves originals into media by content hash, keeps rows, and removes the legacy fields', async () => {
    await upgradeLibrary(db, { thumbnailer })
    const sharedHash = await sha256(shared)
    const namedHash = await sha256(named)
    const artistHash = await sha256(artistOnly)

    const images = await db.aigcImages.orderBy('id').toArray()
    expect(images.map(row => row.mediaHash)).toEqual([sharedHash, sharedHash, namedHash])
    for (const row of images) {
      expect('imageData' in row).toBe(false)
      expect('thumbnail' in row).toBe(false)
    }
    expect(images[0]).toMatchObject({ prompt: '用户编辑过的 8', isFavorite: true, tags: ['手工'], createdAt: stamp })

    const artists = await db.artists.orderBy('id').toArray()
    expect(artists.map(row => row.mediaHashes)).toEqual([[artistHash, sharedHash], [], []])
    for (const row of artists) {
      expect('images' in row).toBe(false)
      expect('thumbnails' in row).toBe(false)
    }

    // 同一份字节只存一份;图库图与画师样图共用
    expect((await db.media.toCollection().primaryKeys()).sort()).toEqual([artistHash, namedHash, sharedHash].sort())
    const sharedMedia = (await db.media.get(sharedHash))!
    expect(await sharedMedia.thumb.text()).toBe('旧缩略图')
    expect(await sha256(sharedMedia.blob!)).toBe(sharedHash)
    expect(sharedMedia).toMatchObject({ size: shared.size, type: '', ext: 'png' })
    // 图片行原有的缩略图直接复用,只有画师样图要新生成
    expect(await (await db.media.get(artistHash))!.thumb.text()).toBe(`thumb:${artistOnly.size}`)
    expect(await (await db.media.get(namedHash))!.thumb.text()).toBe(`thumb:${named.size}`)
    expect(thumbCalls).toBe(2)

    expect(upgradeNeeded(await inspectUpgrade(db))).toBe(false)
  })

  it('is a no-op on an already upgraded library', async () => {
    await upgradeLibrary(db, { thumbnailer })
    const before = await db.media.count()
    thumbCalls = 0
    await upgradeLibrary(db, { thumbnailer })
    expect(await db.media.count()).toBe(before)
    expect(thumbCalls).toBe(0)
  })

  it('keeps every legacy original when interrupted, then resumes to completion', async () => {
    let stores = 0
    const flaky: OriginalsBackend = {
      ...browserOriginals,
      async store(record, blob) {
        if (++stores === 2) throw new Error('interrupted')
        return browserOriginals.store(record, blob)
      },
    }
    await expect(upgradeLibrary(db, { thumbnailer, backend: flaky, batchSize: 1 })).rejects.toThrow('interrupted')

    const partial = await db.aigcImages.orderBy('id').toArray() as unknown as { mediaHash?: string; imageData?: Blob }[]
    expect(partial.map(row => row.imageData instanceof Blob)).toEqual([true, true, true])
    expect(partial.filter(row => row.mediaHash).length).toBeGreaterThan(0)
    expect(partial.filter(row => row.mediaHash).length).toBeLessThan(3)

    await upgradeLibrary(db, { thumbnailer })
    expect(upgradeNeeded(await inspectUpgrade(db))).toBe(false)
    expect(await db.media.count()).toBe(3)
  })

  it('refuses to strip anything when a stored original does not match its hash', async () => {
    const sharedHash = await sha256(shared)
    // 第一段已做完、但 media 里那份字节坏了
    await db.media.add({ hash: sharedHash, type: '', size: shared.size, ext: 'png', thumb: new Blob([]), blob: png('被篡改') } as MediaRecord)
    await db.aigcImages.where('id').anyOf(8, 9).modify({ mediaHash: sharedHash })

    const error = await upgradeLibrary(db, { thumbnailer }).catch(caught => caught)
    expect(error).toBeInstanceOf(UpgradeError)
    expect(error.code).toBe('verify-failed')
    expect(error.details).toContain(`media.${sharedHash}`)
    const rows = await db.aigcImages.toArray() as unknown as { imageData?: Blob }[]
    expect(rows.every(row => row.imageData instanceof Blob)).toBe(true)
    expect((await db.artists.get(4)) as unknown as { images?: Blob[] }).toHaveProperty('images')
  })

  it('reports a full disk as paused with the old data intact', async () => {
    const full: OriginalsBackend = {
      ...browserOriginals,
      async store() { throw new DOMException('disk full', 'QuotaExceededError') },
    }
    const error = await upgradeLibrary(db, { thumbnailer, backend: full }).catch(caught => caught)
    expect(error).toMatchObject({ name: 'UpgradeError', code: 'quota' })
    const rows = await db.aigcImages.toArray() as unknown as { imageData?: Blob; mediaHash?: string }[]
    expect(rows.every(row => row.imageData instanceof Blob && !row.mediaHash)).toBe(true)
  })

  it('does not start when the storage estimate is clearly too small', async () => {
    const error = await upgradeLibrary(db, {
      thumbnailer, estimate: async () => ({ usage: 1000, quota: 1010 }),
    }).catch(caught => caught)
    expect(error).toMatchObject({ code: 'insufficient-space' })
    expect(await db.media.count()).toBe(0)
  })

  it('migrates what it can but never strips when a row has no original', async () => {
    await db.aigcImages.update(10, { imageData: undefined } as never)
    const error = await upgradeLibrary(db, { thumbnailer }).catch(caught => caught)
    expect(error).toMatchObject({ code: 'missing-original', details: ['aigcImages.10'] })
    const row8 = await db.aigcImages.get(8) as unknown as { imageData?: Blob; mediaHash?: string }
    expect(row8.mediaHash).toBe(await sha256(shared))
    expect(row8.imageData).toBeInstanceOf(Blob)
  })
})

describe('unreadable originals', () => {
  it('lists them instead of failing the batch, and completes once the user discards them', async () => {
    await db.aigcImages.update(10, { imageData: undefined } as never)
    await db.artists.update(4, { images: [artistOnly, 'not a blob', shared] } as never)
    const error = await upgradeLibrary(db, { thumbnailer }).catch(caught => caught)
    expect(error).toMatchObject({ code: 'missing-original' })
    expect([...error.details].sort()).toEqual(['aigcImages.10', 'artists.4.1'])
    // 画师 4 有一张读不出,整行留在旧形状,没有只搬一半
    expect(await db.artists.get(4)).not.toHaveProperty('mediaHashes')

    await discardMissingOriginals(db, error.details)
    await upgradeLibrary(db, { thumbnailer })
    expect(await db.aigcImages.get(10)).toBeUndefined()
    expect((await db.aigcImages.toArray()).map(row => row.id)).toEqual([8, 9])
    expect((await db.artists.get(4))!.mediaHashes).toEqual([await sha256(artistOnly), await sha256(shared)])
    expect(upgradeNeeded(await inspectUpgrade(db))).toBe(false)
  })
})

describe('media references', () => {
  it('keeps media that an artist still uses after the last image referencing it is gone', async () => {
    await upgradeLibrary(db, { thumbnailer })
    const sharedHash = await sha256(shared)
    const released = await db.transaction('rw', db.aigcImages, db.artists, db.media, async () => {
      await db.aigcImages.bulkDelete([8, 9])
      return releaseUnreferenced(db, [sharedHash])
    })
    expect(released).toEqual([])
    expect(await db.media.get(sharedHash)).toBeTruthy()

    const artistHash = await sha256(artistOnly)
    const releasedAfterArtist = await db.transaction('rw', db.aigcImages, db.artists, db.media, async () => {
      await db.artists.update(4, { mediaHashes: [artistHash] })
      return releaseUnreferenced(db, [sharedHash])
    })
    expect(releasedAfterArtist.map(record => record.hash)).toEqual([sharedHash])
    expect(await db.media.get(sharedHash)).toBeUndefined()
  })
})
