import { ref, shallowRef } from 'vue'
import { setFolderTracking, type LibraryDatabase, type MetaEntry } from '@/lib/db'
import { LibraryAccessError, type LibraryCoordinator } from '@/lib/storage/coordination'
import { assertEmptyLibrary } from '@/lib/storage/backup'
import { browserOriginals, type OriginalsBackend, type Thumbnailer } from './media'
import {
  FolderError, FolderLibrary, folderOriginals, LIBRARY_FORMAT, LIBRARY_VERSION,
  type LibraryDirectory, type LibraryMarker,
} from './folder'
import { flushRound, markAllDirty, readFolderSnapshot, replaceWorkingCopy, type FolderSnapshot, type ReadProgress } from './sync'
import { bootstrapArtistPage } from './bootstrap'
import { browserBytesNeeded, copyOriginalsToBrowser, copyOriginalsToFolder, MigrationError, type MigrationOptions } from './migrate'

/*
 * 当前这个库的会话:原图放在哪、文件夹授权到哪一步、什么时候写回、写回撞上别处改动怎么办。
 *
 * 用户拍板的几条在这里落地:
 *   - 文件夹为准,IndexedDB 是工作副本;提交后约 2 秒合批写回
 *   - 任何写入都先连接文件夹(ensureWritable),不存在只留在浏览器里的待写回改动
 *   - 写回前核对修订号,别处写过就停写,等用户选择从文件夹重新载入
 *   - file:// 下不把文件夹句柄存进 IndexedDB(所有本地 HTML 共用一个 origin)
 */

export type LibraryMode = 'browser' | 'folder'
/** granted = 可读写;prompt = 有句柄但本次会话还没授权;missing = 没有句柄(file:// 新会话或从没连过) */
export type FolderAccess = 'granted' | 'prompt' | 'missing'
export type FolderProblem = 'conflict' | 'wrong-library' | 'not-a-library' | 'snapshot' | 'newer-format' | 'unreadable'

/** 浏览器里的目录句柄带权限方法;测试里的内存目录可以不带(视为一直有权限) */
export type PermissionedDirectory = LibraryDirectory & {
  queryPermission?(descriptor: { mode: 'readwrite' }): Promise<PermissionState>
  requestPermission?(descriptor: { mode: 'readwrite' }): Promise<PermissionState>
}

export const DEFAULT_SUBFOLDER = 'AIGC Gallery 图库'
const FLUSH_DELAY = 2000
/** 打开时发现别处在这个时间内写过,就提醒一句(不加占用锁,见计划「单处使用」) */
const RECENT_OTHER_WRITER_MS = 10 * 60 * 1000

const META = {
  mode: 'mode',
  libraryId: 'libraryId',
  knownRevision: 'knownRevision',
  writerId: 'writerId',
  handle: 'folderHandle',
  folderName: 'folderName',
  /** 用户已经选过存储方式(或库本来就不是空的),不再显示选择页 */
  chosen: 'modeChosen',
  /** 迁到文件夹进行中的目标库编号:中途失败后选同一个文件夹可以续迁 */
  migrationTarget: 'migrationTarget',
  /** 迁到文件夹后,第一次完整写回成功时删掉浏览器里的原图 */
  stripOriginals: 'stripOriginals',
} as const

export interface SessionDeps {
  db: LibraryDatabase
  coordinator: LibraryCoordinator
  thumbnailer: Thumbnailer
  appVersion: string
  /** file:// 下为 false:句柄不落库,每个会话重新选文件夹 */
  persistHandle: boolean
  /** 当前浏览器能不能用文件夹模式(Chromium 桌面版 + 安全上下文);不能就不显示选择页 */
  folderSupported: boolean
  estimate?: () => Promise<StorageEstimate>
}

export interface OpenResult { kind: 'created' | 'opened'; folderName: string }

async function permission(handle: PermissionedDirectory, request: boolean): Promise<PermissionState> {
  const method = request ? handle.requestPermission : handle.queryPermission
  return method ? method.call(handle, { mode: 'readwrite' }) : 'granted'
}

function problemOf(error: unknown): FolderProblem | null {
  if (!(error instanceof FolderError)) return null
  switch (error.code) {
    case 'conflict': case 'wrong-library': case 'not-a-library': case 'snapshot': case 'newer-format': return error.code
    case 'invalid-marker': return 'not-a-library'
    case 'missing-file': return 'unreadable'
    default: return null
  }
}

function recentOther(marker: LibraryMarker, writerId: string) {
  return marker.lastWriter !== writerId && Date.now() - Date.parse(marker.updatedAt) < RECENT_OTHER_WRITER_MS
    ? { at: marker.updatedAt }
    : null
}

/** 文件夹模式但还没连上:缩略图照常显示,原图读不到,写入一律先连接 */
const disconnectedOriginals: OriginalsBackend = {
  kind: 'folder',
  async store() { throw new LibraryAccessError('folder-not-connected') },
  async read() { throw new LibraryAccessError('folder-not-connected') },
  async remove() {},
}

export class LibrarySession {
  readonly mode = ref<LibraryMode>('browser')
  readonly access = ref<FolderAccess>('missing')
  readonly folderName = ref('')
  readonly problem = ref<FolderProblem | null>(null)
  /** 还没写回文件夹的行数 */
  readonly pending = ref(0)
  readonly flushing = ref(false)
  readonly lastError = shallowRef<unknown>(null)
  /** 打开时发现别处(另一个浏览器 / 另一台机器)刚写过这个库 */
  readonly recentOtherWriter = shallowRef<{ at: string } | null>(null)
  /** 工作副本被整体换掉一次就 +1;页面看着它重新载入 store */
  readonly generation = ref(0)
  readonly rebuildProgress = shallowRef<ReadProgress | null>(null)
  /** 空库且还没选过存储方式:图库页的空状态显示选择页 */
  readonly needsChoice = ref(false)
  /** 写入因为文件夹没连上被拒一次就 +1,连接条借此提醒一下 */
  readonly refused = ref(0)

  private handle: PermissionedDirectory | null = null
  private folder: FolderLibrary | null = null
  private libraryId = ''
  private writerId = ''
  private timer: ReturnType<typeof setTimeout> | undefined
  private flushJob: Promise<void> | null = null
  private attachJob: Promise<boolean> | null = null
  private initJob: Promise<void> | null = null
  private disposed = false

  constructor(private deps: SessionDeps) {}

  private get db() { return this.deps.db }

  private async getMeta<T>(key: string): Promise<T | undefined> {
    return (await this.db.meta.get(key))?.value as T | undefined
  }

  private async setMeta(entries: Record<string, unknown>) {
    await this.db.meta.bulkPut(Object.entries(entries).map(([key, value]) => ({ key, value })))
  }

  /** 修订号存在 meta 里:同一浏览器的几个标签页共用一份工作副本,也共用这个数 */
  private async knownRevision() {
    return await this.getMeta<number>(META.knownRevision) ?? 0
  }

  backend(): OriginalsBackend {
    if (this.mode.value === 'browser') return browserOriginals
    return this.folder && this.access.value === 'granted' ? folderOriginals(this.folder) : disconnectedOriginals
  }

  /** 后台写入(补尺寸、修标签计数、修孤儿画师)只在不需要用户点一下就能写回时才做 */
  canWriteInBackground() {
    return this.mode.value === 'browser' || (this.access.value === 'granted' && !this.problem.value)
  }

  /** 启动第一步:只读本机记录,定下模式并打开/关闭改动记账。在数据升级之前跑;重复调用只跑一次 */
  init() {
    this.initJob ??= this.runInit()
    return this.initJob
  }

  private async runInit() {
    this.writerId = await this.getMeta<string>(META.writerId) ?? ''
    if (!this.writerId) {
      this.writerId = crypto.randomUUID()
      await this.setMeta({ [META.writerId]: this.writerId })
    }
    if (await this.getMeta<LibraryMode>(META.mode) !== 'folder') {
      this.mode.value = 'browser'
      setFolderTracking(this.db, false)
      if (!await this.getMeta<boolean>(META.chosen)) {
        // 已经有内容的库(老用户、或绕过选择页写过东西)就算选好了浏览器模式
        if (await assertEmptyLibrary(this.db).then(() => true, () => false)) this.needsChoice.value = this.deps.folderSupported
        else await this.setMeta({ [META.chosen]: true })
      }
      return
    }
    this.mode.value = 'folder'
    setFolderTracking(this.db, true)
    this.libraryId = await this.getMeta<string>(META.libraryId) ?? ''
    this.folderName.value = await this.getMeta<string>(META.folderName) ?? ''
    this.pending.value = await this.db.dirty.count()
    const handle = this.deps.persistHandle ? await this.getMeta<PermissionedDirectory>(META.handle) : undefined
    this.handle = handle ?? null
    this.access.value = handle ? 'prompt' : 'missing'
  }

  /**
   * 启动第二步(数据升级之后):已有授权就接上文件夹,必要时从文件夹重建。
   * 只查不请求 —— 请求要用户手势,启动时没有。选过「每次访问都允许」的这里直接是 granted。
   * 不抛错:接不上就停在可浏览、不可写的状态,由连接条说明原因。
   */
  async resume() {
    if (this.mode.value !== 'folder' || !this.handle) return
    try {
      if (await permission(this.handle, false) === 'granted') await this.attach(this.handle)
    } catch (error) {
      this.lastError.value = error
      console.warn('[Folder] Could not reconnect the library folder:', error)
    }
  }

  private attach(handle: PermissionedDirectory): Promise<boolean> {
    this.attachJob ??= this.runAttach(handle).finally(() => { this.attachJob = null })
    return this.attachJob
  }

  /**
   * 拿到可读写的句柄后接上文件夹:核对库编号,比对修订号,必要时从文件夹重建。
   * 返回 true 表示工作副本被整体替换了(内存里的 store 数据已过期)。
   */
  private async runAttach(handle: PermissionedDirectory): Promise<boolean> {
    const folder = new FolderLibrary(handle)
    let marker: LibraryMarker | null
    try {
      marker = await folder.readMarker()
      if (!marker) throw new FolderError('not-a-library')
      if (marker.kind === 'snapshot') throw new FolderError('snapshot')
      if (marker.libraryId !== this.libraryId) throw new FolderError('wrong-library')
    } catch (error) {
      this.problem.value = problemOf(error) ?? 'unreadable'
      throw error
    }

    this.handle = handle
    this.folder = folder
    this.folderName.value = handle.name
    this.access.value = 'granted'
    this.problem.value = null
    this.recentOtherWriter.value = recentOther(marker, this.writerId)

    let rebuilt = false
    if (marker.revision !== await this.knownRevision()) {
      if (marker.lastWriter === this.writerId) {
        // 上次提交成功但没来得及记下修订号(页面恰好在那一刻关了):是自己写的,接着用
        await this.setMeta({ [META.knownRevision]: marker.revision })
      } else if (await this.db.dirty.count() === 0) {
        try {
          await this.rebuild()
        } catch (error) {
          this.problem.value = problemOf(error) ?? 'unreadable'
          throw error
        }
        rebuilt = true
      } else {
        // 别处写过,这边又有没写回的改动:不自动选边,等用户决定
        this.problem.value = 'conflict'
        return false
      }
    }
    this.cleanupThenFlush(folder)
    return rebuilt
  }

  /**
   * 连接条上的按钮。不给 pick:用记住的句柄请求授权;给 pick:重新选文件夹
   * (file:// 新会话、文件夹被移走、选错了库)。必须在点击处理里调用,pick 和
   * requestPermission 之前不能有任何 await,否则用户激活已过期。
   */
  async connect(pick?: () => Promise<PermissionedDirectory>): Promise<{ rebuilt: boolean }> {
    if (this.mode.value !== 'folder') return { rebuilt: false }
    const picking = pick ? pick() : this.handle ? Promise.resolve(this.handle) : null
    if (!picking) throw new LibraryAccessError('folder-not-connected')
    const handle = await picking
    if (await permission(handle, true) !== 'granted') throw new LibraryAccessError('folder-not-connected')
    const rebuilt = await this.attach(handle)
    if (this.deps.persistHandle) await this.setMeta({ [META.handle]: handle, [META.folderName]: handle.name })
    return { rebuilt }
  }

  /**
   * 每个写入操作先调它。已授权直接过;有句柄未授权就当场请求(调用方须在点击处理里、
   * 慢活之前调用);没有句柄或请求被拒,抛错由界面引导去连接。
   */
  async ensureWritable() {
    // 启动时 init 还没跑完就不知道是哪种模式;按浏览器模式放行会让写入漏掉记账
    await this.init()
    if (this.mode.value === 'browser') return
    const refuse = (code: 'folder-not-connected' | 'folder-conflict' | 'stale-library') => {
      this.refused.value++
      return new LibraryAccessError(code)
    }
    if (this.problem.value) throw refuse('folder-conflict')
    if (this.access.value === 'granted') return
    if (!this.handle) throw refuse('folder-not-connected')
    const state = await permission(this.handle, true).catch(() => 'denied' as PermissionState)
    if (state !== 'granted') throw refuse('folder-not-connected')
    // 重建意味着内存里的数据已过期;这次写入不能落在旧数据上
    if (await this.attach(this.handle)) throw refuse('stale-library')
    if (this.problem.value) throw refuse('folder-conflict')
  }

  /**
   * 备份 / 恢复前的同步检查:它们要在同一次点击里打开文件夹选择器,不能先 await 授权。
   * 文件夹模式下原图在库文件夹里,没连上就读不到;有待处理的问题时也不碰它。
   */
  assertFolderUsable() {
    if (this.mode.value !== 'folder') return
    const refuse = (code: 'folder-not-connected' | 'folder-conflict') => {
      this.refused.value++
      return new LibraryAccessError(code)
    }
    if (this.problem.value) throw refuse('folder-conflict')
    if (this.access.value !== 'granted') throw refuse('folder-not-connected')
  }

  /** 选择页上的「存在浏览器里」 */
  async chooseBrowser() {
    await this.setMeta({ [META.chosen]: true })
    this.needsChoice.value = false
  }

  // ===== 写回 =====

  /**
   * 清掉 Chrome 写入中断留下的 *.crswap,再开始写回。清理放在独占锁里:
   * 不能碰到正在写的文件的交换文件。锁是先来先得,排在它后面的写回和写入自然等它做完。
   */
  private cleanupThenFlush(folder: FolderLibrary) {
    void this.deps.coordinator.exclusive(() => folder.cleanupSwapFiles())
      .catch(error => console.warn('[Folder] Swap cleanup failed:', error))
      .finally(() => this.scheduleFlush(0))
  }

  /** 写入提交后调用(挂在 coordinator.onWrite 上) */
  scheduleFlush(delay = FLUSH_DELAY) {
    if (this.mode.value !== 'folder' || this.disposed) return
    clearTimeout(this.timer)
    this.timer = setTimeout(() => { void this.flush() }, delay)
  }

  /** 停掉排着的写回并等正在跑的那轮结束(测试收尾、热更新替换模块时用) */
  async dispose() {
    this.disposed = true
    clearTimeout(this.timer)
    await this.flushJob
  }

  /** 立即写回全部待写改动。页面隐藏时也调它,尽量别把改动留到下次 */
  flush(): Promise<void> {
    if (this.mode.value !== 'folder') return Promise.resolve()
    clearTimeout(this.timer)
    this.flushJob ??= this.runFlush().finally(() => { this.flushJob = null })
    return this.flushJob
  }

  private async runFlush() {
    if (!this.folder || this.access.value !== 'granted' || this.problem.value) {
      this.pending.value = await this.db.dirty.count()
      return
    }
    this.flushing.value = true
    try {
      for (;;) {
        // 一轮一把锁:大批导入分成多轮,中间放其他写入进来
        const result = await this.deps.coordinator.exclusive(async () => {
          const round = await flushRound(this.db, this.folder!, {
            libraryId: this.libraryId,
            expectedRevision: await this.knownRevision(),
            writer: this.writerId,
            appVersion: this.deps.appVersion,
          })
          if (round.processed) await this.setMeta({ [META.knownRevision]: round.revision })
          return round
        })
        this.pending.value = result.remaining
        if (!result.remaining) break
      }
      this.lastError.value = null
      if (await this.getMeta<boolean>(META.stripOriginals)) await this.stripBrowserOriginals()
    } catch (error) {
      this.lastError.value = error
      const problem = problemOf(error)
      if (problem) this.problem.value = problem
      else if ((error as { name?: string } | null)?.name === 'NotAllowedError') {
        // 授权被收回(在浏览器设置里撤销,或会话授权过期):等下次点击重新请求
        this.access.value = 'prompt'
      }
      console.error('[Folder] Write-back failed:', error)
      this.pending.value = await this.db.dirty.count()
    } finally {
      this.flushing.value = false
    }
  }

  /**
   * 迁到文件夹后的收尾:原图在迁移时已逐个落盘核对过,记录也已完整写回一次,
   * 浏览器里那份原图可以删了(缩略图留着,未授权时照样显示网格)。
   */
  private async stripBrowserOriginals() {
    const db = this.db
    await this.deps.coordinator.exclusive(() => db.transaction('rw', db.media, db.dirty, db.meta, async () => {
      // 显式带上 dirty:去掉 blob 不改变文件夹里的任何东西,不记账
      await db.media.toCollection().modify(row => { delete row.blob })
      await db.meta.delete(META.stripOriginals)
    }))
  }

  /** 冲突时的出路:丢弃本机未写回的改动,按文件夹重建。返回丢掉了几条 */
  async discardLocalAndReload(): Promise<{ discarded: number }> {
    if (!this.folder || this.access.value !== 'granted') throw new LibraryAccessError('folder-not-connected')
    const discarded = await this.db.dirty.count()
    await this.rebuild()
    this.problem.value = null
    return { discarded }
  }

  private async readSnapshot(folder: FolderLibrary) {
    this.rebuildProgress.value = { done: 0, total: 0 }
    try {
      return await readFolderSnapshot(folder, {
        thumbnailer: this.deps.thumbnailer,
        onProgress: progress => { this.rebuildProgress.value = progress },
      })
    } finally {
      this.rebuildProgress.value = null
    }
  }

  private async rebuild() {
    await this.replace(await this.readSnapshot(this.folder!))
  }

  /**
   * 整体替换工作副本,连同 meta(修订号,切库时还有库编号和模式)在同一个事务里。
   * 别的标签页手里的 ID 全部作废,和恢复备份走同一套纪元失效;本页接受新纪元,
   * 由 generation 通知页面重新载入。
   */
  private async replace(snapshot: FolderSnapshot, meta: Record<string, unknown> = {}) {
    await this.underNewEpoch(() => replaceWorkingCopy(this.db, snapshot, toMeta({
      ...meta, [META.knownRevision]: snapshot.marker.revision,
    })))
    this.pending.value = 0
  }

  /**
   * 换库、换模式都走这里:独占锁 + 让其他标签页失效。模式和改动记账开关是每个标签页
   * 内存里的状态,别的标签页不知道换了模式,就会继续写不记账的行、把原图写进浏览器 ——
   * 只能让它们失效、重新载入后按新模式启动。
   */
  private async underNewEpoch(operation: () => Promise<void>) {
    const { coordinator } = this.deps
    await coordinator.maintain(async () => {
      coordinator.invalidateBeforeRestore()
      await operation()
    })
    coordinator.adoptEpoch()
    this.generation.value++
  }

  private folderMeta(handle: PermissionedDirectory, libraryId: string): Record<string, unknown> {
    return {
      [META.mode]: 'folder',
      [META.libraryId]: libraryId,
      [META.folderName]: handle.name,
      ...(this.deps.persistHandle ? { [META.handle]: handle } : {}),
    }
  }

  // ===== 建库 / 打开库 / 切换库 =====

  /**
   * 「选文件夹新建库」「打开已有库文件夹」「切换到别的库」共用的入口(在点击里调用,先 pick):
   * 选中的文件夹有库标记 → 打开;为空 → 直接建;否则在里面建子文件夹,不往别人的文件堆里撒文件。
   *
   * 浏览器模式下当前库必须是空的(非空的先走迁移);文件夹模式下当前库必须已经全部写回 ——
   * 工作副本只是缓存,写回干净就可以直接换掉。
   */
  async useFolder(pick: () => Promise<PermissionedDirectory>, { discardCurrent = false } = {}): Promise<OpenResult> {
    const handle = await pick()
    if (await permission(handle, true) !== 'granted') throw new LibraryAccessError('folder-not-connected')
    await this.assertReplaceable(discardCurrent)

    const target = await resolveTarget(handle, () => true)
    const result = target.marker
      ? await this.openExisting(target.handle, target.marker)
      : await this.createIn(target.handle, discardCurrent)
    this.needsChoice.value = false
    return result
  }

  /**
   * 浏览器模式下当前库必须是空的(非空的先迁移);用户在设置里确认「已备份、放弃当前库」
   * 时 discardCurrent 放行。文件夹模式下当前库必须已经全部写回。
   */
  private async assertReplaceable(discardCurrent: boolean) {
    if (this.mode.value === 'browser') {
      if (!discardCurrent) await assertEmptyLibrary(this.db)
      return
    }
    await this.flush()
    if (await this.db.dirty.count()) {
      throw new LibraryAccessError(this.problem.value ? 'folder-conflict' : 'folder-not-connected')
    }
  }

  private async createIn(handle: PermissionedDirectory, discardCurrent = false): Promise<OpenResult> {
    const libraryId = crypto.randomUUID()
    const marker: LibraryMarker = {
      format: LIBRARY_FORMAT, version: LIBRARY_VERSION, kind: 'library', libraryId, revision: 0,
      appVersion: this.deps.appVersion, updatedAt: new Date().toISOString(), lastWriter: this.writerId,
    }
    // 先让文件夹成为库,再让工作副本指向它:中途失败时最多留下一个空库文件夹
    await new FolderLibrary(handle).writeMarker(marker)
    const clear = this.mode.value === 'folder' || discardCurrent
    const db = this.db
    await this.underNewEpoch(() => db.transaction('rw', [db.meta, db.dirty, db.artists, db.artistPages, db.aigcImages, db.aigcFolders, db.tags, db.media, db.canvases], async () => {
      // 文件夹模式下换到新库:旧库已全部写回,工作副本清空即可
      if (clear) {
        await Promise.all([db.artists.clear(), db.artistPages.clear(), db.aigcImages.clear(), db.aigcFolders.clear(), db.tags.clear(), db.media.clear(), db.canvases.clear(), db.dirty.clear()])
      }
      // 文件夹库建好就带着默认分组,之后没连上文件夹时也不必补建
      if (await db.artistPages.count() === 0) await db.artistPages.add(bootstrapArtistPage())
      await db.meta.bulkPut(toMeta({ ...this.folderMeta(handle, libraryId), [META.knownRevision]: 0 }))
      // 按「全部待写回」走一次正常写回,写回路径只有一条
      await markAllDirty(db)
    }))
    this.adoptFolderMode(handle, libraryId)
    this.recentOtherWriter.value = null
    await this.flush()
    return { kind: 'created', folderName: handle.name }
  }

  private async openExisting(handle: PermissionedDirectory, marker: LibraryMarker): Promise<OpenResult> {
    if (marker.kind === 'snapshot') throw new FolderError('snapshot')
    // 先读完整个文件夹再动工作副本:读失败时当前库原样不动
    const snapshot = await this.readSnapshot(new FolderLibrary(handle))
    await this.replace(snapshot, this.folderMeta(handle, marker.libraryId))
    this.adoptFolderMode(handle, marker.libraryId)
    this.recentOtherWriter.value = recentOther(marker, this.writerId)
    return { kind: 'opened', folderName: handle.name }
  }

  // ===== 模式迁移 =====

  /**
   * 浏览器库 → 文件夹库。整个过程持独占锁(期间其他写入等着):先把每份原图写进文件夹并
   * 读回核对,全部通过后才在一个事务里切模式、把整库标为待写回;第一次完整写回成功后再删
   * 浏览器里的原图。中途失败或取消:还是原来的浏览器库,下次选同一个文件夹接着迁。
   */
  async migrateToFolder(pick: () => Promise<PermissionedDirectory>, options: MigrationOptions = {}): Promise<OpenResult> {
    const handle = await pick()
    if (await permission(handle, true) !== 'granted') throw new LibraryAccessError('folder-not-connected')
    if (this.mode.value !== 'browser') throw new FolderError('occupied')
    const resumeId = await this.getMeta<string>(META.migrationTarget)
    // 只接受空文件夹或上次没迁完的那个库;已经是别的库就不往里迁
    const target = await resolveTarget(handle, marker => marker.libraryId === resumeId && marker.revision === 0)
    if (target.marker && target.marker.libraryId !== resumeId) throw new FolderError('occupied')
    const libraryId = target.marker ? resumeId! : crypto.randomUUID()
    const folder = new FolderLibrary(target.handle)
    const db = this.db
    const { coordinator } = this.deps

    await coordinator.maintain(async () => {
      if (!target.marker) {
        await folder.writeMarker({
          format: LIBRARY_FORMAT, version: LIBRARY_VERSION, kind: 'library', libraryId, revision: 0,
          appVersion: this.deps.appVersion, updatedAt: new Date().toISOString(), lastWriter: this.writerId,
        })
        await this.setMeta({ [META.migrationTarget]: libraryId })
      }
      await copyOriginalsToFolder(db, folder, options)
      options.signal?.throwIfAborted()
      coordinator.invalidateBeforeRestore()
      await db.transaction('rw', [db.meta, db.dirty, db.artists, db.artistPages, db.aigcImages, db.aigcFolders, db.tags, db.media, db.canvases], async () => {
        if (await db.artistPages.count() === 0) await db.artistPages.add(bootstrapArtistPage())
        await db.meta.bulkPut(toMeta({
          ...this.folderMeta(target.handle, libraryId),
          [META.knownRevision]: 0, [META.stripOriginals]: true, [META.chosen]: true,
        }))
        await db.meta.delete(META.migrationTarget)
        await markAllDirty(db)
      })
    }, options.signal)
    coordinator.adoptEpoch()
    this.generation.value++
    this.adoptFolderMode(target.handle, libraryId)
    this.needsChoice.value = false
    this.recentOtherWriter.value = null
    await this.flush()
    return { kind: 'created', folderName: target.handle.name }
  }

  /**
   * 文件夹库 → 浏览器库:把原图读回 IndexedDB 并核对,然后切回浏览器模式。
   * 文件夹原样保留,仍是一个完整的库,以后可以再打开。必须先连上文件夹、写回干净。
   */
  async migrateToBrowser(options: MigrationOptions = {}) {
    if (this.mode.value !== 'folder') return
    await this.ensureWritable()
    await this.flush()
    if (await this.db.dirty.count()) {
      throw new LibraryAccessError(this.problem.value ? 'folder-conflict' : 'folder-not-connected')
    }
    const needed = await browserBytesNeeded(this.db)
    const estimate = await this.deps.estimate?.().catch(() => undefined)
    if (estimate?.quota !== undefined && estimate.usage !== undefined && estimate.quota - estimate.usage < needed * 1.05) {
      throw new MigrationError('insufficient-space', [String(needed)])
    }
    const db = this.db
    const folder = this.folder!
    const { coordinator } = this.deps
    await coordinator.maintain(async () => {
      await copyOriginalsToBrowser(db, folder, options)
      options.signal?.throwIfAborted()
      coordinator.invalidateBeforeRestore()
      await db.transaction('rw', db.meta, db.dirty, async () => {
        // 锁外那一小段里别的标签页写进来的改动也在工作副本里,随浏览器库留下,不必再写回
        await db.dirty.clear()
        await db.meta.bulkDelete([META.libraryId, META.knownRevision, META.handle, META.folderName, META.stripOriginals])
        await db.meta.bulkPut(toMeta({ [META.mode]: 'browser', [META.chosen]: true }))
      })
    }, options.signal)
    coordinator.adoptEpoch()
    this.generation.value++
    clearTimeout(this.timer)
    setFolderTracking(db, false)
    this.mode.value = 'browser'
    this.handle = null
    this.folder = null
    this.libraryId = ''
    this.folderName.value = ''
    this.access.value = 'missing'
    this.problem.value = null
    this.pending.value = 0
    this.recentOtherWriter.value = null
  }

  /** 库与模式已落盘(meta),本页内存跟上 */
  private adoptFolderMode(handle: PermissionedDirectory, libraryId: string) {
    this.libraryId = libraryId
    this.handle = handle
    this.folder = new FolderLibrary(handle)
    this.folderName.value = handle.name
    this.access.value = 'granted'
    this.problem.value = null
    this.mode.value = 'folder'
    setFolderTracking(this.db, true)
  }
}

/**
 * 选中的文件夹落到哪:有库标记就是它;空的直接用;否则在里面找/建「AIGC Gallery 图库」
 * 子文件夹 —— 不往别人的文件堆里撒文件。子文件夹里已有库标记且 acceptMarker 认可就用它。
 */
async function resolveTarget(
  handle: PermissionedDirectory,
  acceptMarker: (marker: LibraryMarker) => boolean,
): Promise<{ handle: PermissionedDirectory; marker: LibraryMarker | null }> {
  const picked = new FolderLibrary(handle)
  const marker = await picked.readMarker()
  if (marker) return { handle, marker }
  if (await picked.isEmpty()) return { handle, marker: null }
  for (let index = 1; index < 100; index++) {
    const name = index === 1 ? DEFAULT_SUBFOLDER : `${DEFAULT_SUBFOLDER} (${index})`
    if (!await picked.hasEntry(name)) return { handle: await handle.getDirectoryHandle(name, { create: true }) as PermissionedDirectory, marker: null }
    const child = await handle.getDirectoryHandle(name).catch(() => null) as PermissionedDirectory | null
    if (!child) continue // 同名的是文件
    const childMarker = await new FolderLibrary(child).readMarker().catch(() => null)
    if (childMarker && acceptMarker(childMarker)) return { handle: child, marker: childMarker }
    if (!childMarker && await new FolderLibrary(child).isEmpty()) return { handle: child, marker: null }
  }
  throw new FolderError('not-a-library', ['no free subfolder name'])
}

function toMeta(entries: Record<string, unknown>): MetaEntry[] {
  return Object.entries(entries).map(([key, value]) => ({ key, value }))
}
