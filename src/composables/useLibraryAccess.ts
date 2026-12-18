import { ref, shallowRef, watch } from 'vue'
import { librarySession } from '@/lib/library/runtime'
import { forgetAllReveals } from './usePrivacyMode'
import { detachEditorFromLibrary } from './useMetadataEditor'
import { detachInspectorFromLibrary } from './useMetadataInspector'
import { detachScrubberFromLibrary } from './useMetadataScrubber'
import { forgetCanvasLocalState } from '@/stores/canvasStore'
import { FolderError } from '@/lib/library/folder'
import { MigrationError, type MigrationOptions, type MigrationProgress } from '@/lib/library/migrate'
import type { PermissionedDirectory } from '@/lib/library/session'
import { LibraryAccessError } from '@/lib/storage/coordination'
import { BackupError } from '@/lib/storage/manifest'

/*
 * 界面这一侧的库会话:选文件夹、连接、出错时说人话。状态本身在 librarySession
 * (lib/library/session.ts)里,这里只是把它交给组件,外加「先选存储方式」的拦截。
 */

/**
 * 文件夹选择器必须在点击处理里同步调用 —— 前面多一个 await,用户激活就可能过期。
 * id 让浏览器记住上次的位置;与备份的 id 分开,免得选库时落到备份目录。
 */
export function pickLibraryFolder(): Promise<PermissionedDirectory> {
  const picker = (window as unknown as {
    showDirectoryPicker(options: { mode: 'readwrite'; id: string }): Promise<PermissionedDirectory>
  }).showDirectoryPicker
  return picker.call(window, { mode: 'readwrite', id: 'aigc-library' })
}

/*
 * 工作副本被整体换掉(切换库、迁移、从文件夹重建)后,行 id 都是自增的,旧 id 在新库里指向别的行。
 * 页面外按 id 记着的状态在这里统一作废;页面自己的选择、详情面板在页面里各自清。
 */
watch(librarySession.generation, () => {
  forgetAllReveals()
  detachEditorFromLibrary()
  detachInspectorFromLibrary()
  detachScrubberFromLibrary()
  forgetCanvasLocalState()
})

/** 选择页弹窗(空库首次写入被拦下时打开) */
const choiceOpen = ref(false)

/**
 * 图库/画师库的写入入口先过这里:空库还没选存储方式时弹选择页并拦下这次操作。
 * 返回 false 表示被拦下,调用方直接返回。
 */
export function requireLibraryChoice() {
  if (!librarySession.needsChoice.value) return true
  choiceOpen.value = true
  return false
}

/** 把库相关的错误映射成 i18n key(`library.error.*`);用户取消返回 null */
export function libraryErrorKey(error: unknown): string | null {
  const name = (error as { name?: string } | null)?.name ?? ''
  if (name === 'AbortError') return null
  if (error instanceof LibraryAccessError || error instanceof MigrationError) return `library.error.${error.code}`
  if (error instanceof FolderError) {
    if (error.code === 'invalid-marker') return 'library.error.not-a-library'
    if (error.code === 'missing-file') return 'library.error.unreadable'
    return `library.error.${error.code}`
  }
  if (error instanceof BackupError && error.code === 'not-empty') return 'library.error.not-empty'
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'library.error.permission'
  if (name === 'QuotaExceededError') return 'library.error.disk-full'
  return 'library.error.io'
}

export function useLibraryAccess() {
  const session = librarySession
  return {
    session,
    mode: session.mode,
    access: session.access,
    folderName: session.folderName,
    problem: session.problem,
    pending: session.pending,
    flushing: session.flushing,
    needsChoice: session.needsChoice,
    rebuildProgress: session.rebuildProgress,
    recentOtherWriter: session.recentOtherWriter,
    refused: session.refused,
    generation: session.generation,
    choiceOpen,
    /** 有记住的句柄就请求授权,没有(file:// 新会话)或选错了就重新选 */
    connect: () => session.connect(session.access.value === 'prompt' && !session.problem.value ? undefined : pickLibraryFolder),
    reselect: () => session.connect(pickLibraryFolder),
  }
}

// ===== 迁移与切换库(设置面板用;状态放模块级,关掉弹窗再打开还能看到进度) =====

export type LibraryJob = 'to-folder' | 'to-browser' | 'open'
const job = ref<LibraryJob | null>(null)
const jobProgress = shallowRef<MigrationProgress | null>(null)
const jobError = ref<string | null>(null)
/** 浏览器库非空时「打开其他库」被拦下:等用户确认已备份、放弃当前库 */
const needsDiscardConfirm = ref(false)
let controller: AbortController | undefined

export interface JobResult { kind: LibraryJob; folderName: string; created?: boolean }

async function runJob(kind: LibraryJob, work: (options: MigrationOptions) => Promise<JobResult>): Promise<JobResult | null> {
  if (job.value) return null
  job.value = kind
  jobProgress.value = null
  jobError.value = null
  controller = new AbortController()
  try {
    const result = await work({ signal: controller.signal, onProgress: progress => { jobProgress.value = progress } })
    needsDiscardConfirm.value = false
    return result
  } catch (error) {
    if (kind === 'open' && error instanceof BackupError && error.code === 'not-empty') needsDiscardConfirm.value = true
    else jobError.value = libraryErrorKey(error)
    return null
  } finally {
    job.value = null
    jobProgress.value = null
    controller = undefined
  }
}

export function useLibraryJobs() {
  const session = librarySession
  return {
    job, progress: jobProgress, errorKey: jobError, needsDiscardConfirm,
    /** 三个入口都必须在点击里直接调用:选择器/授权请求要用户激活 */
    toFolder() {
      if (job.value) return Promise.resolve(null)
      const picking = pickLibraryFolder()
      return runJob('to-folder', async options => {
        const result = await session.migrateToFolder(() => picking, options)
        return { kind: 'to-folder', folderName: result.folderName }
      })
    },
    toBrowser() {
      const folderName = session.folderName.value
      return runJob('to-browser', async options => {
        await session.migrateToBrowser(options)
        return { kind: 'to-browser', folderName }
      })
    },
    openOther(discardCurrent = false) {
      if (job.value) return Promise.resolve(null)
      const picking = pickLibraryFolder()
      return runJob('open', async () => {
        const result = await session.useFolder(() => picking, { discardCurrent })
        return { kind: 'open', folderName: result.folderName, created: result.kind === 'created' }
      })
    },
    cancel: () => controller?.abort(),
    dismissDiscard: () => { needsDiscardConfirm.value = false },
  }
}
