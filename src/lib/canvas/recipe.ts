import type { RecipeSyntax } from '@/types'

/*
 * 配方拼串。输入按顺序,每段先去掉首尾的逗号与空白(画师串常常以逗号结尾),
 * 再按权重包一层,用 `, ` 连接。权重 1 原样输出;其他权重:
 *   SD  `(串:1.2)`   —— A1111 的括号权重,括号里可以是多个标签
 *   NAI `1.2::串::`  —— NovelAI v4 的数值权重
 */

export const MIN_WEIGHT = 0.05
export const MAX_WEIGHT = 3
export const WEIGHT_STEP = 0.05

/** 去尾零,最多两位小数:1.20 → "1.2",1.00 → "1" */
export function formatWeight(weight: number) {
  return String(Number(weight.toFixed(2)))
}

export function clampWeight(weight: number) {
  if (!Number.isFinite(weight)) return 1
  return Number(Math.min(MAX_WEIGHT, Math.max(MIN_WEIGHT, weight)).toFixed(2))
}

export function cleanSegment(text: string) {
  return text.replace(/^[\s,，]+|[\s,，]+$/g, '')
}

export function weightSegment(text: string, weight: number, syntax: RecipeSyntax) {
  const value = formatWeight(weight)
  if (value === '1') return text
  return syntax === 'sd' ? `(${text}:${value})` : `${value}::${text}::`
}

export interface RecipePart {
  nodeId: string
  /** 画师串;null = 输入来源已不在(墓碑或找不到行) */
  text: string | null
  weight: number
}

export interface ComposedRecipe {
  text: string
  /** 拼串时跳过的输入(来源已删除) */
  missing: string[]
}

export function composeRecipe(parts: RecipePart[], syntax: RecipeSyntax): ComposedRecipe {
  const segments: string[] = []
  const missing: string[] = []
  for (const part of parts) {
    if (part.text === null) { missing.push(part.nodeId); continue }
    const text = cleanSegment(part.text)
    // 空串的画师没有东西可拼,跳过但不算缺失 —— 来源还在,只是没填串
    if (text) segments.push(weightSegment(text, part.weight, syntax))
  }
  return { text: segments.join(', '), missing }
}
