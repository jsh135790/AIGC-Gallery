import { ref, shallowRef } from 'vue'
import { db } from '@/lib/db'
import { generateThumbnail } from '@/lib/parser'
import { libraryCoordinator } from '@/lib/storage/coordination'
import { directorySupport } from '@/lib/storage/directory'
import { readOriginal, readThumbnail, type Thumbnailer } from './media'
import { discardMissingOriginals, upgradeLibrary, UpgradeError, type UpgradeProgress } from './upgrade'
import { LibrarySession } from './session'

/*
 * 应用里「当前这个库」的运行时单例:原图放哪(浏览器 / 文件夹)、缩略图怎么生成、
 * 升级跑到哪了。store 和组件只经这里取原图,不直接碰 media 表的 blob 列。
 *
 * 必须在任何 store 写入之前被导入(main.ts 顶部),否则写入门还没装上。
 */

export const thumbnailer: Thumbnailer = blob => generateThumbnail(blob)

export const librarySession = new LibrarySession({
  db,
  coordinator: libraryCoordinator,
  thumbnailer,
  appVersion: __APP_VERSION__,
  // file:// 下所有本地 HTML 共用一个 origin,存下句柄等于把图库文件夹的写权限交给任意本地页面
  persistHandle: typeof location === 'undefined' || location.protocol !== 'file:',
  folderSupported: typeof window !== 'undefined' && directorySupport() === 'available',
  estimate: estimate(),
})

/** 原图放在哪由会话决定(浏览器 / 已连接的文件夹 / 未连接的文件夹),每次调用现取 */
export function originals() { return librarySession.backend() }

export function getOriginal(hash: string) { return readOriginal(db, originals(), hash) }
export function getThumbnail(hash: string) { return readThumbnail(db, hash) }

// ===== v3 数据升级 =====

/**
 * checking = 正在看库里有没有要搬的(每次启动都会看一遍,通常很快,页面按「加载中」显示);
 * running = 确实在搬,图库页显示进度。分开是为了不让每次启动都闪一下升级提示。
 */
export type UpgradeState = 'idle' | 'checking' | 'running' | 'done' | 'failed'
const state = ref<UpgradeState>('idle')
const progress = shallowRef<UpgradeProgress | null>(null)
const failure = shallowRef<unknown>(null)
let job: Promise<void> | null = null

function estimate() {
  return typeof navigator !== 'undefined' && navigator.storage?.estimate ? () => navigator.storage.estimate() : undefined
}

/**
 * 升级完成后才放行写入。失败时保持失败(不在每次写入时自动重跑整库检查),
 * 等用户在图库页上点「重试」—— 空间不够这类问题,重跑之前得先由人去腾地方。
 */
export function libraryReady(): Promise<void> {
  if (!job) {
    state.value = 'checking'
    failure.value = null
    job = (async () => {
      // 先定模式(文件夹模式要在任何写入之前打开改动记账),再升级,最后接上文件夹
      await librarySession.init()
      await libraryCoordinator.exclusive(() => upgradeLibrary(db, {
        thumbnailer,
        estimate: estimate(),
        onProgress: next => {
          state.value = 'running'
          progress.value = next
        },
      }))
      await librarySession.resume()
    })().then(
      () => { state.value = 'done'; progress.value = null },
      error => {
        console.error('[Library] Upgrade failed:', error)
        state.value = 'failed'
        failure.value = error
        throw error
      },
    )
  }
  return job
}

export function retryUpgrade() {
  if (state.value !== 'failed') return libraryReady()
  job = null
  return libraryReady()
}

/**
 * 升级卡在「原图无法读取」时的出路:用户在卡片上确认后移除那些记录,再重试。
 * 只在这种失败下可用 —— 空间不够、核对不通过都不该靠删数据解决。
 */
export async function discardBrokenAndRetry() {
  const error = failure.value
  if (state.value !== 'failed' || !(error instanceof UpgradeError) || error.code !== 'missing-original') return
  await libraryCoordinator.exclusive(() => discardMissingOriginals(db, error.details))
  return retryUpgrade()
}

export function useLibraryUpgrade() {
  return { state, progress, failure, retry: retryUpgrade, discardBroken: discardBrokenAndRetry }
}

libraryCoordinator.setWriteGate(libraryReady)
// 每次写入提交后约 2 秒合批写回文件夹(浏览器模式下是空操作)
libraryCoordinator.onWrite(() => librarySession.scheduleFlush())
if (typeof document !== 'undefined') {
  // 切走或关页面时立刻写回,尽量不把改动留到下次打开
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') void librarySession.flush()
  })
}
// 启动即开始检查,别等第一次写入:页面挂载时多半已经检查完,不用等
void libraryReady().catch(() => { /* 失败状态已记下,由图库页展示 */ })
