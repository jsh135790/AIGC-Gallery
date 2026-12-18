import { db } from '@/lib/db'
import { generateThumbnail, getTagsFromPrompt, parseImageMetadata } from '@/lib/parser'
import type { DuplicateImport, ImageImport } from '@/stores/aigcStore'
import type { ParsedMetadata } from '@/types'
import { hashBlob } from './hash'
import { findImagesByHash, prepareMedia } from './media'

/*
 * 导入管线:哈希 → 查重 → 缩略图 → 解析元数据 → 可选自动标签 → 媒体。
 * 图库页的上传和画布的「上传结果」共用这一条;门控(要不要先选存储方式、文件夹连没连上)
 * 和提示留在调用处,各自的界面不一样。
 */

export interface ImportOptions {
  folderId: number | null
  nsfw: boolean
  /** 见 useAigcSettings 的 autoParseTags:默认关,自然语言提示词会被切成句子级「标签」 */
  autoTag: boolean
  onProgress?: (done: number, total: number) => void
}

export interface PreparedImports {
  items: ImageImport[]
  /** 图库里已有同一份字节(`existing` 带那一行),或同一批里重复(`existing` 为 null) */
  duplicates: DuplicateImport[]
  failed: number
}

/**
 * 从提示词切出 tag(含 NAI v4 的角色提示词)。
 * 切分规则是「按顶层逗号切」,只对 tag 风格提示词成立,所以由调用方的开关决定调不调。
 */
export function collectAutoTags(meta: ParsedMetadata): string[] {
  const prompts: string[] = []
  if (meta.prompt) prompts.push(meta.prompt)
  if (meta.v4Data) {
    if (meta.v4Data.basePrompt) prompts.push(meta.v4Data.basePrompt)
    for (const char of meta.v4Data.characters) if (char.prompt) prompts.push(char.prompt)
  }
  return prompts.length > 0 ? getTagsFromPrompt(prompts.join(', ')) : []
}

/**
 * 每个文件先只算哈希:图库里已有同一份字节的直接跳过(不解析、不生成缩略图),
 * 同一批里重复的只留第一张。store 在写锁里还会再查一次(另一个标签页可能刚导入过)。
 */
export async function prepareImageImports(files: File[], options: ImportOptions): Promise<PreparedImports> {
  const items: ImageImport[] = []
  const duplicates: DuplicateImport[] = []
  const seen = new Set<string>()
  let failed = 0

  for (let i = 0; i < files.length; i++) {
    const file = files[i]
    let parseUrl: string | undefined
    try {
      const hash = await hashBlob(file)
      const inLibrary = (await findImagesByHash(db, [hash])).get(hash)
      if (inLibrary || seen.has(hash)) {
        duplicates.push({ filename: file.name, existing: inLibrary ?? null })
        continue
      }
      seen.add(hash)

      // 缩略图(顺便量出原图宽高)
      const { blob: thumbnail, width, height } = await generateThumbnail(file)
      // 隐写检测要一个临时 object URL,用完即撤
      parseUrl = URL.createObjectURL(file)
      const meta = await parseImageMetadata(file, parseUrl)

      items.push({
        media: await prepareMedia(db, file, { hash, thumbnail }),
        draft: {
          folderId: options.folderId,
          filename: file.name,
          width,
          height,
          source: meta.source,
          prompt: meta.prompt,
          negativePrompt: meta.negativePrompt,
          parameters: meta.parameters,
          rawMetadata: meta.rawText,
          v4Data: meta.v4Data,
          // 隐写标记要带上,否则编辑器无从知道「写回不会同步隐藏的那一份」
          ...(meta.stealth ? { stealth: true } : {}),
          tags: options.autoTag ? collectAutoTags(meta) : [],
          isFavorite: false,
          ...(options.nsfw ? { nsfw: true } : {}),
        },
      })
    } catch (error) {
      failed += 1
      console.error(`Failed to process ${file.name}:`, error)
    } finally {
      if (parseUrl) URL.revokeObjectURL(parseUrl)
      options.onProgress?.(i + 1, files.length)
    }
  }
  return { items, duplicates, failed }
}
