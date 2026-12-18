import { ref } from 'vue'
import { parseBlobMetadata } from '@/lib/parser'
import { parseNovelAIStealth } from '@/lib/parser/nai-parser'
import { parseSDWebUI } from '@/lib/parser/sd-parser'
import { decodeStealthPayload, detectStealthFromImage } from '@/lib/parser/stealth'
import type { StealthChannel } from '@/lib/parser/stealth'
import { prettify } from '@/lib/format'
import type { ImageSource, ParsedMetadata, RawMetadataEntry } from '@/types'

/*
 * 元数据查看器的会话态。
 *
 * 与 useMetadataEditor 同构:模块级单例,切工具 / 跳路由都不清空,只在显式换图时清。
 * 但这里是**只读**的 —— 没有工作态与原始态之分,没有脏态,没有 beforeunload 拦截。
 *
 * 关键取舍:每次都从 blob 现场重新解析,不吃库里存的字段。
 * 库里的行是"当时那个解析器"的产物,而这个工具存在的意义正是看清当前解析器读到了什么。
 */

export interface InspectRequest {
  blob: Blob
  filename?: string
  /** 图库记录 id。有值表示从图库跳来,用于回跳与"只补不覆盖"的回补 */
  imageId?: number
}

export interface InspectorSession {
  filename: string
  blob: Blob
  imageId?: number
  metadata: ParsedMetadata
  /** 解析耗时(ms),诊断层显示 */
  parseMs: number
  /** alpha / RGB 最低位里有没有第二份元数据,与文本块是否一致 */
  stealthCopy: StealthCopy
}

/**
 * 隐写副本的状态。NAI 原生 PNG 文本块与隐写**两份并存**,解析器读到文本块就停了,
 * 于是那份隐写一直看不见 —— 编辑器导出只改文本块、alpha 里留着原始提示词,就是这样漏过去的。
 * - `n/a` 非 PNG
 * - `source` 文本块里没有可识别的元数据,解析结果本身就来自隐写
 * - `none` / `match` / `mismatch` / `unreadable`(魔数对上了但解不开)
 */
export type StealthCopy =
  | { state: 'n/a' | 'source' | 'none' }
  | { state: 'match' | 'mismatch' | 'unreadable'; channel: StealthChannel }

/** 隐写探测走 canvas(任意像素布局都能读),只比对用户最在意的三项 */
async function probeStealthCopy(blob: Blob, metadata: ParsedMetadata): Promise<StealthCopy> {
  if (metadata.diagnostics?.container !== 'png') return { state: 'n/a' }
  if (metadata.stealth) return { state: 'source' }
  const url = URL.createObjectURL(blob)
  try {
    const hit = await detectStealthFromImage(url)
    if (!hit) return { state: 'none' }
    const content = decodeStealthPayload(hit)
    if (!content) return { state: 'unreadable', channel: hit.channel }
    const copy = content.kind === 'nai-json' ? parseNovelAIStealth(content.json) : parseSDWebUI(content.text)
    const same = copy.prompt === metadata.prompt
      && copy.negativePrompt === metadata.negativePrompt
      && String(copy.parameters.seed ?? '') === String(metadata.parameters.seed ?? '')
    return { state: same ? 'match' : 'mismatch', channel: hit.channel }
  } catch {
    return { state: 'none' }
  } finally {
    URL.revokeObjectURL(url)
  }
}

const session = ref<InspectorSession | null>(null)

/** 换了库:解除与图库行的关联(回跳、回补都按 id 找行,新库里同一个 id 是另一张图) */
export function detachInspectorFromLibrary() {
  if (session.value?.imageId !== undefined) session.value = { ...session.value, imageId: undefined }
}
const loading = ref(false)

/** 解析并计时。临时 object URL 的生死由 parseBlobMetadata 自己管 */
async function parseFromBlob(blob: Blob): Promise<{ metadata: ParsedMetadata; parseMs: number }> {
  const started = performance.now()
  const metadata = await parseBlobMetadata(blob)
  return { metadata, parseMs: performance.now() - started }
}

export function useMetadataInspector() {
  const inspect = async (request: InspectRequest): Promise<InspectorSession> => {
    loading.value = true
    try {
      const { metadata, parseMs } = await parseFromBlob(request.blob)
      const next: InspectorSession = {
        filename: request.filename || 'image.png',
        blob: request.blob,
        imageId: request.imageId,
        metadata,
        parseMs,
        stealthCopy: await probeStealthCopy(request.blob, metadata),
      }
      session.value = next
      return next
    } finally {
      loading.value = false
    }
  }

  const clearSession = () => {
    session.value = null
  }

  return { session, loading, inspect, clearSession }
}

// ===== 展示用派生 =====

/** 单条原始条目在表格里的形态 */
export interface EntryRow extends RawMetadataEntry {
  /** JSON 就美化,其他原样。折叠展开后显示这个 */
  pretty: string
  /** 解码后的字符数。与 byteLength 一起看就能发现压缩块 */
  charLength: number
}

export function toEntryRows(entries: RawMetadataEntry[]): EntryRow[] {
  return entries.map(entry => ({
    ...entry,
    pretty: prettify(entry.text),
    charLength: entry.text.length,
  }))
}

/** 状态 → i18n 键 + 语义色。ok 不上色,其余都要显眼 */
export const ENTRY_STATUS_META: Record<RawMetadataEntry['status'], { label: string; tone: string }> = {
  'ok': { label: 'inspector.status.ok', tone: 'text-dim' },
  'encoding-fallback': { label: 'inspector.status.encodingFallback', tone: 'text-warning' },
  'decompress-failed': { label: 'inspector.status.decompressFailed', tone: 'text-destructive' },
  'malformed': { label: 'inspector.status.malformed', tone: 'text-destructive' },
}

/** 识别分支 → 人话。命中未知分支时直接显示原串,不隐藏信息 */
export const MATCHED_BY_LABELS: Record<string, string> = {
  'sd:parameters-chunk': 'inspector.matched.sdParameters',
  'sd:single-chunk-heuristic': 'inspector.matched.sdHeuristic',
  'sd:concatenated-fallback': 'inspector.matched.sdConcatenated',
  'sd:exif-usercomment': 'inspector.matched.sdExif',
  'nai:description-comment': 'inspector.matched.naiChunks',
  'nai:stealth-alpha-lsb': 'inspector.matched.naiStealth',
  'nai:exif-usercomment-json': 'inspector.matched.naiExif',
  'sd:stealth-lsb': 'inspector.matched.sdStealth',
  'comfyui:workflow': 'inspector.matched.comfyWorkflow',
  'comfyui:api': 'inspector.matched.comfyApi',
  'exif-usercomment-unparsed': 'inspector.matched.exifUnparsed',
  'exif-no-usercomment': 'inspector.matched.exifNone',
  'no-known-format': 'inspector.matched.none',
  'unrecognized-container': 'inspector.matched.unknownContainer',
}

/** 隐写副本状态 → i18n 键 + 语义色。`mismatch` 是这一行存在的理由,必须最显眼 */
export const STEALTH_COPY_META: Record<StealthCopy['state'], { label: string; tone: string }> = {
  'n/a': { label: 'inspector.stealthCopy.na', tone: 'text-dim' },
  'source': { label: 'inspector.stealthCopy.source', tone: 'text-dim' },
  'none': { label: 'inspector.stealthCopy.none', tone: 'text-dim' },
  'match': { label: 'inspector.stealthCopy.match', tone: '' },
  'mismatch': { label: 'inspector.stealthCopy.mismatch', tone: 'text-destructive' },
  'unreadable': { label: 'inspector.stealthCopy.unreadable', tone: 'text-warning' },
}

/**
 * 来源 → 全称。编辑器左栏那份 `sourceLabel` 用短写(SD WebUI),两处**刻意不合并**:
 * 这里是宽表头,全称更准确;那里是 224px 窄栏读出,全称会换行。
 */
export const SOURCE_LABELS: Record<ImageSource, string> = {
  sd: 'Stable Diffusion',
  nai: 'NovelAI',
  comfyui: 'ComfyUI',
  unknown: 'Unknown',
}
