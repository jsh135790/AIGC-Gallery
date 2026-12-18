import { DEFAULT_SWATCH } from '@/lib/colors'
import type { ArtistPage } from '@/types'

/**
 * 程序自动建的「默认分组」。画师库至少要有一个分组;这一条不算用户数据
 * (见 backup.ts 的 isInitialArtistPage),空库判断会容忍它。
 * createdAt 与 updatedAt 必须相等 —— 那是「从没被编辑过」的判据。
 */
export function bootstrapArtistPage(now = new Date()): Omit<ArtistPage, 'id'> {
  return {
    name: '默认分组',
    isBootstrap: true,
    color: DEFAULT_SWATCH,
    icon: 'Folder',
    sortOrder: 0,
    createdAt: now,
    updatedAt: now,
  }
}
