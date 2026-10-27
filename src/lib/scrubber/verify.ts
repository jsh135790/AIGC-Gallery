import { readMetadataContainer } from '@/lib/parser/png-parser'
import { decodeRgba8 } from '@/lib/parser/png-pixels'
import { detectStealth } from '@/lib/parser/stealth'
import { inventoryFields } from './selective'
import { ScrubError, canvasStealthProbe, containerOf, readPngChunks, stripAllMetadata } from './strip'
import type { StealthProbe } from './strip'

/*
 * 清除后的自检:不让用户相信承诺,拿输出文件证明。两条互相独立的证据 ——
 *   1. 读侧(查看器用的同一套 readMetadataContainer / parseImageMetadata)在输出里读不到被删的东西
 *   2. 清除本身幂等:对输出再跑一遍,应该什么都删不掉
 * 再加一次隐写探测。「全部清除」只要有一项残留就拦下载。
 */

export interface VerifyReport {
  ok: boolean
  /** 本该没了却还在的东西 */
  residue: string[]
  /** 输出里仍保留的字段(字段级清除时给用户看「还剩什么」) */
  remaining: string[]
}

async function stealthResidue(blob: Blob, probe: StealthProbe): Promise<boolean> {
  if ((await containerOf(blob)) === 'png') {
    const image = decodeRgba8(readPngChunks(new Uint8Array(await blob.arrayBuffer())))
    if (image) return Boolean(detectStealth(image.pixels, image.width, image.height))
  }
  return probe(blob)
}

export async function verifyStripped(blob: Blob, probe: StealthProbe = canvasStealthProbe): Promise<VerifyReport> {
  const residue: string[] = []

  const { entries } = await readMetadataContainer(blob)
  residue.push(...entries.map(entry => entry.keyword || entry.entryType))

  try {
    const again = await stripAllMetadata(blob, probe)
    residue.push(...again.removed)
    if (again.stealthWiped) residue.push('stealth')
  } catch (error) {
    if (!(error instanceof ScrubError)) throw error
    residue.push(error.code === 'stealth-unsupported-layout' ? 'stealth' : error.code)
  }
  if (!residue.includes('stealth') && await stealthResidue(blob, probe)) residue.push('stealth')

  const unique = [...new Set(residue)]
  return { ok: unique.length === 0, residue: unique, remaining: [] }
}

export async function verifySelective(
  blob: Blob,
  removedIds: ReadonlySet<string>,
  probe: StealthProbe = canvasStealthProbe
): Promise<VerifyReport> {
  const residue: string[] = []
  // 盘点走的就是读侧:parseImageMetadata 认格式、readPngTextEntries 解文本块
  const inventory = await inventoryFields(blob)
  const fields = inventory.ok ? inventory.fields : []

  for (const field of fields) {
    // Steps 作为参数行锚点被保留是有意的(见 selective.ts),不算残留
    if (removedIds.has(field.id) && !field.anchor) residue.push(field.label)
  }

  if (await stealthResidue(blob, probe)) residue.push('stealth')

  const unique = [...new Set(residue)]
  return { ok: unique.length === 0, residue: unique, remaining: fields.map(field => field.label) }
}
