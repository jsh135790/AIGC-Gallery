import type { LibraryDatabase } from '@/lib/db'
import type { AIGCImage, Artist, LegacyArtistFields, LegacyImageFields } from '@/types'
import { hashBlob, isSha256 } from './hash'
import {
  addMissingMedia, browserOriginals, materializeMedia, prepareMedia,
  type OriginalsBackend, type PreparedMedia, type Thumbnailer,
} from './media'

/*
 * v2 → v3 的数据搬迁:原图从行里的 Blob 搬进按内容哈希寻址的 media 表。
 *
 * 这是整个项目里唯一会删用户原图的代码,所以分两段:
 *   第一段只**加**:算哈希、写 media 行、给行补 mediaHash(es),旧字段原样留着;
 *   全库核对通过后,第二段才删旧字段。
 * 任何一步出错,旧数据都还在,下次打开从头再检查一遍、接着做。
 *
 * 进度**从数据推导**,不记标志位:行上没有 mediaHash = 第一段没做完;
 * 行上还有 imageData/images = 第二段没做完。标志位和数据对不上时,信数据。
 */

type LegacyImage = AIGCImage & LegacyImageFields
type LegacyArtist = Artist & LegacyArtistFields

export type UpgradeErrorCode = 'missing-original' | 'verify-failed' | 'insufficient-space' | 'quota'
export class UpgradeError extends Error {
  constructor(public code: UpgradeErrorCode, public details: string[] = []) {
    super([code, ...details].join(': '))
    this.name = 'UpgradeError'
  }
}

export interface UpgradeProgress {
  phase: 'migrating' | 'verifying' | 'cleaning'
  done: number
  total: number
}

export interface UpgradeOptions {
  thumbnailer: Thumbnailer
  backend?: OriginalsBackend
  /** navigator.storage.estimate;给了就先估一下空间,明显不够就不开始(第一段会让浏览器里的原图暂时变成两份) */
  estimate?: () => Promise<StorageEstimate>
  onProgress?: (progress: UpgradeProgress) => void
  batchSize?: number
}

export interface UpgradePlan {
  images: number[]
  artists: number[]
  /** 已搬完但旧字段还在的行,第二段要清 */
  legacyImages: number
  legacyArtists: number
  /** 第一段要新写进 IndexedDB 的原图字节数(上限估计,未计去重) */
  bytes: number
}

const hasLegacyImage = (row: LegacyImage) => row.imageData !== undefined || row.thumbnail !== undefined
const hasLegacyArtist = (row: LegacyArtist) => row.images !== undefined || row.thumbnails !== undefined

export async function inspectUpgrade(db: LibraryDatabase): Promise<UpgradePlan> {
  const plan: UpgradePlan = { images: [], artists: [], legacyImages: 0, legacyArtists: 0, bytes: 0 }
  await db.transaction('r', db.aigcImages, db.artists, async () => {
    await db.aigcImages.each(raw => {
      const row = raw as LegacyImage
      if (!isSha256(row.mediaHash)) {
        plan.images.push(row.id!)
        if (row.imageData instanceof Blob) plan.bytes += row.imageData.size
      }
      if (hasLegacyImage(row)) plan.legacyImages++
    })
    await db.artists.each(raw => {
      const row = raw as LegacyArtist
      // 空数组不进多值索引,只能逐行看是不是数组
      if (!Array.isArray(row.mediaHashes)) {
        plan.artists.push(row.id!)
        for (const blob of row.images ?? []) if (blob instanceof Blob) plan.bytes += blob.size
      }
      if (hasLegacyArtist(row)) plan.legacyArtists++
    })
  })
  return plan
}

export function upgradeNeeded(plan: UpgradePlan) {
  return plan.images.length > 0 || plan.artists.length > 0 || plan.legacyImages > 0 || plan.legacyArtists > 0
}

function isQuotaError(error: unknown) {
  const named = (value: unknown) => (value as { name?: string } | null)?.name === 'QuotaExceededError'
  return named(error) || named((error as { inner?: unknown } | null)?.inner)
}

/**
 * 跑完整个升级。调用方负责持有库的独占锁(maintain / exclusive),
 * 这里不拿锁 —— 恢复备份时已经在锁里,要在同一把锁下接着跑。
 */
export async function upgradeLibrary(db: LibraryDatabase, options: UpgradeOptions): Promise<void> {
  const backend = options.backend ?? browserOriginals
  const batchSize = options.batchSize ?? 20
  const report = options.onProgress ?? (() => {})
  const plan = await inspectUpgrade(db)
  if (!upgradeNeeded(plan)) return

  if (plan.bytes && backend.kind === 'browser' && options.estimate) {
    try {
      const { usage, quota } = await options.estimate()
      if (usage !== undefined && quota !== undefined && quota - usage < plan.bytes * 1.05) {
        throw new UpgradeError('insufficient-space', [String(plan.bytes), String(Math.max(0, quota - usage))])
      }
    } catch (error) {
      if (error instanceof UpgradeError) throw error
      // 估不出来就照常做,真满了由下面的 QuotaExceededError 兜住
    }
  }

  try {
    await migrateRows(db, backend, options.thumbnailer, plan, batchSize, report)
  } catch (error) {
    if (isQuotaError(error)) throw new UpgradeError('quota')
    throw error
  }
  await verifyLibrary(db, backend, report)
  await stripLegacyFields(db, report)
}

async function migrateRows(
  db: LibraryDatabase, backend: OriginalsBackend, thumbnailer: Thumbnailer,
  plan: UpgradePlan, batchSize: number, report: (progress: UpgradeProgress) => void,
) {
  const total = plan.images.length + plan.artists.length
  let done = 0
  const missing: string[] = []

  for (let start = 0; start < plan.images.length; start += batchSize) {
    const rows = await db.aigcImages.bulkGet(plan.images.slice(start, start + batchSize)) as (LegacyImage | undefined)[]
    // 哈希和缩略图都在事务外算:IndexedDB 事务里 await 非 IDB 操作会让事务提前提交
    const prepared: { id: number; media: PreparedMedia }[] = []
    for (const row of rows) {
      if (!row || isSha256(row.mediaHash)) continue
      if (!(row.imageData instanceof Blob)) { missing.push(`aigcImages.${row.id}`); continue }
      const thumbnail = row.thumbnail instanceof Blob && row.thumbnail.size > 0 ? row.thumbnail : undefined
      try {
        prepared.push({ id: row.id!, media: await prepareMedia(db, row.imageData, { thumbnail, thumbnailer }) })
      } catch (error) {
        // 读不出字节(浏览器存储里的 blob 文件丢了或坏了)与「没有原图」同样处理:记下来,不拖垮整批
        if (isQuotaError(error)) throw error
        missing.push(`aigcImages.${row.id}`)
      }
    }
    const records = await materializeMedia(db, backend, prepared.map(item => item.media))
    await db.transaction('rw', db.aigcImages, db.media, async () => {
      await addMissingMedia(db, records)
      for (const { id, media } of prepared) await db.aigcImages.update(id, { mediaHash: media.record.hash })
    })
    done += rows.length
    report({ phase: 'migrating', done, total })
  }

  for (let start = 0; start < plan.artists.length; start += batchSize) {
    const rows = await db.artists.bulkGet(plan.artists.slice(start, start + batchSize)) as (LegacyArtist | undefined)[]
    const prepared: { id: number; media: PreparedMedia[] }[] = []
    for (const row of rows) {
      if (!row || Array.isArray(row.mediaHashes)) continue
      const media: PreparedMedia[] = []
      let broken = false
      for (const [index, blob] of (row.images ?? []).entries()) {
        if (!(blob instanceof Blob)) { missing.push(`artists.${row.id}.${index}`); broken = true; continue }
        try {
          // 画师样图从来没有缩略图,这里补生成
          media.push(await prepareMedia(db, blob, { thumbnailer }))
        } catch (error) {
          if (isQuotaError(error)) throw error
          missing.push(`artists.${row.id}.${index}`)
          broken = true
        }
      }
      // 有样图读不出的画师整行先不搬:只搬一部分会让核对里「样图数对不上」,也会丢掉那张的位置
      if (!broken) prepared.push({ id: row.id!, media })
    }
    const records = await materializeMedia(db, backend, prepared.flatMap(item => item.media))
    await db.transaction('rw', db.artists, db.media, async () => {
      await addMissingMedia(db, records)
      for (const { id, media } of prepared) await db.artists.update(id, { mediaHashes: media.map(item => item.record.hash) })
    })
    done += rows.length
    report({ phase: 'migrating', done, total })
  }

  // 缺原图的行留在第一段之前的状态:不给它编哈希,也不让升级继续去删别的行的旧字段
  if (missing.length) throw new UpgradeError('missing-original', missing)
}

/**
 * 用户在升级卡片上确认后,移除原图已无法读取的记录,让升级能继续。
 * `details` 是 UpgradeError('missing-original') 给出的清单:图片整行移除;画师只去掉那一张样图。
 * 只动仍是旧形状的行 —— 已经搬完的行不可能出现在清单里,这里再守一道。
 * 标签计数不在这里修,下次载入时 reconcileTagsFromImages 会按图片重算。
 */
export async function discardMissingOriginals(db: LibraryDatabase, details: string[]) {
  const imageIds: number[] = []
  const artistSlots = new Map<number, number[]>()
  for (const item of details) {
    const image = /^aigcImages\.(\d+)$/.exec(item)
    if (image) { imageIds.push(Number(image[1])); continue }
    const artist = /^artists\.(\d+)\.(\d+)$/.exec(item)
    if (artist) {
      const id = Number(artist[1])
      artistSlots.set(id, [...(artistSlots.get(id) ?? []), Number(artist[2])])
    }
  }
  await db.transaction('rw', db.aigcImages, db.artists, async () => {
    for (const id of imageIds) {
      const row = await db.aigcImages.get(id)
      if (row && !isSha256(row.mediaHash)) await db.aigcImages.delete(id)
    }
    for (const [id, slots] of artistSlots) {
      const row = await db.artists.get(id) as LegacyArtist | undefined
      if (!row || Array.isArray(row.mediaHashes) || !row.images) continue
      const drop = new Set(slots)
      await db.artists.update(id, { images: row.images.filter((_, index) => !drop.has(index)) } as never)
    }
  })
}

/** 全库核对:每个被引用的哈希都要有 media 行,且原图重读、重算哈希后一致 */
async function verifyLibrary(db: LibraryDatabase, backend: OriginalsBackend, report: (progress: UpgradeProgress) => void) {
  const failures: string[] = []
  const referenced = new Set<string>()
  await db.transaction('r', db.aigcImages, db.artists, async () => {
    await db.aigcImages.each(row => {
      if (isSha256(row.mediaHash)) referenced.add(row.mediaHash)
      else failures.push(`aigcImages.${row.id}`)
    })
    await db.artists.each(raw => {
      const row = raw as LegacyArtist
      if (!Array.isArray(row.mediaHashes) || !row.mediaHashes.every(isSha256)) { failures.push(`artists.${row.id}`); return }
      if (row.images && row.images.length !== row.mediaHashes.length) failures.push(`artists.${row.id}.count`)
      row.mediaHashes.forEach(hash => referenced.add(hash))
    })
  })

  const hashes = [...referenced]
  for (let i = 0; i < hashes.length; i++) {
    const hash = hashes[i]
    const record = await db.media.get(hash)
    if (!record) failures.push(`media.${hash}`)
    else {
      try {
        const original = await backend.read(record)
        if (original.size !== record.size || await hashBlob(original) !== hash) failures.push(`media.${hash}`)
      } catch {
        failures.push(`media.${hash}`)
      }
    }
    report({ phase: 'verifying', done: i + 1, total: hashes.length })
  }
  if (failures.length) throw new UpgradeError('verify-failed', failures)
}

/** 第二段:删旧字段。一个事务做完,要么全删要么全不删 */
async function stripLegacyFields(db: LibraryDatabase, report: (progress: UpgradeProgress) => void) {
  report({ phase: 'cleaning', done: 0, total: 1 })
  await db.transaction('rw', db.aigcImages, db.artists, async () => {
    await db.aigcImages.filter(row => hasLegacyImage(row as LegacyImage)).modify(row => {
      const legacy = row as LegacyImage
      delete legacy.imageData
      delete legacy.thumbnail
    })
    await db.artists.filter(row => hasLegacyArtist(row as LegacyArtist)).modify(row => {
      const legacy = row as LegacyArtist
      delete legacy.images
      delete legacy.thumbnails
    })
  })
  report({ phase: 'cleaning', done: 1, total: 1 })
}
