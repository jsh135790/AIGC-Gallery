// ===== Artist Gallery Types =====

export interface Artist {
  id?: number
  name: string
  prompt: string
  category: string
  rating: number
  tags: string[]
  /** 样图的内容哈希,指向 `media` 表(v4 起原图不再存在行里)。多值索引,用于判断媒体是否仍被引用 */
  mediaHashes: string[]
  isFavorite: boolean
  /** 敏感内容标记,隐私遮挡据此判断(见 usePrivacyMode)。非索引字段,旧数据缺省即 false,无需升 schema 也无需回填 */
  nsfw?: boolean
  /** Owning page id. Nullable only during migration window; new artists always have a page. */
  pageId: number | null
  createdAt: Date
  updatedAt: Date
}

export interface ArtistPage {
  id?: number
  /** 仅标记程序创建且未修改的初始空分组，供空库恢复识别；非索引字段。 */
  isBootstrap?: boolean
  name: string
  color?: string
  icon?: string
  sortOrder: number
  createdAt: Date
  updatedAt: Date
}

/**
 * 内置风格分类。以中文值入库、显示时经 translateCategory 翻译;用户自定义的分类原样入库
 * (Artist.category 就是普通 string,没有独立的分类表 —— 「分类即数据」)。
 */
export const ARTIST_CATEGORIES: readonly string[] = [
  '写实', '二次元', '半写实', '概念艺术',
  '水彩风', '油画风', '插画', '像素风', '其他',
]

// ===== AIGC Image Types =====

export type ImageSource = 'sd' | 'nai' | 'comfyui' | 'unknown'

export interface ImageParameters {
  steps?: number
  sampler?: string
  cfgScale?: number
  seed?: number | string
  size?: string
  model?: string
  clipSkip?: number
  denoisingStrength?: number
  scheduler?: string
  loras?: string
  vae?: string
  // ComfyUI specific
  nodeCount?: number
  nodeTypes?: string[]
  [key: string]: unknown
}

export interface AIGCImage {
  id?: number
  folderId: number | null
  filename: string
  /** 原图的内容哈希(SHA-256),指向 `media` 表;原图与缩略图都在那里,行里只留引用 */
  mediaHash: string
  /** 原图像素宽高(非索引字段,旧数据缺省,由 backfillImageDims 回填;无需升 Dexie schema 版本) */
  width?: number
  height?: number
  source: ImageSource
  prompt: string
  negativePrompt: string
  parameters: ImageParameters
  rawMetadata: string
  v4Data?: NAIv4Data
  /**
   * 元数据藏在 alpha 通道(NovelAI Stealth PNG)。非索引字段,旧数据缺省,
   * 由 backfillMetadata 回填;无需升 Dexie schema 版本。
   * 编辑器据此警告"写回不会同步隐藏的那一份"。
   */
  stealth?: boolean
  tags: string[]
  isFavorite: boolean
  /** 敏感内容标记,隐私遮挡据此判断(见 usePrivacyMode)。非索引字段,旧数据缺省即 false,无需升 schema 也无需回填 */
  nsfw?: boolean
  createdAt: Date
  updatedAt: Date
}

/**
 * 一份媒体(原图 / 画师样图),按内容哈希寻址,画师与图库可能共用同一份。
 * 缩略图永远在这里(未连接文件夹时也要能显示网格);原图只在浏览器模式下存在 `blob` 里,
 * 文件夹模式下原图在 `media/<前两位>/<hash>.<ext>`,这一列留空。
 */
export interface MediaRecord {
  hash: string
  /** 原 Blob 的 MIME,恢复/下载时原样还原(可能为空串) */
  type: string
  size: number
  /** 按魔数识别的扩展名,决定文件夹里的文件名 */
  ext: string
  /** 来自 File 时保留,备份恢复时还原成 File */
  name?: string
  lastModified?: number
  thumb: Blob
  blob?: Blob
}

/** v3 之前的行形状,只给升级迁移和 v1 备份读取用 */
export interface LegacyImageFields {
  imageData?: Blob
  thumbnail?: Blob
}
export interface LegacyArtistFields {
  images?: Blob[]
  thumbnails?: string[]
}

export interface AIGCFolder {
  id?: number
  name: string
  description: string
  color: string
  icon: string
  sortOrder: number
  createdAt: Date
  updatedAt: Date
}

export interface Tag {
  id?: number
  name: string
  type: 'auto' | 'manual'
  count: number
}

// ===== Canvas Types =====

/** 配方拼串的语法:SD 写 `(串:1.2)`,NovelAI 写 `1.2::串::` */
export type RecipeSyntax = 'sd' | 'nai'

export interface RecipeInput {
  /** 画布内画师节点(或其墓碑)的节点 id,不是画师行 id */
  nodeId: string
  weight: number
}

/**
 * 画布节点。只存库里行的 id,不存哈希、缩略图或 Blob —— 媒体引用计数、备份 used 集合、
 * 缺文件检查都只看图片与画师两张表,节点要是直接持有哈希,那三处都得跟着改。
 *
 * 连线不单独存:输入线来自 `recipe.inputs`,结果线来自 `recipe.results`,
 * 图的语义只活在配方里,没有第二份数据可以不一致。
 */
export type CanvasNode = { id: string; x: number; y: number } & (
  | { kind: 'artist'; artistId: number }
  | { kind: 'image'; imageId: number }
  | { kind: 'recipe'; title: string; syntax: RecipeSyntax; inputs: RecipeInput[]; results: string[] }
  | { kind: 'note'; text: string; w: number }
  | { kind: 'region'; title: string; w: number; h: number }
  /**
   * 墓碑:库里被删的画师或图片。删行时在同一事务里改写,交出 id ——
   * 新工作副本从「现存最大 id + 1」重新计数,留着旧 id 的节点会悄悄指向下一张新图。
   */
  | { kind: 'gone'; was: 'artist' | 'image'; label: string })

export type CanvasNodeKind = CanvasNode['kind']
export type CanvasNodeOf<K extends CanvasNodeKind> = Extract<CanvasNode, { kind: K }>

export interface Canvas {
  id?: number
  name: string
  /** 数组顺序即绘制顺序;区域总画在最底层 */
  nodes: CanvasNode[]
  createdAt: Date
  updatedAt: Date
}

// ===== NovelAI v4 Character Prompt Types =====

export interface NAICharacterCenter {
  x: number
  y: number
}

export interface NAICharacterPrompt {
  idx: number
  prompt: string
  negative: string
  centers: NAICharacterCenter[]
}

export interface NAIv4Data {
  basePrompt: string
  baseNegative: string
  characters: NAICharacterPrompt[]
  useOrder: boolean
  useCoords: boolean
  legacyUc: boolean
}

// ===== Parser Types =====

export interface ParsedMetadata {
  source: ImageSource
  prompt: string
  negativePrompt: string
  parameters: ImageParameters
  rawText: string
  v4Data?: NAIv4Data
  /**
   * 元数据来自 alpha 通道隐写(NovelAI Stealth PNG)而非标准 tEXt。
   * 写回只会写标准 chunk,隐藏的那一份不会同步 —— 编辑器据此给警告。
   */
  stealth?: boolean
  /**
   * 原始条目表 + 识别过程,供元数据查看器使用。
   * 刻意**不入库**:它含嵌套数组,而 stripProxy 只做一层深;而且原图 Blob 一直留着,
   * 随时可以重新解析,没必要为诊断信息付存储代价。
   */
  diagnostics?: MetadataDiagnostics
}

export interface PngTextChunk {
  keyword: string
  text: string
}

/** 元数据容器类型。PNG 之外目前只走 EXIF UserComment 一条窄路 */
export type MetadataContainerKind = 'png' | 'jpeg' | 'webp' | 'avif' | 'unknown'

/**
 * 单个原始条目的解码结果。
 * - `ok` 正常
 * - `encoding-fallback` 严格 UTF-8 解码失败,按 Latin-1 回退(老工具的 tEXt 常见)
 * - `decompress-failed` zTXt / 压缩 iTXt 解压失败,正文不可用
 * - `malformed` 条目结构本身坏了,已跳过正文
 */
export type EntryDecodeStatus = 'ok' | 'encoding-fallback' | 'decompress-failed' | 'malformed'

/**
 * 容器里的一条原始元数据。刻意做成容器无关的形状(而非 PNG 专用),
 * 二期接 eXIf / XMP / 完整 EXIF 时不需要改结构。
 */
export interface RawMetadataEntry extends PngTextChunk {
  /** PNG 为 chunk 类型(tEXt / zTXt / iTXt);其他容器为容器专属标识 */
  entryType: string
  /** 原始载荷字节数(PNG 不含长度/类型/CRC) */
  byteLength: number
  status: EntryDecodeStatus
  /** iTXt 专有 */
  languageTag?: string
  translatedKeyword?: string
}

export interface MetadataContainer {
  kind: MetadataContainerKind
  entries: RawMetadataEntry[]
}

export interface MetadataDiagnostics {
  container: MetadataContainerKind
  /** 命中了哪条识别分支,查看器直接显示这个字符串 */
  matchedBy: string
  entries: RawMetadataEntry[]
  /** 读到了但没有映射进 prompt / parameters 的键 */
  unconsumedKeys: string[]
}

/**
 * 解析器往里报"我读到了但没消费的键"。
 * 做成收集器而不是返回值的一部分:只有解析器自己知道它消费了什么,
 * 在外面靠 diff 重算需要复制一份格式映射逻辑,那份副本一定会腐化。
 */
export interface ParseReport {
  unconsumedKeys: string[]
}


// ===== UI Types =====

export type SortOrder = 'asc' | 'desc'

export interface FolderNavItem {
  id: number | 'all' | 'uncategorized' | 'favorites'
  name: string
  icon: string
  color?: string
  count: number
  isSystem: boolean
}
