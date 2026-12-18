import { ref } from 'vue'

const LOCK_NAME = 'aigc-gallery:library-maintenance'
const EPOCH_KEY = 'aigc-gallery:library-epoch'

export class LibraryAccessError extends Error {
  constructor(public code: 'stale-library' | 'coordination-unavailable' | 'folder-not-connected' | 'folder-conflict') {
    super(code)
    this.name = 'LibraryAccessError'
  }
}

export interface KeyValueStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

export class LibraryCoordinator {
  private loadedEpoch: string
  private listeners = new Set<() => void>()
  readonly remoteStale = ref(false)

  constructor(private locks?: LockManager, private storage?: KeyValueStorage) {
    this.loadedEpoch = this.epoch()
  }

  private epoch() {
    try { return this.storage?.getItem(EPOCH_KEY) ?? '' } catch { return '' }
  }

  checkFresh() {
    if (this.epoch() !== this.loadedEpoch) throw new LibraryAccessError('stale-library')
  }

  onStorageChange(key: string | null) {
    if (key === EPOCH_KEY && this.epoch() !== this.loadedEpoch) this.remoteStale.value = true
  }

  onWrite(listener: () => void) {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private gate?: () => Promise<void>

  /**
   * 所有写入(含 store 的 loadAll)先等这道门。目前用来等 v3 数据升级跑完 ——
   * 升级没完成时库里的行还是旧形状,读进内存或写进去都会错。
   * 门在拿锁**之前**等:升级自己要拿同一把独占锁,在锁里等门会死锁。
   */
  setWriteGate(gate: () => Promise<void>) {
    this.gate = gate
  }

  async write<T>(operation: () => Promise<T>): Promise<T> {
    this.checkFresh()
    if (this.gate) {
      await this.gate()
      this.checkFresh()
    }
    const run = async () => {
      // 排队期间可能完成了恢复；不能把旧页面上的 ID 写到新库里。
      this.checkFresh()
      try { return await operation() } finally {
        for (const listener of this.listeners) listener()
      }
    }
    // 老浏览器仍能使用图库；完整备份入口会单独要求跨标签页协调能力。
    // 所有会改变 IndexedDB 的 store 操作都走独占锁。备份的只读快照也要排在
    // 已开始的写入之后，不能用 shared 让两个写入同时穿过一致性边界。
    return this.locks ? this.locks.request(LOCK_NAME, { mode: 'exclusive' }, run) : run()
  }

  async maintain<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!this.locks || !this.storage) throw new LibraryAccessError('coordination-unavailable')
    this.checkFresh()
    return this.locks.request(LOCK_NAME, { mode: 'exclusive', signal }, async () => {
      this.checkFresh()
      signal?.throwIfAborted()
      return operation()
    })
  }

  /**
   * 独占地跑一段库维护(数据升级)。与 maintain 不同:没有 Web Locks 的老浏览器也照跑 ——
   * 那里 write 本来就不加锁,升级不能因为拿不到锁就把整个图库挡在门外。
   */
  async exclusive<T>(operation: () => Promise<T>): Promise<T> {
    return this.locks ? this.locks.request(LOCK_NAME, { mode: 'exclusive' }, operation) : operation()
  }

  invalidateBeforeRestore() {
    if (!this.storage) throw new LibraryAccessError('coordination-unavailable')
    // 必须先使旧页面失效，再提交恢复。即使恢复失败，重新加载旧库也是安全的。
    this.storage.setItem(EPOCH_KEY, crypto.randomUUID())
  }

  acknowledgeFailedRestore() {
    this.adoptEpoch()
  }

  /**
   * 本页自己换掉了工作副本(从文件夹重建、切换库)并已经重新载入内存:
   * 接受新的纪元,别把自己也当成过期页面挡住后续写入。
   */
  adoptEpoch() {
    this.loadedEpoch = this.epoch()
    this.remoteStale.value = false
  }
}

function browserStorage() {
  try { return typeof localStorage === 'undefined' ? undefined : localStorage } catch { return undefined }
}

export const libraryCoordinator = new LibraryCoordinator(
  typeof navigator === 'undefined' ? undefined : navigator.locks,
  browserStorage(),
)

if (typeof window !== 'undefined') {
  window.addEventListener('storage', event => libraryCoordinator.onStorageChange(event.key))
}

export function coordinatedWrite<A extends unknown[], R>(operation: (...args: A) => Promise<R>) {
  return (...args: A) => libraryCoordinator.write(() => operation(...args))
}
