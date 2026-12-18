import { computed, ref, watch } from 'vue'
import { zipSync } from 'fflate'
import { HIDE_PROMPT_GROUPS, SCRUB_GROUPS } from '@/lib/scrubber/groups'
import type { ScrubField, ScrubGroup } from '@/lib/scrubber/groups'
import { inventoryFields, scrubFields } from '@/lib/scrubber/selective'
import type { FieldInventory } from '@/lib/scrubber/selective'
import { ScrubError, containerOf, stripAllMetadata } from '@/lib/scrubber/strip'
import type { ScrubbableContainer, ScrubErrorCode, ScrubOutput } from '@/lib/scrubber/strip'
import { verifySelective, verifyStripped } from '@/lib/scrubber/verify'
import type { VerifyReport } from '@/lib/scrubber/verify'
import { dedupeNames, keepName, neutralName } from '@/lib/scrubber/naming'
import { downloadBlob } from '@/lib/download'
import { parseImageMetadata } from '@/lib/parser'
import type { AIGCImage, ImageSource } from '@/types'
import { getOriginal, getThumbnail } from '@/lib/library/runtime'

/*
 * 元数据清除的会话态。与 useMetadataEditor 同构:模块级单例,切工具 / 跳路由都不丢。
 *
 * 清除结果**只下载,永不回写图库** —— 图库是用户的存档,清掉就不可逆。
 */

export type ScrubPreset = 'strip-all' | 'hide-prompt' | 'custom'

/** 这张图在当前预设下做不了的原因 —— 跳过并标出,不偷偷换成别的强度 */
export type SkipReason = 'container' | 'comfyui' | 'no-format' | 'unsupported-container'

export type ScrubItemResult =
  | { status: 'done'; output: ScrubOutput; verify: VerifyReport }
  | { status: 'skipped'; reason: SkipReason }
  /** `residue` = 自检发现残留,输出被拦下 */
  | { status: 'failed'; reason: ScrubErrorCode | 'residue' | 'error'; residue?: string[] }

export interface ScrubItem {
  key: string
  /** 图库记录 id。有值时缩略图走图库的 nsfw 标记与 reveal key */
  imageId?: number
  filename: string
  blob: Blob
  /** 列表缩略图用的小图(图库项有现成缩略图,拖入项就用原图) */
  preview: Blob
  nsfw?: boolean
  container: ScrubbableContainer | null
  /** 读侧认出的来源,只给列表显示用(不跑隐写探测) */
  source: ImageSource
  /** 字段级清除的盘点;非 PNG 也有值(ok:false) */
  inventory: FieldInventory
  result?: ScrubItemResult
}

/** 自定义勾选表里的一行:全批并集,带出现在几张图里 */
export interface FieldOption extends ScrubField {
  count: number
}

const items = ref<ScrubItem[]>([])

/** 换了库:imageId 在新库里是另一张图,遮挡判断改用条目自己带的 nsfw */
export function detachScrubberFromLibrary() {
  for (const item of items.value) item.imageId = undefined
}
const preset = ref<ScrubPreset>('strip-all')
/** 自定义模式下要删除的字段 id */
const customRemove = ref<Set<string>>(new Set())
const keepOriginalName = ref(false)
const running = ref(false)
const progress = ref({ done: 0, total: 0 })
let nextKey = 0

/*
 * 预设、勾选、列表一变,旧结果就不再对应当前设置 —— 清掉,别让用户下载到按旧设置清的图。
 * 用 flush:'sync':run() 内部逐张写 result,不能被这里的异步回调追着清空。
 */
function invalidate() {
  if (running.value) return
  for (const item of items.value) item.result = undefined
}
watch([preset, customRemove, () => items.value.length], invalidate, { flush: 'sync' })

async function makeItem(blob: Blob, filename: string, extra: Partial<ScrubItem> = {}): Promise<ScrubItem> {
  const container = await containerOf(blob)
  const source = container ? (await parseImageMetadata(blob).catch(() => null))?.source ?? 'unknown' : 'unknown'
  let inventory: FieldInventory
  try {
    inventory = await inventoryFields(blob)
  } catch {
    inventory = { ok: false, reason: 'no-format' }
  }
  return {
    key: `scrub-${nextKey++}`,
    filename,
    blob,
    preview: blob,
    container,
    source,
    inventory,
    ...extra,
  }
}

const fieldOptions = computed<FieldOption[]>(() => {
  const merged = new Map<string, FieldOption>()
  for (const item of items.value) {
    if (!item.inventory.ok) continue
    for (const field of item.inventory.fields) {
      const existing = merged.get(field.id)
      if (existing) existing.count++
      else merged.set(field.id, { ...field, count: 1 })
    }
  }
  return [...merged.values()]
})

const fieldsByGroup = computed(() => {
  const groups = new Map<ScrubGroup, FieldOption[]>()
  for (const group of SCRUB_GROUPS) groups.set(group, [])
  for (const field of fieldOptions.value) groups.get(field.group)!.push(field)
  return groups
})

/** 同组里会被它「锚住」的其余 SD 参数。为空时锚点自己就能单独勾 */
function anchorSiblings(field: FieldOption): FieldOption[] {
  return (fieldsByGroup.value.get(field.group) ?? []).filter(f => !f.anchor && f.id.startsWith('sd:'))
}

/**
 * 锚点字段(SD 的 Steps)在同组还有别的参数时不单独勾:其余参数全被勾上它才跟着删。
 * 所以真正交给核心的删除集在这里派生,而不是直接用 customRemove。
 */
const effectiveCustomRemove = computed(() => {
  const out = new Set<string>()
  for (const field of fieldOptions.value) {
    if (!field.anchor) {
      if (customRemove.value.has(field.id)) out.add(field.id)
      continue
    }
    const siblings = anchorSiblings(field)
    const removed = siblings.length
      ? siblings.every(f => customRemove.value.has(f.id))
      : customRemove.value.has(field.id)
    if (removed) out.add(field.id)
  }
  return out
})

function removalFor(item: ScrubItem): Set<string> {
  if (!item.inventory.ok) return new Set()
  if (preset.value === 'hide-prompt') {
    return new Set(item.inventory.fields.filter(f => HIDE_PROMPT_GROUPS.includes(f.group)).map(f => f.id))
  }
  return new Set(effectiveCustomRemove.value)
}

async function scrubOne(item: ScrubItem, mode: ScrubPreset): Promise<ScrubItemResult> {
  try {
    if (mode === 'strip-all') {
      if (!item.container) return { status: 'skipped', reason: 'unsupported-container' }
      const output = await stripAllMetadata(item.blob)
      const verify = await verifyStripped(output.blob)
      return verify.ok
        ? { status: 'done', output, verify }
        : { status: 'failed', reason: 'residue', residue: verify.residue }
    }
    if (!item.inventory.ok) return { status: 'skipped', reason: item.inventory.reason }
    const removeIds = removalFor(item)
    const output = await scrubFields(item.blob, removeIds)
    const verify = await verifySelective(output.blob, removeIds)
    return verify.ok
      ? { status: 'done', output, verify }
      : { status: 'failed', reason: 'residue', residue: verify.residue }
  } catch (error) {
    if (error instanceof ScrubError) return { status: 'failed', reason: error.code }
    console.error('Scrub failed:', error)
    return { status: 'failed', reason: 'error' }
  }
}

async function runOn(targets: ScrubItem[], mode: ScrubPreset) {
  if (running.value || !targets.length) return
  running.value = true
  progress.value = { done: 0, total: targets.length }
  try {
    for (const item of targets) {
      item.result = await scrubOne(item, mode)
      progress.value = { done: progress.value.done + 1, total: targets.length }
    }
  } finally {
    running.value = false
  }
}

const doneItems = computed(() => items.value.filter(item => item.result?.status === 'done'))
const skippedItems = computed(() => items.value.filter(item => item.result?.status === 'skipped'))

/** 输出文件名与列表顺序一致;中性名按成功项的序号编号 */
const outputNames = computed(() => {
  const names = dedupeNames(doneItems.value.map((item, i) => {
    const container = (item.result as { output: ScrubOutput }).output.container
    return keepOriginalName.value ? keepName(item.filename, container) : neutralName(i, container)
  }))
  return new Map(doneItems.value.map((item, i) => [item.key, names[i]]))
})

function today(): string {
  const d = new Date()
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`
}

export function useMetadataScrubber() {
  const addFiles = async (files: File[]) => {
    const made = await Promise.all(files.map(file => makeItem(file, file.name)))
    items.value = [...items.value, ...made]
  }

  /** 从图库进来:替换当前列表,就像编辑器 / 查看器从详情面板进来时那样 */
  const loadLibraryImages = async (rows: AIGCImage[]) => {
    const made = await Promise.all(
      rows
        .filter(row => row.mediaHash)
        .map(async row => {
          // 原图取不到(文件夹未连接)就整批失败,交给调用方提示 —— 不能悄悄少几张
          const blob = await getOriginal(row.mediaHash)
          return makeItem(blob, row.filename, {
            imageId: row.id,
            nsfw: row.nsfw,
            preview: (await getThumbnail(row.mediaHash)) ?? blob,
          })
        })
    )
    items.value = made
  }

  const removeItem = (key: string) => {
    items.value = items.value.filter(item => item.key !== key)
  }

  const clearItems = () => {
    items.value = []
  }

  const toggleField = (id: string) => {
    const next = new Set(customRemove.value)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    customRemove.value = next
  }

  /** 整组勾 / 取消。被锁住的锚点不进集合,由 effectiveCustomRemove 派生;没被锁的锚点照常勾 */
  const setGroup = (group: ScrubGroup, on: boolean) => {
    const next = new Set(customRemove.value)
    for (const field of fieldsByGroup.value.get(group) ?? []) {
      if (field.anchor && anchorSiblings(field).length) continue
      if (on) next.add(field.id)
      else next.delete(field.id)
    }
    customRemove.value = next
  }

  const isFieldRemoved = (field: FieldOption): boolean => effectiveCustomRemove.value.has(field.id)

  /** 锚点被同组参数锁住时,勾选框只读 */
  const isFieldLocked = (field: FieldOption): boolean => Boolean(field.anchor) && anchorSiblings(field).length > 0

  const run = () => runOn(items.value, preset.value)

  /** 被跳过的那几张改用全部清除 —— 显式按钮,不自动降级 */
  const stripSkipped = () => runOn(skippedItems.value, 'strip-all')

  /** 一张直接下载;多张打成 zip,省掉浏览器「允许下载多个文件」的弹窗 */
  const download = async () => {
    const done = doneItems.value
    if (!done.length) return
    if (done.length === 1) {
      const output = (done[0].result as { output: ScrubOutput }).output
      downloadBlob(output.blob, outputNames.value.get(done[0].key)!)
      return
    }
    const files: Record<string, [Uint8Array, { level: 0 }]> = {}
    for (const item of done) {
      const output = (item.result as { output: ScrubOutput }).output
      // 图片本来就压缩过,store 模式不再压一遍:快,体积也几乎不差
      files[outputNames.value.get(item.key)!] = [new Uint8Array(await output.blob.arrayBuffer()), { level: 0 }]
    }
    downloadBlob(new Blob([zipSync(files)], { type: 'application/zip' }), `scrubbed-${today()}.zip`)
  }

  return {
    items,
    preset,
    customRemove,
    keepOriginalName,
    running,
    progress,
    fieldOptions,
    fieldsByGroup,
    doneItems,
    skippedItems,
    outputNames,
    addFiles,
    loadLibraryImages,
    removeItem,
    clearItems,
    toggleField,
    setGroup,
    isFieldRemoved,
    isFieldLocked,
    run,
    stripSkipped,
    download,
  }
}
