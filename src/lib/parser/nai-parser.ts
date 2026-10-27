import type { ParsedMetadata, ImageParameters, PngTextChunk, NAIv4Data, NAICharacterPrompt, NAICharacterCenter, ParseReport } from '@/types'
import { TRACE_KEYWORD } from './trace'

// ===== NovelAI v4 Character Prompt Helpers =====

/**
 * Safely parse a value that may be a JSON string or already an object.
 */
function parseMaybeJson(val: unknown): Record<string, unknown> | null {
  if (!val) return null
  if (typeof val === 'string') {
    try {
      return JSON.parse(val)
    } catch {
      return null
    }
  }
  if (typeof val === 'object') return val as Record<string, unknown>
  return null
}

/**
 * Extract NovelAI v4 multi-character prompt data from Comment JSON.
 * Returns null if no v4_prompt / v4_negative_prompt fields are present.
 */
function parseNAIv4(commentJson: Record<string, unknown>): NAIv4Data | null {
  const p = parseMaybeJson(commentJson.v4_prompt)
  const n = parseMaybeJson(commentJson.v4_negative_prompt)

  if (!p && !n) return null

  const result: NAIv4Data = {
    basePrompt: '',
    baseNegative: '',
    characters: [],
    useOrder: false,
    useCoords: false,
    legacyUc: false,
  }

  // Extract base prompts and meta flags
  if (p) {
    const caption = p.caption as Record<string, unknown> | undefined
    if (caption) {
      result.basePrompt = String(caption.base_caption || '')
    }
    result.useOrder = !!p.use_order
    result.useCoords = !!p.use_coords
  }

  if (n) {
    const caption = n.caption as Record<string, unknown> | undefined
    if (caption) {
      result.baseNegative = String(caption.base_caption || '')
    }
    result.legacyUc = !!n.legacy_uc
  }

  // Extract per-character captions
  const pCaption = p?.caption as Record<string, unknown> | undefined
  const nCaption = n?.caption as Record<string, unknown> | undefined
  const pChars = pCaption && Array.isArray(pCaption.char_captions) ? pCaption.char_captions : []
  const nChars = nCaption && Array.isArray(nCaption.char_captions) ? nCaption.char_captions : []
  const maxLen = Math.max(pChars.length, nChars.length)

  for (let i = 0; i < maxLen; i++) {
    const pc = (pChars[i] as Record<string, unknown>) || {}
    const nc = (nChars[i] as Record<string, unknown>) || {}
    const rawCenters = Array.isArray(pc.centers) ? pc.centers : Array.isArray(nc.centers) ? nc.centers : []
    const centers: NAICharacterCenter[] = rawCenters.map((pt: Record<string, unknown>) => ({
      x: typeof pt.x === 'number' ? pt.x : Number(pt.x) || 0,
      y: typeof pt.y === 'number' ? pt.y : Number(pt.y) || 0,
    }))

    const character: NAICharacterPrompt = {
      idx: i + 1,
      prompt: String(pc.char_caption || ''),
      negative: String(nc.char_caption || ''),
      centers,
    }
    result.characters.push(character)
  }

  return result
}

/**
 * Comment JSON 里已有专门归宿的键 —— 归一化后不能再原样透传一份,
 * 否则 UI 上会出现 `cfgScale` 与 `scale` 并列这种自相矛盾的展示。
 */
const NAI_CONSUMED_KEYS = new Set([
  'prompt',              // → 顶层 prompt(Description chunk 优先)
  'uc',                  // → negativePrompt
  'steps', 'sampler', 'scale', 'seed',
  'width', 'height',     // → size
  'model', 'source',     // → model
  'v4_prompt', 'v4_negative_prompt', // → v4Data
])

/**
 * Parse NovelAI format metadata from PNG text chunks.
 * NovelAI stores: Description (prompt) and Comment (JSON with uc, steps, etc.)
 * Supports v4 multi-character prompts via v4_prompt / v4_negative_prompt fields.
 *
 * 已知键归一化,**其余键一律原样透传**进 parameters。展示层已经在遍历 parameters,
 * 所以这一条就是"NAI 加了新字段时 UI 自动跟上"的落点 —— 之前卡在只放 11 个键进去。
 */
export function parseNovelAI(chunks: PngTextChunk[], report?: ParseReport): ParsedMetadata {
  let prompt = ''
  let negativePrompt = ''
  const parameters: ImageParameters = {}
  let rawText = ''
  let v4Data: NAIv4Data | undefined

  for (const chunk of chunks) {
    // 本 app 自己的编辑痕迹不是图片元数据
    if (chunk.keyword === TRACE_KEYWORD) continue

    if (chunk.keyword === 'Description') {
      prompt = chunk.text.trim()
    } else if (chunk.keyword === 'Comment') {
      try {
        const json = JSON.parse(chunk.text) as Record<string, unknown>
        negativePrompt = (json.uc as string) || ''
        parameters.steps = json.steps as number
        parameters.sampler = json.sampler as string
        parameters.cfgScale = json.scale as number
        parameters.seed = json.seed as number | string
        const w = json.width as number | undefined
        const h = json.height as number | undefined
        parameters.size = w && h ? `${w}x${h}` : undefined
        parameters.model = (json.model || json.source) as string | undefined

        // Parse v4 character prompt data
        const v4 = parseNAIv4(json)
        if (v4) v4Data = v4

        // 白名单之外的键全部透传。模型/工具改字段名时不需要动代码
        for (const [key, value] of Object.entries(json)) {
          if (NAI_CONSUMED_KEYS.has(key)) continue
          parameters[key] = value
        }

        rawText = chunk.text
      } catch {
        // Comment 不是合法 JSON —— 原文留在 rawText,写侧会据此判断能不能 replay
        report?.unconsumedKeys.push('Comment')
        rawText = chunk.text
      }
    } else {
      /*
       * 其余独立 chunk 一律收下(Source / Generation time / Title / Software /
       * 任何将来新增的)。旧实现只认前两个,Title 与 Software 被整条丢弃。
       */
      parameters[normalizeChunkKeyword(chunk.keyword)] = chunk.text
    }
  }

  if (!rawText) {
    rawText = chunks
      .filter(c => c.keyword !== TRACE_KEYWORD)
      .map(c => `${c.keyword}: ${c.text}`)
      .join('\n')
  }

  return {
    source: 'nai',
    prompt,
    negativePrompt,
    parameters,
    rawText,
    ...(v4Data ? { v4Data } : {}),
  }
}

/** `Generation time` → `generation_time`,与写侧的 NAI_CHUNK_FIELDS 对齐 */
function normalizeChunkKeyword(keyword: string): string {
  return keyword.toLowerCase().replace(/\s+/g, '_')
}

/**
 * 解析 NAI 的「JSON 外壳」:`{Title?, Description, Software, Source, Generation time, Comment}`。
 *
 * 两处来源长得一模一样 —— alpha 隐写解出来的对象,以及 NAI 官方 gallery 下载的 webp 里
 * EXIF UserComment 存的那份。按 PNG 文本块的形状摊平后走同一个 parseNovelAI。
 */
export function parseNovelAIStealth(json: Record<string, unknown>, report?: ParseReport): ParsedMetadata {
  const chunks: PngTextChunk[] = Object.entries(json).map(([keyword, text]) => ({
    keyword,
    text: typeof text === 'string' ? text : JSON.stringify(text),
  }))
  return parseNovelAI(chunks, report)
}

/**
 * NAI 外壳:JSON 对象,且带字符串型的 Description 或 Comment —— 与 PNG 路径的判定同口径。
 * 读侧(EXIF UserComment)与 webp 写侧共用,两边认外壳的口径不能分叉。
 */
export function parseNaiEnvelope(text: string): Record<string, unknown> | null {
  if (!text.trimStart().startsWith('{')) return null
  try {
    const parsed: unknown = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const record = parsed as Record<string, unknown>
    return typeof record.Description === 'string' || typeof record.Comment === 'string' ? record : null
  } catch {
    return null
  }
}
