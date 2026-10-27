import type { ScrubbableContainer } from './strip'

/*
 * NAI 下载的文件名本身就是「提示词前 80 字左右 + s-<seed>」。元数据清干净了文件名原样留着,
 * 等于白清 —— 所以默认换成中性名,保留原名要用户自己打开。
 */

const EXTENSION: Record<ScrubbableContainer, string> = { png: 'png', webp: 'webp', jpeg: 'jpg' }

function pad(value: number, width = 2): string {
  return String(value).padStart(width, '0')
}

/** `image-YYYYMMDD-NN.ext`,NN 从 01 起;超过 99 张自然变宽 */
export function neutralName(index: number, container: ScrubbableContainer, date = new Date()): string {
  const day = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
  return `image-${day}-${pad(index + 1)}.${EXTENSION[container]}`
}

/** 保留原名时只校正扩展名(字节是什么格式就叫什么) */
export function keepName(original: string, container: ScrubbableContainer): string {
  const base = original.replace(/\.[^./\\]+$/, '') || 'image'
  return `${base}.${EXTENSION[container]}`
}

/** zip 里不许重名:同名的依次加 `-2`、`-3` */
export function dedupeNames(names: string[]): string[] {
  const used = new Set<string>()
  return names.map(name => {
    let candidate = name
    const dot = name.lastIndexOf('.')
    const stem = dot > 0 ? name.slice(0, dot) : name
    const ext = dot > 0 ? name.slice(dot) : ''
    for (let n = 2; used.has(candidate.toLowerCase()); n++) candidate = `${stem}-${n}${ext}`
    used.add(candidate.toLowerCase())
    return candidate
  })
}
