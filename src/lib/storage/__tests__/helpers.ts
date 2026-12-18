import type { BackupDirectory, BackupFileHandle, BackupWritable } from '../directory'
import { resolveFile, writeFile } from '../directory'
import type { KeyValueStorage } from '../coordination'
import { validateManifest, type BackupFile, type BackupManifestV1 } from '../manifest'
import { readSettings } from '../settings'
import type { LibraryDatabase } from '@/lib/db'
import { mediaExtension } from '@/lib/library/media'

export class MemoryStorage implements KeyValueStorage {
  data = new Map<string, string>()
  failKey = ''
  getItem(key: string) { return this.data.get(key) ?? null }
  setItem(key: string, value: string) {
    if (key === this.failKey) throw new DOMException('Quota full', 'QuotaExceededError')
    this.data.set(key, value)
  }
  removeItem(key: string) {
    if (key === this.failKey) throw new DOMException('Quota full', 'QuotaExceededError')
    this.data.delete(key)
  }
}

export class MemoryFile implements BackupFileHandle {
  data = new Blob([])
  constructor(public name: string, private root: MemoryDirectory) {}
  async getFile() { return new File([this.data], this.name) }
  async createWritable(): Promise<BackupWritable> {
    let next = this.data
    return {
      write: async data => {
        if (this.root.failure) throw this.root.failure
        this.root.countDown()
        next = data instanceof Blob ? data : new Blob([data])
      },
      close: async () => { this.data = this.root.corrupt ? new Blob(['corrupt']) : next },
      abort: async () => {},
    }
  }
}
export class MemoryDirectory implements BackupDirectory {
  directories = new Map<string, MemoryDirectory>()
  files = new Map<string, MemoryFile>()
  failure?: Error
  corrupt = false
  /** 再成功写入/删除这么多次之后开始失败(模拟写回中途磁盘满);undefined = 不失败 */
  failAfter?: number
  countDown() {
    if (this.failAfter === undefined) return
    if (this.failAfter <= 0) throw new DOMException('disk full', 'QuotaExceededError')
    this.failAfter--
  }
  constructor(public name = 'root', private root: MemoryDirectory = undefined!) { this.root ||= this }
  async getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<MemoryDirectory> {
    if (this.root.failure?.name === 'NotAllowedError') throw this.root.failure
    if (!this.directories.has(name)) {
      if (!options?.create) throw new DOMException(name, 'NotFoundError')
      this.directories.set(name, new MemoryDirectory(name, this.root))
    }
    return this.directories.get(name)!
  }
  async getFileHandle(name: string, options?: { create?: boolean }): Promise<MemoryFile> {
    if (this.directories.has(name)) throw new DOMException(name, 'TypeMismatchError')
    if (!this.files.has(name)) {
      if (!options?.create) throw new DOMException(name, 'NotFoundError')
      this.files.set(name, new MemoryFile(name, this.root))
    }
    return this.files.get(name)!
  }
  async removeEntry(name: string) {
    if (this.root.failure?.name === 'NotAllowedError') throw this.root.failure
    this.root.countDown()
    if (!this.files.delete(name) && !this.directories.delete(name)) throw new DOMException(name, 'NotFoundError')
  }
  async *keys() {
    yield* [...this.directories.keys(), ...this.files.keys()]
  }
  /** 测试用:按路径读文件文本,不存在返回 null */
  async text(path: string): Promise<string | null> {
    const parts = path.split('/')
    let dir: MemoryDirectory = this
    for (const part of parts.slice(0, -1)) {
      const next = dir.directories.get(part)
      if (!next) return null
      dir = next
    }
    const file = dir.files.get(parts[parts.length - 1])
    return file ? file.data.text() : null
  }
}

/** FIFO、共享/独占与排队取消均模拟，测试恢复是否阻止旧写入，而非只验证函数调用。 */
export function memoryLocks(): LockManager {
  type Request = { mode: string; signal?: AbortSignal; run: () => void; cancel: () => void }
  const queue: Request[] = []
  let active = 0
  let exclusive = false
  const pump = () => {
    if (exclusive) return
    while (queue.length) {
      const next = queue[0]
      if (next.mode === 'exclusive' && active) return
      queue.shift()
      if (next.signal?.aborted) { next.cancel(); continue }
      active++
      exclusive = next.mode === 'exclusive'
      next.run()
      if (exclusive) return
    }
  }
  return {
    request: (_name: string, options: LockOptions, callback: () => Promise<unknown>) => new Promise<unknown>((resolve, reject) => {
      const item: Request = {
        mode: options.mode ?? 'exclusive', signal: options.signal,
        cancel: () => reject(options.signal?.reason),
        run: () => {
          options.signal?.removeEventListener('abort', abort)
          Promise.resolve().then(callback).then(resolve, reject).finally(() => { active--; exclusive = false; pump() })
        },
      }
      const abort = () => {
        const index = queue.indexOf(item)
        if (index >= 0) { queue.splice(index, 1); item.cancel(); pump() }
      }
      options.signal?.addEventListener('abort', abort, { once: true })
      queue.push(item)
      pump()
    }),
  } as LockManager
}

export function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

/**
 * v1 备份的写法(v4.0.0 之前的「备份到文件夹」),只留作测试夹具:v1 现在只读,
 * 恢复路径必须一直能读旧版本写出来的备份。从 v3 形状的库(原图在 media 表)导出。
 */
export async function writeV1Backup(db: LibraryDatabase, storage: KeyValueStorage, parent: BackupDirectory) {
  const createdAt = new Date().toISOString()
  const [artists, artistPages, aigcImages, aigcFolders, tags, mediaRows] = await Promise.all([
    db.artists.toArray(), db.artistPages.toArray(), db.aigcImages.toArray(), db.aigcFolders.toArray(), db.tags.toArray(), db.media.toArray(),
  ])
  const media = new Map(mediaRows.map(record => [record.hash, record]))
  // 旧写法用 crypto.subtle 整块算哈希;夹具照旧,恢复侧的分块 hashBlob 才是真的在和它对账
  const sha256 = async (blob: Blob) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())),
    byte => byte.toString(16).padStart(2, '0')).join('')
  const pending: { blob: Blob; file: BackupFile }[] = []
  const register = async (blob: Blob, base: string) => {
    const path = `${base}.${await mediaExtension(blob)}`
    const file: BackupFile = { path, type: blob.type, size: blob.size, sha256: await sha256(blob) }
    if (blob instanceof File) { file.name = blob.name; file.lastModified = blob.lastModified }
    pending.push({ blob, file })
    return path
  }
  const strip = (row: object) => {
    const copy = { ...row } as Record<string, unknown>
    for (const key of ['mediaHash', 'mediaHashes', 'imageData', 'thumbnail', 'images', 'thumbnails']) delete copy[key]
    return copy
  }
  const artistRows = []
  for (const row of artists) {
    const images: string[] = []
    for (const [index, hash] of row.mediaHashes.entries()) images.push(await register(media.get(hash)!.blob!, `artists/${row.id}-${index + 1}`))
    artistRows.push({ ...strip(row), images, thumbnails: [] })
  }
  const imageRows = []
  for (const row of aigcImages) {
    const record = media.get(row.mediaHash)!
    imageRows.push({ ...strip(row), imageData: await register(record.blob!, `aigc/${row.id}`), thumbnail: await register(record.thumb, `thumbnails/${row.id}`) })
  }
  const manifest: BackupManifestV1 = JSON.parse(JSON.stringify({
    format: 'aigc-gallery-backup', version: 1, complete: true, appVersion: '3.9.0', createdAt,
    tables: { artists: artistRows, artistPages, aigcImages: imageRows, aigcFolders, tags }, settings: readSettings(storage),
    files: pending.map(item => item.file),
  }))
  validateManifest(manifest)
  const directory = await parent.getDirectoryHandle(`backup-v1-${crypto.randomUUID().slice(0, 8)}`, { create: true })
  for (const { blob, file } of pending) await writeFile(await resolveFile(directory, file.path, true), blob)
  await writeFile(await directory.getFileHandle('index.json', { create: true }), JSON.stringify(manifest, null, 2))
  return { directory, manifest }
}
