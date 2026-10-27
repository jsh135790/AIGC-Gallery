import { describe, it, expect } from 'vitest'
import { parseImageMetadata, readMetadataContainer } from '../index'
import { parseSDWebUI } from '../sd-parser'
import { MetadataWriteError } from '../png-writer'
import { writeNAIWebPMetadata } from '../webp-writer'
import { readRiffChunks } from '../riff'
import { parseTiff } from '../tiff'
import type { ParsedMetadata } from '@/types'
import { asciiUserComment, sdParametersText, tiffExif, vp8Chunk, webpBytes } from './fixtures'

/*
 * NovelAI 官方 gallery 下载的 webp:EXIF 的 UserComment 里是一层 JSON 外壳
 * {Comment, Description, Generation time, Software, Source, Title},IFD0 里还抄了一份
 * prompt(ImageDescription)与模型串(Software)。之前整段 JSON 被当成 prompt。
 */

const MODEL = 'NovelAI Diffusion V5 0ADF9AB7'

function naiComment(prompt: string, uc: string): string {
  return JSON.stringify({
    prompt,
    uc,
    steps: 28,
    sampler: 'k_euler_ancestral',
    scale: 5,
    seed: 1249792778,
    width: 832,
    height: 1216,
    signed_hash: 'abc==',
    v4_prompt: {
      caption: { base_caption: prompt, char_captions: [{ char_caption: 'girl, red hair', centers: [{ x: 0.5, y: 0.5 }] }] },
      use_coords: false,
      use_order: true,
    },
    v4_negative_prompt: {
      caption: { base_caption: uc, char_captions: [{ char_caption: 'blurry', centers: [{ x: 0.5, y: 0.5 }] }] },
      legacy_uc: false,
    },
  })
}

function naiExif(prompt: string, uc = 'lowres'): Uint8Array {
  const envelope = {
    Comment: naiComment(prompt, uc),
    Description: prompt,
    'Generation time': '2.13',
    Software: 'NovelAI',
    Source: MODEL,
    Title: 'NovelAI generated image',
  }
  return tiffExif({
    ifd0: [[0x010e, prompt], [0x0131, MODEL], [0x010d, 'NovelAI generated image']],
    userComment: asciiUserComment(JSON.stringify(envelope)),
  })
}

function naiWebp(prompt: string, uc = 'lowres'): Blob {
  return new Blob([webpBytes([vp8Chunk(), { fourcc: 'EXIF', data: naiExif(prompt, uc) }])])
}

describe('NAI gallery webp', () => {
  it('UserComment 的 JSON 外壳按 NAI 解析,而不是整段塞进 prompt', async () => {
    const parsed = await parseImageMetadata(naiWebp('1girl, solo, year 2026'))
    expect(parsed.source).toBe('nai')
    expect(parsed.prompt).toBe('1girl, solo, year 2026')
    expect(parsed.negativePrompt).toBe('lowres')
    expect(parsed.parameters.seed).toBe(1249792778)
    expect(parsed.parameters.size).toBe('832x1216')
    // 外壳里的 Software 是 "NovelAI";IFD0 那个同名标签存的是模型串,不能混进来
    expect(parsed.parameters.software).toBe('NovelAI')
    expect(parsed.parameters.source).toBe(MODEL)
    expect(parsed.v4Data?.characters).toHaveLength(1)
    expect(parsed.v4Data?.characters[0].prompt).toBe('girl, red hair')
    expect(parsed.diagnostics?.matchedBy).toBe('nai:exif-usercomment-json')
    expect(parsed.diagnostics?.container).toBe('webp')
  })

  it('IFD0 文本标签作为条目可见,但不算没消费', async () => {
    const parsed = await parseImageMetadata(naiWebp('1girl'))
    const keywords = parsed.diagnostics?.entries.map(entry => entry.keyword)
    expect(keywords).toEqual(['UserComment', 'ImageDescription', 'Software', 'DocumentName'])
    expect(parsed.diagnostics?.unconsumedKeys).toEqual([])

    const container = await readMetadataContainer(naiWebp('1girl'))
    expect(container.kind).toBe('webp')
    expect(container.entries.find(entry => entry.keyword === 'Software')?.text).toBe(MODEL)
  })

  it('ASCII 指示符下直接写的 UTF-8(日文 / 韩文提示词)不乱码', async () => {
    const prompt = '完璧な解剖学、2::正確な背景構造::、1man, [외형]'
    const parsed = await parseImageMetadata(naiWebp(prompt, '低品質'))
    expect(parsed.prompt).toBe(prompt)
    expect(parsed.negativePrompt).toBe('低品質')
  })

  it('不是 NAI 外壳的 JSON 仍按未识别处理', async () => {
    const exif = tiffExif({ userComment: asciiUserComment('{"foo": 1}') })
    const parsed = await parseImageMetadata(new Blob([webpBytes([vp8Chunk(), { fourcc: 'EXIF', data: exif }])]))
    expect(parsed.source).toBe('unknown')
    expect(parsed.diagnostics?.matchedBy).toBe('exif-usercomment-unparsed')
  })

  it('SD 写在 UserComment 里的 infotext 照旧走 SD', async () => {
    const exif = tiffExif({ userComment: asciiUserComment(sdParametersText()) })
    const parsed = await parseImageMetadata(new Blob([webpBytes([vp8Chunk(), { fourcc: 'EXIF', data: exif }])]))
    expect(parsed.source).toBe('sd')
    expect(parsed.diagnostics?.matchedBy).toBe('sd:exif-usercomment')
  })
})

describe('SD infotext — 正向提示词为空', () => {
  it('以 Negative prompt: 打头时,负面提示词不被读成正向', () => {
    const parsed = parseSDWebUI('Negative prompt: lowres, bad hands\nSteps: 20, Seed: 1')
    expect(parsed.prompt).toBe('')
    expect(parsed.negativePrompt).toBe('lowres, bad hands')
    expect(parsed.parameters.steps).toBe(20)
  })
})

describe('NAI gallery webp — 写回', () => {
  const strip = ({ diagnostics: _diagnostics, ...rest }: ParsedMetadata) => rest

  async function bytesOf(blob: Blob): Promise<Uint8Array> {
    return new Uint8Array(await blob.arrayBuffer())
  }

  function contains(haystack: Uint8Array, needle: string): boolean {
    const bytes = new TextEncoder().encode(needle)
    outer: for (let i = 0; i + bytes.length <= haystack.length; i++) {
      for (let j = 0; j < bytes.length; j++) if (haystack[i + j] !== bytes[j]) continue outer
      return true
    }
    return false
  }

  it('不改任何字段时,解析 → 写入 → 再解析恒等', async () => {
    const original = naiWebp('1girl, solo')
    const before = await parseImageMetadata(original)
    const after = await parseImageMetadata(await writeNAIWebPMetadata(original, before))
    expect(strip(after)).toEqual(strip(before))
    expect(after.diagnostics?.matchedBy).toBe('nai:exif-usercomment-json')
  })

  it('改 prompt / 负面 / 角色提示词后读回新值,其余键原样', async () => {
    const original = naiWebp('1girl, solo')
    const parsed = await parseImageMetadata(original)
    const edited: ParsedMetadata = {
      ...parsed,
      prompt: '2girls, 夕焼け, 노을',
      negativePrompt: '低品質',
      v4Data: parsed.v4Data && {
        ...parsed.v4Data,
        characters: parsed.v4Data.characters.map(c => ({ ...c, prompt: 'girl, 银发', negative: 'bad hands' })),
      },
    }
    const after = await parseImageMetadata(await writeNAIWebPMetadata(original, edited))

    expect(after.prompt).toBe('2girls, 夕焼け, 노을')
    expect(after.negativePrompt).toBe('低品質')
    expect(after.v4Data?.characters[0].prompt).toBe('girl, 银发')
    expect(after.v4Data?.characters[0].negative).toBe('bad hands')
    // base_caption 原本等于顶层 prompt / uc,跟着换
    expect(after.v4Data?.basePrompt).toBe('2girls, 夕焼け, 노을')
    expect(after.v4Data?.baseNegative).toBe('低品質')
    expect(after.parameters.signed_hash).toBe('abc==')
    expect(after.parameters.seed).toBe(1249792778)

    // 外壳键序不变,不新增键;IFD0 只换 ImageDescription
    const entries = after.diagnostics?.entries ?? []
    const envelope = JSON.parse(entries.find(e => e.keyword === 'UserComment')!.text) as Record<string, unknown>
    expect(Object.keys(envelope)).toEqual(['Comment', 'Description', 'Generation time', 'Software', 'Source', 'Title'])
    expect(envelope['Generation time']).toBe('2.13')
    expect(entries.find(e => e.keyword === 'ImageDescription')?.text).toBe('2girls, 夕焼け, 노을')
    expect(entries.find(e => e.keyword === 'Software')?.text).toBe(MODEL)
    expect(entries.find(e => e.keyword === 'DocumentName')?.text).toBe('NovelAI generated image')
  })

  it('旧提示词不残留在文件里,图像块逐字节保留', async () => {
    const original = naiWebp('secret old prompt, 1girl')
    const parsed = await parseImageMetadata(original)
    const out = await bytesOf(await writeNAIWebPMetadata(original, { ...parsed, prompt: 'new prompt' }))

    expect(contains(out, 'secret old prompt')).toBe(false)
    const before = readRiffChunks(await bytesOf(original))
    const after = readRiffChunks(out)
    expect(after.map(c => c.fourcc)).toEqual(before.map(c => c.fourcc))
    expect(after[0].data).toEqual(before[0].data)   // VP8X:EXIF 标志位还亮着
    expect(after[1].data).toEqual(before[1].data)   // VP8
  })

  it('反复导出不累加:第二次导出与第一次逐字节相同', async () => {
    const original = naiWebp('1girl')
    const parsed = await parseImageMetadata(original)
    const first = await writeNAIWebPMetadata(original, { ...parsed, prompt: '1girl, edited' })
    const reparsed = await parseImageMetadata(first)
    const second = await writeNAIWebPMetadata(first, reparsed)
    expect(await bytesOf(second)).toEqual(await bytesOf(first))
  })

  it('带 Exif\0\0 头的 EXIF 块,头原样保留', async () => {
    const header = [0x45, 0x78, 0x69, 0x66, 0, 0]
    const exif = naiExif('1girl')
    const prefixed = new Uint8Array([...header, ...exif])
    const blob = new Blob([webpBytes([vp8Chunk(), { fourcc: 'EXIF', data: prefixed }])])
    const parsed = await parseImageMetadata(naiWebp('1girl'))

    const out = readRiffChunks(await bytesOf(await writeNAIWebPMetadata(blob, { ...parsed, prompt: 'next' })))
    const data = out.find(c => c.fourcc === 'EXIF')!.data
    expect([...data.slice(0, 6)]).toEqual(header)
    const description = parseTiff(data.subarray(6)).ifd0.find(e => e.tag === 0x010e)!
    expect(new TextDecoder().decode(description.value)).toBe('next ')
  })

  it('TIFF 里有挪了偏移就失效的结构(IFD1)时拒绝,不去猜', async () => {
    const exif = naiExif('1girl')
    // IFD0 有 4 条目(3 个文本标签 + ExifIFD 指针),其后 4 字节是下一个 IFD 的偏移
    new DataView(exif.buffer, exif.byteOffset).setUint32(8 + 2 + 4 * 12, 8)
    const blob = new Blob([webpBytes([vp8Chunk(), { fourcc: 'EXIF', data: exif }])])
    const parsed = await parseImageMetadata(naiWebp('1girl'))
    await expect(writeNAIWebPMetadata(blob, parsed)).rejects.toMatchObject({ code: 'unsupported-layout' })
  })

  it('UserComment 不是 NAI 外壳时拒绝', async () => {
    const exif = tiffExif({ userComment: asciiUserComment(sdParametersText()) })
    const blob = new Blob([webpBytes([vp8Chunk(), { fourcc: 'EXIF', data: exif }])])
    const parsed = await parseImageMetadata(blob)
    const error = await writeNAIWebPMetadata(blob, parsed).catch((err: unknown) => err)
    expect(error).toBeInstanceOf(MetadataWriteError)
    expect((error as MetadataWriteError).code).toBe('unsupported-source')
  })
})
