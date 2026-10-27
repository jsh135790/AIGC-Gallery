import type { PngChunkLike } from '@/lib/parser/png-parser'
import { readPngTextEntries } from '@/lib/parser/png-parser'
import { parseImageMetadata } from '@/lib/parser'
import { parseSDWebUI, splitSDParams, findSDParamLineIndex } from '@/lib/parser/sd-parser'
import { createTextChunk, extractKeyword, isTextLikeChunk } from '@/lib/parser/png-chunks'
import { TRACE_KEYWORD } from '@/lib/parser/trace'
import type { RawMetadataEntry } from '@/types'
import {
  SD_NEGATIVE_ID,
  SD_PROMPT_ID,
  naiChunkGroupOf,
  naiCommentGroupOf,
  pngChunkGroupOf,
  sdGroupOf,
} from './groups'
import type { ScrubField } from './groups'
import {
  PNG_KEEP,
  ScrubError,
  canvasStealthProbe,
  containerOf,
  encodePng,
  readPngChunks,
  scrubPngStealth,
} from './strip'
import type { ScrubOutput, StealthProbe } from './strip'

/*
 * 字段级清除(预设「隐藏提示词」与「自定义」)。只做 SD / NAI 的 PNG。
 *
 * 规矩与编辑器写侧相同:以原始 chunk 表为底,没被点名的东西逐字节不动 ——
 * 一个字段都没删的 parameters / Comment 连重新序列化都不做。不同的是这里**删整个键**,
 * 不置空;不追加追踪 chunk(它会泄露工具名与编辑时间);隐写一律抹掉(只减不留)。
 */

export type SelectiveFormat = 'sd' | 'nai'

/** 字段级清除做不了的原因。批量里这些图会被跳过并标出原因 */
export type SelectiveUnsupportedReason = 'container' | 'comfyui' | 'no-format'

export type FieldInventory =
  | { ok: true; format: SelectiveFormat; fields: ScrubField[] }
  | { ok: false; reason: SelectiveUnsupportedReason }

interface TextChunkInfo {
  chunk: PngChunkLike
  entry: RawMetadataEntry
}

/** 文本块与其解码结果一一对应:readPngTextEntries 按同一个 chunk 顺序逐个产出条目 */
async function pairTextChunks(blob: Blob, chunks: PngChunkLike[]): Promise<TextChunkInfo[]> {
  const entries = await readPngTextEntries(blob)
  const textChunks = chunks.filter(chunk => isTextLikeChunk(chunk.name))
  return textChunks.map((chunk, i) => ({ chunk, entry: entries[i] }))
}

export async function inventoryFields(blob: Blob): Promise<FieldInventory> {
  if ((await containerOf(blob)) !== 'png') return { ok: false, reason: 'container' }

  // 识别口径跟读侧完全一致:能不能字段级清除,看的就是读侧把它认成了什么
  const parsed = await parseImageMetadata(blob)
  const matchedBy = parsed.diagnostics?.matchedBy ?? ''
  if (matchedBy.startsWith('comfyui:')) return { ok: false, reason: 'comfyui' }
  const format: SelectiveFormat | null = matchedBy === 'sd:parameters-chunk'
    ? 'sd'
    : matchedBy === 'nai:description-comment' ? 'nai' : null
  if (!format) return { ok: false, reason: 'no-format' }

  const chunks = readPngChunks(new Uint8Array(await blob.arrayBuffer()))
  const texts = await pairTextChunks(blob, chunks)
  const fields: ScrubField[] = []
  const seen = new Set<string>()
  const add = (field: ScrubField) => {
    if (seen.has(field.id)) return
    seen.add(field.id)
    fields.push(field)
  }

  for (const { entry } of texts) {
    const keyword = entry.keyword
    if (keyword === TRACE_KEYWORD) continue
    if (format === 'sd' && keyword === 'parameters') {
      sdFields(entry.text).forEach(add)
      continue
    }
    if (format === 'nai' && keyword === 'Comment') {
      const comment = parseCommentObject(entry.text)
      if (comment) {
        for (const key of Object.keys(comment)) {
          add({ id: `comment:${key}`, label: key, group: naiCommentGroupOf(key) })
        }
      } else {
        // 解不开的 Comment 没法逐键删,而它多半带着提示词:整块归进正向提示词组
        add({ id: 'chunk:Comment', label: 'Comment', group: 'prompt' })
      }
      continue
    }
    add({
      id: `chunk:${keyword}`,
      label: keyword,
      group: format === 'nai' ? naiChunkGroupOf(keyword) : 'other',
    })
  }

  for (const chunk of chunks) {
    if (PNG_KEEP.has(chunk.name) || isTextLikeChunk(chunk.name)) continue
    add({ id: `png:${chunk.name}`, label: chunk.name, group: pngChunkGroupOf(chunk.name) })
  }

  return { ok: true, format, fields }
}

function sdFields(text: string): ScrubField[] {
  const parsed = parseSDWebUI(text)
  const fields: ScrubField[] = []
  if (parsed.prompt) fields.push({ id: SD_PROMPT_ID, label: 'Prompt', group: 'prompt' })
  if (parsed.negativePrompt) fields.push({ id: SD_NEGATIVE_ID, label: 'Negative prompt', group: 'negative' })
  for (const pair of sdPairs(text)) {
    fields.push(pair.key
      ? { id: `sd:${pair.key}`, label: pair.key, group: sdGroupOf(pair.key), ...(isSteps(pair.key) ? { anchor: true } : {}) }
      // 参数行里没有冒号的碎片:认不出是什么,按未识别处理
      : { id: 'sd:', label: '(…)', group: 'other' })
  }
  return fields
}

function sdPairs(text: string) {
  const index = findSDParamLineIndex(text)
  return index === -1 ? [] : splitSDParams(text.slice(index))
}

function isSteps(key: string): boolean {
  return key.trim().toLowerCase() === 'steps'
}

function parseCommentObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null
  } catch {
    return null
  }
}

/**
 * 按字段 id 删除。`removeIds` 里本图没有的 id 直接忽略(批量时勾选表取的是全批并集)。
 */
export async function scrubFields(
  blob: Blob,
  removeIds: ReadonlySet<string>,
  probe: StealthProbe = canvasStealthProbe
): Promise<ScrubOutput> {
  const inventory = await inventoryFields(blob)
  if (!inventory.ok) throw new ScrubError('unsupported-format', `Field-level scrubbing unavailable: ${inventory.reason}`)

  const present = new Map(inventory.fields.map(field => [field.id, field]))
  const remove = new Set([...removeIds].filter(id => present.has(id)))

  /*
   * NAI 的 signed_hash 是对图片 + 元数据的签名。提示词一改它就失效,而且语义不透明 ——
   * 留着一个对不上的签名没有任何用处,只会让验证工具判成「被篡改」。
   */
  const touchesPrompt = [...remove].some(id => {
    const group = present.get(id)?.group
    return group === 'prompt' || group === 'negative'
  })
  if (inventory.format === 'nai' && touchesPrompt && present.has('comment:signed_hash')) {
    remove.add('comment:signed_hash')
  }

  const chunks = readPngChunks(new Uint8Array(await blob.arrayBuffer()))
  const texts = await pairTextChunks(blob, chunks)
  const textOf = new Map(texts.map(info => [info.chunk, info.entry]))

  const out: PngChunkLike[] = []
  for (const chunk of chunks) {
    if (PNG_KEEP.has(chunk.name)) {
      out.push(chunk)
      continue
    }
    if (!isTextLikeChunk(chunk.name)) {
      if (!remove.has(`png:${chunk.name}`)) out.push(chunk)
      continue
    }

    const entry = textOf.get(chunk)
    const keyword = entry?.keyword ?? extractKeyword(chunk.data)
    if (keyword === TRACE_KEYWORD) continue

    if (inventory.format === 'sd' && keyword === 'parameters' && entry) {
      const next = rebuildSDParameters(entry.text, remove)
      if (next === null) out.push(chunk)
      else if (next) out.push(createTextChunk('parameters', next))
      continue
    }
    if (inventory.format === 'nai' && keyword === 'Comment' && entry && !present.has('chunk:Comment')) {
      const next = rebuildNAIComment(entry.text, remove)
      if (next === null) out.push(chunk)
      else if (next) out.push(createTextChunk('Comment', next))
      continue
    }
    if (!remove.has(`chunk:${keyword}`)) out.push(chunk)
  }

  const stealth = await scrubPngStealth(out, blob, probe)
  return {
    blob: encodePng(stealth.chunks),
    container: 'png',
    removed: [...remove].map(id => present.get(id)!.label),
    stealthWiped: stealth.wiped,
    warnings: [],
  }
}

/**
 * 重建 SD 的 parameters。返回 null = 一个字段都没删,原 chunk 原样保留;返回 '' = 全删光了。
 * 留下来的参数逐项搬原始片段,不重新格式化。
 */
function rebuildSDParameters(text: string, remove: ReadonlySet<string>): string | null {
  const pairs = sdPairs(text)
  const touched = remove.has(SD_PROMPT_ID) || remove.has(SD_NEGATIVE_ID)
    || pairs.some(pair => remove.has(`sd:${pair.key}`))
  if (!touched) return null

  const parsed = parseSDWebUI(text)
  const kept = pairs.filter(pair => !remove.has(`sd:${pair.key}`))
  /*
   * Steps 是参数行的定位锚(读侧靠 `Steps:` 找参数行)。界面上它只能随整组生成参数一起删;
   * 万一调用方只删了它,留着它比把剩下的参数行变成「提示词」强。
   */
  const steps = pairs.find(pair => isSteps(pair.key))
  if (steps && !kept.includes(steps) && kept.some(pair => pair.key)) kept.unshift(steps)
  const stepsIndex = kept.findIndex(pair => isSteps(pair.key))
  if (stepsIndex > 0) kept.unshift(...kept.splice(stepsIndex, 1))

  const lines: string[] = []
  if (!remove.has(SD_PROMPT_ID) && parsed.prompt) lines.push(parsed.prompt)
  if (!remove.has(SD_NEGATIVE_ID) && parsed.negativePrompt) lines.push(`Negative prompt: ${parsed.negativePrompt}`)
  if (kept.length) lines.push(kept.map(pair => pair.text.trim()).join(', '))
  return lines.join('\n')
}

/** 重建 NAI 的 Comment。返回 null = 没删任何键;返回 '' = 删空了,整块不写 */
function rebuildNAIComment(text: string, remove: ReadonlySet<string>): string | null {
  const comment = parseCommentObject(text)
  if (!comment) return null
  const keys = Object.keys(comment).filter(key => remove.has(`comment:${key}`))
  if (!keys.length) return null

  for (const key of keys) delete comment[key]

  // 杂项对象里还嵌着一份 prompt / uc:顶层那份删了而这个对象留着时,把嵌着的也清掉
  const extra = comment.extra_passthrough_testing
  if (extra && typeof extra === 'object' && !Array.isArray(extra)) {
    const next = { ...(extra as Record<string, unknown>) }
    if (keys.includes('prompt') && next.prompt != null) next.prompt = null
    if (keys.includes('uc') && next.uc != null) next.uc = null
    comment.extra_passthrough_testing = next
  }

  return Object.keys(comment).length ? JSON.stringify(comment) : ''
}
