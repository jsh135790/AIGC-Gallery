/*
 * 清除工具的字段分组。映射**全部手写** —— 猜错一个键的归属,「隐藏提示词」就可能把提示词留在
 * 文件里。认不出的键一律落进 `other`,而「隐藏提示词」会删掉 `other`:以后上游新增的字段里
 * 万一带着提示词文本,默认也会被清掉,宁可多删不可漏删。
 *
 * 字段 id 带命名空间,批量时不同来源的同名键不会撞在一起:
 *   sd:<参数行原始键>   sd:Prompt / sd:Negative prompt 是两段提示词本身
 *   chunk:<文本块关键字>  NAI 的 Description / Title / Software / Source / Generation time
 *   comment:<Comment JSON 的键>
 *   png:<chunk 类型>    非文本、非渲染必需的 chunk(tIME / eXIf / caBX / 私有块)
 */

export type ScrubGroup = 'prompt' | 'negative' | 'params' | 'model' | 'reference' | 'time' | 'other'

export const SCRUB_GROUPS: readonly ScrubGroup[] = ['prompt', 'negative', 'params', 'model', 'reference', 'time', 'other']

/** 预设 ②「隐藏提示词」删的组。参考与 Vibe 的描述里可能带文字,未识别的键可能带提示词,都删 */
export const HIDE_PROMPT_GROUPS: readonly ScrubGroup[] = ['prompt', 'negative', 'reference', 'other']

export interface ScrubField {
  id: string
  /** 文件里的原始拼写 */
  label: string
  group: ScrubGroup
  /**
   * SD 的 Steps 是参数行的定位锚:读侧靠 `Steps:` 找参数行,删了它而留着别的参数,
   * 剩下那行会被读成提示词。所以它只能随整组生成参数一起删。
   */
  anchor?: boolean
}

export const SD_PROMPT_ID = 'sd:Prompt'
export const SD_NEGATIVE_ID = 'sd:Negative prompt'

// ===== SD WebUI =====

const SD_MODEL_KEYS = new Set([
  'model', 'model hash', 'vae', 'vae hash', 'lora hashes', 'ti hashes', 'hashes', 'version', 'refiner',
])

const SD_PARAM_KEYS = new Set([
  'steps', 'sampler', 'schedule type', 'cfg scale', 'seed', 'size', 'clip skip', 'denoising strength',
  'variation seed', 'variation seed strength', 'seed resize from', 'eta', 'ensd', 'noise multiplier', 'rng',
  'schedule max sigma', 'schedule min sigma', 'schedule rho', 'face restoration', 'tiling', 'refiner switch at',
  'eta noise seed delta', 'sgm noise multiplier', 'emphasis', 'downcast alphas_cumprod', 'pad conds',
])

export function sdGroupOf(key: string): ScrubGroup {
  const k = key.trim().toLowerCase()
  if (k === 'prompt' || k === 'hires prompt' || k === 'template' || /^adetailer prompt\b/.test(k)) return 'prompt'
  if (k === 'negative prompt' || k === 'hires negative prompt' || k === 'negative template' || /^adetailer negative prompt\b/.test(k)) return 'negative'
  if (SD_MODEL_KEYS.has(k)) return 'model'
  if (/^controlnet\b/.test(k)) return 'reference'
  if (SD_PARAM_KEYS.has(k) || /^hires\b/.test(k) || /^adetailer\b/.test(k)) return 'params'
  return 'other'
}

// ===== NovelAI =====

const NAI_CHUNK_GROUPS: Record<string, ScrubGroup> = {
  Description: 'prompt',
  Title: 'model',
  Software: 'model',
  Source: 'model',
  'Generation time': 'time',
}

const NAI_COMMENT_GROUPS: Record<string, ScrubGroup> = {
  prompt: 'prompt',
  v4_prompt: 'prompt',
  uc: 'negative',
  v4_negative_prompt: 'negative',

  model_name: 'model',
  model_hash: 'model',
  model: 'model',
  source: 'model',
  request_type: 'model',
  version: 'model',
  signed_hash: 'model',
  lora_clip_weights: 'model',
  lora_unet_weights: 'model',

  director_reference_descriptions: 'reference',
  director_reference_information_extracted: 'reference',
  director_reference_secondary_strengths: 'reference',
  director_reference_strengths: 'reference',
  reference_information_extracted_multiple: 'reference',
  reference_strength_multiple: 'reference',
  reference_image_multiple: 'reference',
  controlnet_model: 'reference',
  controlnet_strength: 'reference',
  uncond_per_vibe: 'reference',
  wonky_vibe_correlation: 'reference',
}

const NAI_PARAM_KEYS = [
  'steps', 'sampler', 'scale', 'seed', 'width', 'height', 'n_samples', 'noise_schedule', 'cfg_rescale',
  'cfg_sched_eligibility', 'deliberate_euler_ancestral_bug', 'dynamic_thresholding', 'dynamic_thresholding_mimic_scale',
  'dynamic_thresholding_percentile', 'explike_fine_detail', 'legacy', 'legacy_v3_extend', 'legacy_uc',
  'minimize_sigma_inf', 'prefer_brownian', 'quality_boost', 'qualityToggle', 'ucPreset', 'skip_cfg_above_sigma',
  'skip_cfg_below_sigma', 'sm', 'sm_dyn', 'straight_alpha', 'stream', 'tag_hint_qt', 'tag_hint_transparent_background',
  'tag_hint_uc_preset', 'uncond_scale', 'upscale', 'noise', 'strength', 'params_version', 'add_original_image',
]
for (const key of NAI_PARAM_KEYS) NAI_COMMENT_GROUPS[key] = 'params'

export function naiChunkGroupOf(keyword: string): ScrubGroup {
  return NAI_CHUNK_GROUPS[keyword] ?? 'other'
}

/** `extra_passthrough_testing` 落进 other:它是个大杂烩对象,里面还嵌着 prompt / uc */
export function naiCommentGroupOf(key: string): ScrubGroup {
  // lib 是 ES2020,没有 Object.hasOwn;不能用 `in`,否则 `constructor` 这类键会命中原型
  return Object.prototype.hasOwnProperty.call(NAI_COMMENT_GROUPS, key) ? NAI_COMMENT_GROUPS[key] : 'other'
}

// ===== 非文本 chunk =====

export function pngChunkGroupOf(name: string): ScrubGroup {
  return name === 'tIME' ? 'time' : 'other'
}
