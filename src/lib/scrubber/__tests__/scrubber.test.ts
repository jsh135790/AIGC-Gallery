import { describe, it, expect } from 'vitest'
import extract from 'png-chunks-extract'
import encode from 'png-chunks-encode'
import pako from 'pako'
import { parseImageMetadata, readMetadataContainer } from '@/lib/parser'
import type { PngChunkLike } from '@/lib/parser/png-parser'
import { decodeRgba8 } from '@/lib/parser/png-pixels'
import { detectStealth, encodeStealthPayload, writeStealth } from '@/lib/parser/stealth'
import {
  asciiUserComment,
  latin1Bytes,
  naiStealthEnvelope,
  rgbaPngBytes,
  sdParametersText,
  tEXt,
  texturedPixels,
  tiffExif,
  traceChunkText,
  utf8Bytes,
  vp8Chunk,
  webpBytes,
} from '@/lib/parser/__tests__/fixtures'
import { HIDE_PROMPT_GROUPS } from '../groups'
import { inventoryFields, scrubFields } from '../selective'
import { PNG_KEEP, ScrubError, stripAllMetadata } from '../strip'
import { readRiffChunks } from '@/lib/parser/riff'
import type { StealthProbe } from '../strip'
import { verifySelective, verifyStripped } from '../verify'
import { dedupeNames, keepName, neutralName } from '../naming'

const W = 96
const H = 80
/** node 里没有 canvas。8-bit RGBA 走纯 JS,用不到它;其余用例显式给替身 */
const noStealth: StealthProbe = async () => false
const hasStealth: StealthProbe = async () => true

function chunksOf(bytes: Uint8Array): PngChunkLike[] {
  return extract(bytes) as PngChunkLike[]
}

async function chunksOfBlob(blob: Blob): Promise<PngChunkLike[]> {
  return chunksOf(new Uint8Array(await blob.arrayBuffer()))
}

function textOf(chunks: PngChunkLike[], keyword: string): string | undefined {
  const chunk = chunks.find(c => c.name === 'tEXt' && new TextDecoder().decode(c.data.slice(0, c.data.indexOf(0))) === keyword)
  return chunk ? new TextDecoder().decode(chunk.data.slice(chunk.data.indexOf(0) + 1)) : undefined
}

function withStealth(text: string): Uint8Array {
  const pixels = texturedPixels(W, H)
  writeStealth(pixels, W, H, 'alpha', true, encodeStealthPayload({ kind: 'text', text }, true))
  return pixels
}

const NAI_COMMENT = JSON.stringify({
  prompt: '1girl, artist:secret',
  uc: 'lowres',
  steps: 28,
  sampler: 'k_euler_ancestral',
  scale: 5,
  seed: 42,
  width: 832,
  height: 1216,
  model_hash: '0ADF9AB7',
  request_type: 'PromptGenerateRequest',
  signed_hash: 'sig==',
  director_reference_descriptions: [{ caption: 'a girl in red' }],
  extra_passthrough_testing: { prompt: '1girl, artist:secret', uc: 'lowres', r: 0 },
  v4_prompt: { caption: { base_caption: '1girl, artist:secret', char_captions: [] }, use_coords: false },
  v4_negative_prompt: { caption: { base_caption: 'lowres', char_captions: [] } },
  mystery_new_field: 'might hold text',
})

function naiChunks() {
  return [
    tEXt('Title', 'NovelAI generated image'),
    tEXt('Description', '1girl, artist:secret'),
    tEXt('Software', 'NovelAI'),
    tEXt('Source', 'NovelAI Diffusion V5 0ADF9AB7'),
    tEXt('Generation time', '2.5'),
    tEXt('Comment', NAI_COMMENT),
    tEXt('aigc-gallery', traceChunkText()),
    { name: 'tIME', data: new Uint8Array([7, 234, 10, 18, 23, 30, 0]) },
  ]
}

function naiPng(): Blob {
  const pixels = texturedPixels(W, H)
  writeStealth(pixels, W, H, 'alpha', true, encodeStealthPayload(
    { kind: 'nai-json', json: naiStealthEnvelope('1girl, artist:secret', NAI_COMMENT) }, true
  ))
  return new Blob([rgbaPngBytes(W, H, pixels, naiChunks())])
}

describe('全部清除 — PNG', () => {
  it('只留渲染必需块,文本块 / tIME / 追踪块 / 隐写全清,RGB 一个字节都不变', async () => {
    const input = naiPng()
    const out = await stripAllMetadata(input, noStealth)
    const chunks = await chunksOfBlob(out.blob)

    expect(chunks.every(chunk => PNG_KEEP.has(chunk.name))).toBe(true)
    expect(out.removed).toContain('tEXt · Comment')
    expect(out.removed).toContain('tEXt · aigc-gallery')
    expect(out.removed).toContain('tIME')
    expect(out.stealthWiped).toBe(true)

    const before = decodeRgba8(await chunksOfBlob(input))!
    const after = decodeRgba8(chunks)!
    expect(detectStealth(after.pixels, W, H)).toBeNull()
    for (let i = 0; i < before.pixels.length; i++) {
      if (i % 4 !== 3) expect(after.pixels[i]).toBe(before.pixels[i])
    }

    expect(await verifyStripped(out.blob, noStealth)).toEqual({ ok: true, residue: [], remaining: [] })
  })

  it('像素布局改不了时:探到隐写就拒绝,探不到才放行', async () => {
    // 颜色类型 2(RGB),纯 JS 不处理 —— 只能靠浏览器读
    const raw = new Uint8Array([0, 1, 2, 3])
    const bytes = new Uint8Array(encode([
      { name: 'IHDR', data: new Uint8Array([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]) },
      tEXt('parameters', sdParametersText()),
      { name: 'IDAT', data: pako.deflate(raw) },
      { name: 'IEND', data: new Uint8Array(0) },
    ]))
    await expect(stripAllMetadata(new Blob([bytes]), hasStealth)).rejects.toMatchObject({ code: 'stealth-unsupported-layout' })
    const ok = await stripAllMetadata(new Blob([bytes]), noStealth)
    expect(ok.removed).toEqual(['tEXt · parameters'])
  })
})

describe('全部清除 — WebP / JPEG / 其他', () => {
  it('WebP:删 EXIF / XMP,清 VP8X 标志位,图像块逐字节保留', async () => {
    const exif = tiffExif({ ifd0: [[0x010e, 'secret prompt']], userComment: asciiUserComment('{"Description":"secret"}') })
    const input = webpBytes([vp8Chunk(), { fourcc: 'EXIF', data: exif }, { fourcc: 'XMP ', data: utf8Bytes('<x:xmpmeta/>') }])
    const out = await stripAllMetadata(new Blob([input]), noStealth)

    const chunks = readRiffChunks(new Uint8Array(await out.blob.arrayBuffer()))
    expect(chunks.map(chunk => chunk.fourcc)).toEqual(['VP8X', 'VP8 '])
    expect(chunks[0].data[0] & 0x0c).toBe(0)
    expect(chunks[1].data).toEqual(vp8Chunk().data)
    expect(out.removed).toEqual(['EXIF', 'XMP'])
    expect((await readMetadataContainer(out.blob)).entries).toEqual([])
    expect((await verifyStripped(out.blob, noStealth)).ok).toBe(true)
  })

  it('WebP 像素里有隐写(无损 WebP 可能)时拒绝', async () => {
    const input = webpBytes([vp8Chunk()])
    await expect(stripAllMetadata(new Blob([input]), hasStealth)).rejects.toBeInstanceOf(ScrubError)
  })

  it('JPEG:删 APP1 Exif / XMP 与 COM,留 JFIF / ICC / 编码段', async () => {
    const seg = (marker: number, payload: Uint8Array) => {
      const length = payload.length + 2
      return [0xff, marker, length >> 8, length & 0xff, ...payload]
    }
    const exif = new Uint8Array([...latin1Bytes('Exif\0\0'), ...tiffExif({ userComment: asciiUserComment(sdParametersText()) })])
    const jfif = latin1Bytes('JFIF\0\x01\x01\0\0\x01\0\x01\0\0')
    const icc = latin1Bytes('ICC_PROFILE\0\x01\x01fakeprofile')
    const dqt = new Uint8Array(65).fill(1)
    const scan = [0xff, 0xda, 0, 8, 1, 1, 0, 0, 0x3f, 0, 0x12, 0x34, 0xff, 0xd9]
    const bytes = new Uint8Array([
      0xff, 0xd8,
      ...seg(0xe0, jfif),
      ...seg(0xe1, exif),
      ...seg(0xe1, latin1Bytes('http://ns.adobe.com/xap/1.0/\0<x/>')),
      ...seg(0xe2, icc),
      ...seg(0xfe, latin1Bytes('made with secret prompt')),
      ...seg(0xdb, dqt),
      ...scan,
    ])
    const out = await stripAllMetadata(new Blob([bytes]), noStealth)
    expect(out.removed).toEqual(['APP1 · Exif', 'APP1 · XMP', 'COM'])
    const result = new Uint8Array(await out.blob.arrayBuffer())
    const expected = new Uint8Array([0xff, 0xd8, ...seg(0xe0, jfif), ...seg(0xe2, icc), ...seg(0xdb, dqt), ...scan])
    expect(result).toEqual(expected)
    expect((await verifyStripped(out.blob, noStealth)).ok).toBe(true)
  })

  it('AVIF 明确拒绝', async () => {
    const avif = new Uint8Array([0, 0, 0, 0x1c, ...latin1Bytes('ftypavif'), 0, 0, 0, 0])
    await expect(stripAllMetadata(new Blob([avif]), noStealth)).rejects.toMatchObject({ code: 'unsupported-container' })
  })
})

async function hidePromptIds(blob: Blob): Promise<Set<string>> {
  const inventory = await inventoryFields(blob)
  if (!inventory.ok) throw new Error(inventory.reason)
  return new Set(inventory.fields.filter(field => HIDE_PROMPT_GROUPS.includes(field.group)).map(field => field.id))
}

describe('隐藏提示词 / 自定义 — SD', () => {
  const params = sdParametersText({
    tail: 'Steps: 28, Sampler: Euler a, CFG scale: 7, Seed: 12345, Size: 832x1216, Model hash: abc123, Model: someModel, '
      + 'ADetailer prompt: "secret face", ADetailer model: face_yolov8n.pt, Foo: bar, Version: v1.9.4',
  })
  const sdPng = () => new Blob([rgbaPngBytes(W, H, withStealth(params), [tEXt('parameters', params)])])

  it('删提示词、负面、未识别键;参数与模型原样保留,隐写抹掉', async () => {
    const input = sdPng()
    const removeIds = await hidePromptIds(input)
    const out = await scrubFields(input, removeIds, noStealth)
    const after = await parseImageMetadata(out.blob)

    expect(after.prompt).toBe('')
    expect(after.negativePrompt).toBe('')
    expect(after.rawText.startsWith('Steps: 28, Sampler: Euler a')).toBe(true)
    expect(after.parameters['Model hash']).toBe('abc123')
    expect(after.parameters['ADetailer model']).toBe('face_yolov8n.pt')
    expect(after.parameters).not.toHaveProperty('ADetailer prompt')
    expect(after.parameters).not.toHaveProperty('Foo')
    expect(out.stealthWiped).toBe(true)

    const report = await verifySelective(out.blob, removeIds, noStealth)
    expect(report.ok).toBe(true)
    expect(report.remaining).toContain('Model hash')
  })

  it('只删正向:输出以 Negative prompt: 打头,读回来负面提示词还在', async () => {
    const out = await scrubFields(sdPng(), new Set(['sd:Prompt']), noStealth)
    const after = await parseImageMetadata(out.blob)
    expect(after.rawText.startsWith('Negative prompt: lowres, bad anatomy\n')).toBe(true)
    expect(after.prompt).toBe('')
    expect(after.negativePrompt).toBe('lowres, bad anatomy')
    expect(after.parameters.seed).toBe('12345')
  })

  it('什么都没删时 parameters 块逐字节不动', async () => {
    const input = sdPng()
    const out = await scrubFields(input, new Set(), noStealth)
    expect(textOf(await chunksOfBlob(out.blob), 'parameters')).toBe(params)
  })

  it('单独删 Steps(参数行锚点)时保留它,别让剩下的参数被读成提示词', async () => {
    const out = await scrubFields(sdPng(), new Set(['sd:Steps']), noStealth)
    const after = await parseImageMetadata(out.blob)
    expect(after.parameters.steps).toBe(28)
    expect(after.prompt).toBe('masterpiece, best quality, 1girl')
  })
})

describe('隐藏提示词 / 自定义 — NovelAI', () => {
  it('删 Description、Comment 里的提示词类键、参考描述、未识别键与 signed_hash;其余块与参数保留', async () => {
    const input = naiPng()
    const removeIds = await hidePromptIds(input)
    const out = await scrubFields(input, removeIds, noStealth)
    const chunks = await chunksOfBlob(out.blob)

    expect(textOf(chunks, 'Description')).toBeUndefined()
    expect(textOf(chunks, 'aigc-gallery')).toBeUndefined()
    expect(textOf(chunks, 'Title')).toBe('NovelAI generated image')
    expect(textOf(chunks, 'Source')).toBe('NovelAI Diffusion V5 0ADF9AB7')
    expect(textOf(chunks, 'Generation time')).toBe('2.5')
    expect(chunks.some(chunk => chunk.name === 'tIME')).toBe(true)

    const comment = JSON.parse(textOf(chunks, 'Comment')!)
    expect(Object.keys(comment).sort()).toEqual(
      ['height', 'model_hash', 'request_type', 'sampler', 'scale', 'seed', 'steps', 'width'].sort()
    )
    expect(out.stealthWiped).toBe(true)
    expect(JSON.stringify(chunks.map(c => new TextDecoder().decode(c.data)))).not.toContain('artist:secret')
    expect((await verifySelective(out.blob, removeIds, noStealth)).ok).toBe(true)
  })

  it('只删 seed:signed_hash 与提示词都留着', async () => {
    const out = await scrubFields(naiPng(), new Set(['comment:seed']), noStealth)
    const chunks = await chunksOfBlob(out.blob)
    const comment = JSON.parse(textOf(chunks, 'Comment')!)
    expect(comment).not.toHaveProperty('seed')
    expect(comment.signed_hash).toBe('sig==')
    expect(textOf(chunks, 'Description')).toBe('1girl, artist:secret')
  })

  it('删 Comment 的 prompt:signed_hash 一起删,杂项对象里嵌的那份 prompt 置空', async () => {
    const out = await scrubFields(naiPng(), new Set(['comment:prompt']), noStealth)
    const comment = JSON.parse(textOf(await chunksOfBlob(out.blob), 'Comment')!)
    expect(comment).not.toHaveProperty('prompt')
    expect(comment).not.toHaveProperty('signed_hash')
    expect(comment.extra_passthrough_testing).toEqual({ prompt: null, uc: 'lowres', r: 0 })
    expect(out.removed).toContain('signed_hash')
  })
})

describe('字段级清除的适用范围', () => {
  it('ComfyUI 与非 PNG 给出原因,而不是假装清过了', async () => {
    const comfy = new Blob([rgbaPngBytes(4, 4, texturedPixels(4, 4), [tEXt('prompt', '{"1":{"class_type":"KSampler","inputs":{}}}')])])
    expect(await inventoryFields(comfy)).toEqual({ ok: false, reason: 'comfyui' })
    expect(await inventoryFields(new Blob([webpBytes([vp8Chunk()])]))).toEqual({ ok: false, reason: 'container' })
    await expect(scrubFields(comfy, new Set(), noStealth)).rejects.toMatchObject({ code: 'unsupported-format' })
  })
})

describe('输出文件名', () => {
  it('中性名、保留原名只校正扩展名、zip 内去重', () => {
    const day = new Date(2026, 9, 18)
    expect(neutralName(0, 'png', day)).toBe('image-20261018-01.png')
    expect(neutralName(11, 'jpeg', day)).toBe('image-20261018-12.jpg')
    expect(keepName('1girl, solo s-1249792778.webp', 'webp')).toBe('1girl, solo s-1249792778.webp')
    expect(keepName('photo.JPEG', 'jpeg')).toBe('photo.jpg')
    expect(dedupeNames(['a.png', 'A.png', 'a.png'])).toEqual(['a.png', 'A-2.png', 'a-3.png'])
  })
})
