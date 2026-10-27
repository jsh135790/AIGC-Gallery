import { describe, it, expect } from 'vitest'
import extract from 'png-chunks-extract'
import { decodeRgba8, encodeRgba8 } from '../png-pixels'
import {
  detectStealth,
  decodeStealthPayload,
  encodeStealthPayload,
  wipeStealth,
  writeStealth,
} from '../stealth'
import type { PngChunkLike } from '../png-parser'
import { parseImageMetadata } from '../index'
import { writePNGMetadataWithReport } from '../png-writer'
import { naiStealthEnvelope, naiCommentJson, rgbaPngBytes, sdParametersText, tEXt, texturedPixels } from './fixtures'

const W = 96
const H = 80

function chunksOf(bytes: Uint8Array): PngChunkLike[] {
  return extract(bytes) as PngChunkLike[]
}

async function chunksOfBlob(blob: Blob): Promise<PngChunkLike[]> {
  return chunksOf(new Uint8Array(await blob.arrayBuffer()))
}

/** 把隐写写进像素,再造成 PNG(文本块可选) */
function stealthPng(
  content: Parameters<typeof encodeStealthPayload>[0],
  textChunks: Parameters<typeof rgbaPngBytes>[3] = [],
  channel: 'alpha' | 'rgb' = 'alpha',
  compressed = true
): Uint8Array<ArrayBuffer> {
  const pixels = texturedPixels(W, H)
  writeStealth(pixels, W, H, channel, compressed, encodeStealthPayload(content, compressed))
  return rgbaPngBytes(W, H, pixels, textChunks)
}

function stealthOf(chunks: PngChunkLike[]) {
  const image = decodeRgba8(chunks)!
  const hit = detectStealth(image.pixels, image.width, image.height)
  return { image, hit, content: hit ? decodeStealthPayload(hit) : null }
}

describe('png-pixels — 8-bit RGBA 编解码', () => {
  it('五种滤波轮换的图解出来与原像素逐字节一致', () => {
    const pixels = texturedPixels(W, H)
    const image = decodeRgba8(chunksOf(rgbaPngBytes(W, H, pixels)))!
    expect(image.width).toBe(W)
    expect(image.height).toBe(H)
    expect(Array.from(image.filters.slice(0, 5))).toEqual([0, 1, 2, 3, 4])
    expect(image.pixels).toEqual(pixels)
  })

  it('编码后再解码恒等,非 IDAT 的 chunk 原样保留且只剩一个 IDAT', () => {
    const chunks = chunksOf(rgbaPngBytes(W, H, texturedPixels(W, H), [tEXt('Title', 'x')]))
    const image = decodeRgba8(chunks)!
    const reencoded = encodeRgba8(chunks, image)
    expect(reencoded.filter(chunk => chunk.name === 'IDAT')).toHaveLength(1)
    expect(reencoded.map(chunk => chunk.name)).toEqual(['IHDR', 'tEXt', 'IDAT', 'IEND'])
    expect(decodeRgba8(reencoded)!.pixels).toEqual(image.pixels)
  })

  it('非 8-bit RGBA 返回 null,而不是瞎解', () => {
    const chunks = chunksOf(rgbaPngBytes(4, 4, texturedPixels(4, 4)))
    const ihdr = chunks[0].data.slice()
    ihdr[9] = 2 // 颜色类型改成 RGB,无 alpha
    chunks[0] = { name: 'IHDR', data: ihdr }
    expect(decodeRgba8(chunks)).toBeNull()
  })
})

describe('stealth — 位流读写', () => {
  it('alpha + gzip 的 NAI 外壳写进去再读出来恒等', () => {
    const envelope = naiStealthEnvelope('1girl, 中文提示词', naiCommentJson())
    const pixels = texturedPixels(W, H)
    writeStealth(pixels, W, H, 'alpha', true, encodeStealthPayload({ kind: 'nai-json', json: envelope }, true))
    const hit = detectStealth(pixels, W, H)!
    expect(hit.channel).toBe('alpha')
    expect(hit.compressed).toBe(true)
    expect(decodeStealthPayload(hit)).toEqual({ kind: 'nai-json', json: envelope })
  })

  it('RGB + 未压缩的 A1111 纯文本同样能读', () => {
    const text = sdParametersText()
    const pixels = texturedPixels(W, H)
    writeStealth(pixels, W, H, 'rgb', false, encodeStealthPayload({ kind: 'text', text }, false))
    const hit = detectStealth(pixels, W, H)!
    expect(hit.channel).toBe('rgb')
    expect(decodeStealthPayload(hit)).toEqual({ kind: 'text', text })
  })

  it('只动最低位:alpha 模式下 RGB 逐字节不变,alpha 最多差 1', () => {
    const original = texturedPixels(W, H)
    const pixels = original.slice()
    writeStealth(pixels, W, H, 'alpha', true, encodeStealthPayload({ kind: 'text', text: 'abc' }, true))
    for (let i = 0; i < pixels.length; i++) {
      if (i % 4 === 3) expect(Math.abs(pixels[i] - original[i])).toBeLessThanOrEqual(1)
      else expect(pixels[i]).toBe(original[i])
    }
  })

  it('wipe 之后检测不到', () => {
    const pixels = texturedPixels(W, H)
    writeStealth(pixels, W, H, 'alpha', true, encodeStealthPayload({ kind: 'text', text: 'secret' }, true))
    wipeStealth(pixels, 'alpha')
    expect(detectStealth(pixels, W, H)).toBeNull()
  })

  it('先长后短:新载荷之后不留旧载荷的尾巴', () => {
    const pixels = texturedPixels(W, H)
    const long = encodeStealthPayload({ kind: 'text', text: 'x'.repeat(150) }, false)
    const short = encodeStealthPayload({ kind: 'text', text: 'y' }, false)
    writeStealth(pixels, W, H, 'alpha', false, long)
    writeStealth(pixels, W, H, 'alpha', false, short)
    expect(decodeStealthPayload(detectStealth(pixels, W, H)!)).toEqual({ kind: 'text', text: 'y' })
    // 头 152 位 + 8 位载荷之后,整条 alpha 通道的最低位都应是 1
    const usedBits = 152 + 8
    for (let bit = usedBits; bit < W * H; bit++) {
      const x = Math.floor(bit / H)
      const y = bit % H
      expect(pixels[(y * W + x) * 4 + 3] & 1).toBe(1)
    }
  })
})

describe('编辑器写侧 — 隐写副本与文本块保持一致', () => {
  const comment = naiCommentJson()
  const textChunks = [
    tEXt('Title', 'NovelAI generated image'),
    tEXt('Description', '1girl, best quality'),
    tEXt('Software', 'NovelAI'),
    tEXt('Source', 'NovelAI Diffusion V5 0ADF9AB7'),
    tEXt('Generation time', '2.5'),
    tEXt('Comment', comment),
  ]
  const original = naiStealthEnvelope('1girl, best quality', comment)

  it('改 prompt 后,alpha 里那份按原形态重写成新内容,键集合不变(不凭空加 Title)', async () => {
    const bytes = stealthPng({ kind: 'nai-json', json: original }, textChunks)
    const parsed = await parseImageMetadata(new Blob([bytes]))
    parsed.prompt = 'a brand new prompt'

    const { blob, stealth } = await writePNGMetadataWithReport(new Blob([bytes]), parsed, 'nai')
    expect(stealth).toBe('rewritten')

    const { hit, content } = stealthOf(await chunksOfBlob(blob))
    expect(hit?.channel).toBe('alpha')
    expect(hit?.compressed).toBe(true)
    expect(content?.kind).toBe('nai-json')
    const json = (content as { json: Record<string, string> }).json
    expect(Object.keys(json).sort()).toEqual(Object.keys(original).sort())
    expect(json.Description).toBe('a brand new prompt')
    expect(JSON.parse(json.Comment).prompt).toBe('a brand new prompt')
    expect(json.Source).toBe(original.Source)

    const reparsed = await parseImageMetadata(blob)
    expect(reparsed.prompt).toBe('a brand new prompt')
  })

  it('连续导出两次:两份一致,隐写载荷不累积', async () => {
    let blob: Blob = new Blob([stealthPng({ kind: 'nai-json', json: original }, textChunks)])
    const lengths: number[] = []
    for (let pass = 0; pass < 2; pass++) {
      const parsed = await parseImageMetadata(blob)
      parsed.prompt = 'stable prompt'
      const result = await writePNGMetadataWithReport(blob, parsed, 'nai')
      expect(result.stealth).toBe('rewritten')
      blob = result.blob
      const { hit, content } = stealthOf(await chunksOfBlob(blob))
      lengths.push(hit!.bitLength)
      expect((content as { json: Record<string, string> }).json).not.toHaveProperty('aigc-gallery')
    }
    expect(lengths[0]).toBe(lengths[1])
  })

  it('A1111 纯文本隐写跟着新的 parameters 走', async () => {
    const params = sdParametersText()
    const bytes = stealthPng({ kind: 'text', text: params }, [tEXt('parameters', params)], 'alpha', false)
    const parsed = await parseImageMetadata(new Blob([bytes]))
    parsed.prompt = 'edited sd prompt'
    const { blob, stealth } = await writePNGMetadataWithReport(new Blob([bytes]), parsed, 'sd')
    expect(stealth).toBe('rewritten')
    const chunks = await chunksOfBlob(blob)
    const { content } = stealthOf(chunks)
    expect(content).toEqual({ kind: 'text', text: (await parseImageMetadata(blob)).rawText })
    expect((content as { text: string }).text.startsWith('edited sd prompt\n')).toBe(true)
  })

  it('载荷解不开时抹掉,不留旧的', async () => {
    const pixels = texturedPixels(W, H)
    // 魔数说是 gzip,载荷却是乱码
    writeStealth(pixels, W, H, 'alpha', true, Uint8Array.from({ length: 40 }, (_, i) => i * 13))
    const bytes = rgbaPngBytes(W, H, pixels, textChunks)
    const parsed = await parseImageMetadata(new Blob([bytes]))
    const { blob, stealth } = await writePNGMetadataWithReport(new Blob([bytes]), parsed, 'nai')
    expect(stealth).toBe('wiped')
    expect(stealthOf(await chunksOfBlob(blob)).hit).toBeNull()
  })

  it('没有隐写的图不碰像素', async () => {
    const bytes = rgbaPngBytes(W, H, texturedPixels(W, H), textChunks)
    const parsed = await parseImageMetadata(new Blob([bytes]))
    const { blob, stealth } = await writePNGMetadataWithReport(new Blob([bytes]), parsed, 'nai')
    expect(stealth).toBe('none')
    const before = chunksOf(bytes).filter(chunk => chunk.name === 'IDAT')
    const after = (await chunksOfBlob(blob)).filter(chunk => chunk.name === 'IDAT')
    expect(after).toEqual(before)
  })
})
