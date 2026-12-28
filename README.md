<div align="center">
  <img src="docs/images/aigc-gallery-a1.png" alt="AIGC Gallery — 藏画匣" width="128" height="128" />
  <h1>AIGC Gallery · 藏画匣</h1>
  <p>本地 AI 生成图片管理工具</p>
  <p>
    <img src="https://img.shields.io/badge/Chrome-✓-0078D7?style=flat-square&logo=googlechrome&logoColor=white" alt="Chrome">
    <img src="https://img.shields.io/badge/Edge-✓-0078D7?style=flat-square&logo=microsoftedge&logoColor=white" alt="Edge">
    <a href="#浏览器兼容性"><img src="https://img.shields.io/badge/Firefox-%E9%83%A8%E5%88%86%E6%94%AF%E6%8C%81-B45309?style=flat-square&logo=firefox&logoColor=white" alt="Firefox：部分支持" title="暂不支持本地文件夹存储与完整备份，点击查看兼容性说明"></a>
    <img src="https://img.shields.io/badge/Group-1046260326-0078D7?style=flat-square&logo=QQ&logoColor=white" alt="QQGroup">
  </p>
  <p><strong>简体中文</strong> · <a href="README.en.md">English</a></p>
  <p>
    <a href="https://github.com/jsh135790/AIGC-Gallery/releases">下载发布版</a> ·
    <a href="CHANGELOG.md">更新日志</a> ·
    <a href="https://github.com/jsh135790/AIGC-Gallery/issues">反馈问题</a> ·
    <a href="LICENSE">GPL-3.0</a>
  </p>
  <p>
    <a href="https://github.com/jsh135790/AIGC-Gallery/releases/tag/v4.0.0">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/banner-zh-CN-dark.svg">
        <img src="docs/images/banner-zh-CN-light.svg" alt="AIGC Gallery 4.0：无限画布、本地文件夹存储" width="100%">
      </picture>
    </a>
  </p>
</div>

AIGC Gallery 是一款在浏览器中运行的本地 AI 图片管理工具，支持 Stable Diffusion WebUI、NovelAI 和 ComfyUI 的图片元数据。无需账号、后端或 API Key，图片在本机处理，不会上传。

图库可保存在本地文件夹或浏览器存储（IndexedDB）中。应用为单个 `index.html` 文件，可离线使用，也可部署为静态网站。

启动时会访问 GitHub 检查新版本，不发送图库数据，可在「关于 → 设置」中关闭。

## 功能

| 功能 | 说明 |
| --- | --- |
| AIGC 图库 | 批量导入图片，按分类、标签和收藏管理，支持搜索、批量操作、网格与瀑布流视图 |
| 画师串画廊 | 分组管理画师串，可添加示例图、风格分类、标签、评分和收藏，支持 JSON 导入 / 导出 |
| 无限画布（预览） | 组合多位画师并调整权重，生成 SD 或 NovelAI 语法的画师串；上传结果图并对比 |
| 元数据编辑器 | 编辑 SD WebUI / NovelAI 图片的提示词、生成参数和角色提示词，导出或保存到图库 |
| 元数据查看器 | 查看原始元数据、解析结果和读取状态，支持 ComfyUI；检查并补全图库元数据 |
| 元数据清除 | 清除全部元数据，或仅清除提示词、指定字段，支持批量处理 |
| 隐私模式 | 标记 NSFW 内容并模糊显示，可一键遮挡全部内容；仅影响显示，不加密数据 |
| 存储与备份 | 本地文件夹或浏览器存储，可互相迁移；完整备份与恢复 |
| 界面 | 中文 / 英文，浅色 / 深色 / 跟随系统，自定义主题色 |

## 快速开始

### 部署使用（推荐）

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https://github.com/jsh135790/AIGC-Gallery)

- **Vercel**：点击上方按钮，将仓库克隆到自己的 Git 账号并部署。框架预设选择 Vite，构建命令 `npm run build`，输出目录 `dist`。更新时先同步仓库代码，再重新部署。`*.vercel.app` 域名在中国大陆可能无法访问，建议绑定自有域名。
- **其他静态服务器**：运行 `npm run build`，将 `dist/index.html` 上传到 HTTPS 静态站点（Nginx、Cloudflare Pages、GitHub Pages 等）。

### 本地打开

1. 在 [Releases](https://github.com/jsh135790/AIGC-Gallery/releases) 下载发布包并解压。
2. 使用桌面版 Chrome 或 Edge 打开 `index.html`。
3. 首次添加内容时选择[图库存储位置](#图库存储)。

以此方式打开时，浏览器不保留文件夹授权，使用本地文件夹存储需在每次打开后重新选择图库文件夹。更新时用新的 `index.html` 覆盖原文件。

### 从源码运行

需要 [Node.js](https://nodejs.org/) 22.12 或更高版本，推荐 Node.js 24 LTS。

下载源码或克隆仓库后，运行根目录的启动脚本：

- **Windows**：双击 `start.bat`
- **macOS / Linux**：在终端运行 `bash start.sh`

脚本会在首次运行或依赖更新时自动安装依赖（需要联网），启动后打开 [http://localhost:5173](http://localhost:5173)。使用期间请保留终端窗口，按 **Ctrl+C** 停止。

也可以手动运行：

```bash
git clone https://github.com/jsh135790/AIGC-Gallery.git
cd AIGC-Gallery
npm ci
npm run dev
```

端口固定为 5173，被占用时会报错退出。

### 从 3.x 升级

升级前请先创建完整备份，步骤见 [v4.0.0 发布说明](https://github.com/jsh135790/AIGC-Gallery/releases/tag/v4.0.0)。

## 元数据支持

| 格式 | 读取 | 编辑与导出 | 清除 |
| --- | --- | --- | --- |
| SD WebUI PNG | 提示词、生成参数及其他字段 | 支持 | 全部或按字段 |
| NovelAI PNG | 提示词、生成参数、v4 角色提示词与位置 | 支持 | 全部或按字段 |
| NovelAI WebP | 同上 | 支持 | 全部 |
| ComfyUI PNG | 工作流与 API 格式、节点信息 | 不支持 | 全部 |
| 其他 JPEG / WebP | EXIF `UserComment` 中的生成参数 | 不支持 | 全部 |
| AVIF | EXIF `UserComment` 中的生成参数 | 不支持 | 不支持 |
| 无元数据的 PNG | — | 填写后导出为 SD 或 NovelAI 格式 | — |

支持读取 PNG 像素中的隐藏元数据（stealth），编辑后同步更新；无法同步时编辑器会提示。

### 编辑

在「工具箱 → 元数据编辑器」中上传图片，或从图库的图片详情打开。编辑后可导出为新文件；从图库打开的图片还可「保存到图库」，替换图库中的该图片。两种方式都不会修改导入时选择的原文件。

未修改的字段保留原值。编辑后的 PNG 会附带编辑时间和应用版本。刷新或关闭页面会丢失未保存的修改。

### 检查与补全

在「工具箱 → 元数据查看器」中查看单张图片，或切换到「检查图库」，对比原图与图库记录。

检查不会修改图库。点击「补全元数据」后，将补全缺失的参数并更新原始元数据，仅对解析失败的图片重新读取提示词；标签、收藏和分类不变。

### 清除

在「工具箱 → 元数据清除」中添加图片，或从图片详情、图库多选栏打开。

| 清除方式 | 范围 | 支持格式 |
| --- | --- | --- |
| 全部清除 | 全部元数据，包括隐藏元数据 | PNG / WebP / JPEG |
| 隐藏提示词 | 提示词、参考与未识别字段，保留生成参数 | SD / NovelAI PNG |
| 自定义 | 所选字段 | SD / NovelAI PNG |

结果仅供下载，不会修改图库。多张图片打包为 ZIP。文件默认重新命名，可选择「保留原文件名」（原文件名可能包含提示词和种子）。

### 自动提取标签

「从提示词自动提取标签」默认关闭，适用于以逗号分隔的提示词，可在「关于 → 设置」中开启，仅对之后导入的图片生效。

## 图库存储

首次添加内容时选择存储位置，之后可在「关于 → 存储」中迁移或切换。

| 选项 | 说明 |
| --- | --- |
| 新建图库文件夹（推荐） | 保存在指定的本地文件夹中，清除浏览器数据不受影响，可在其他浏览器或设备上打开 |
| 打开现有图库文件夹 | 继续使用已创建的图库文件夹 |
| 使用浏览器存储 | 保存在当前浏览器中，清除网站数据会一并删除图库 |

### 本地文件夹

原图保存在 `media/`，数据以 JSON 格式保存在 `records/`，更改在约 2 秒后写入文件夹。所选文件夹中已有其他文件时，图库会创建在「AIGC Gallery 图库」子文件夹中。

- 未连接文件夹时可以浏览和搜索，保存更改、导入图片或查看原图前需先连接文件夹。
- 请勿同时在多个浏览器或设备上编辑同一图库。检测到冲突时同步会暂停，可放弃本地未写入的更改并从文件夹重新加载。
- 浏览器按访问地址授予文件夹权限。选择「每次访问都允许」后，同一地址下的其他网页也可读写该文件夹，例如共用 `localhost:5173` 的其他本地项目。

### 浏览器存储

数据按浏览器、用户配置和访问地址隔离。更换浏览器、域名、协议或端口后会打开另一份图库，原数据不会自动迁移，需通过备份与恢复转移。

### 迁移与切换

- **迁移到本地文件夹**：逐张复制并校验原图，全部通过后才删除浏览器中的副本。取消或失败不影响现有数据，重新选择同一文件夹可继续迁移。
- **迁移到浏览器存储**：将图库复制到浏览器，原文件夹保留。
- **切换图库文件夹**：打开其他图库文件夹。浏览器存储中已有图库时，需先迁移到本地文件夹，或创建完整备份后选择「清空当前图库并打开」。

## 备份与恢复

以下功能位于「关于 → 存储」。

### 存储保护

存储保护可防止浏览器在空间不足时自动清理图库。应用检测到图库数据后会自动申请，也可手动开启，是否批准由浏览器决定。

存储保护不能防止手动清除网站数据，不能代替备份。

### 创建备份

点击「备份到文件夹」并选择保存位置。每次备份创建一个独立的 `backup-` 文件夹，不覆盖已有备份，占用空间与图库大小相近。使用本地文件夹存储时，需先连接图库文件夹。

备份包含：

- 图库图片与画师示例图，保持原始文件内容
- 画师、分组、分类、标签、收藏、评分、NSFW 标记和无限画布
- 语言、主题、主题色和导入偏好等设置

隐私模式、快捷键和更新检查的设置仅保存在本机，不包含在备份中。

请完整保留备份文件夹。未完成的备份不能用于恢复，备份也不能直接作为图库打开。

画师串画廊的 JSON 导出仅包含当前分组的资料，不含图片，不能代替完整备份。

### 恢复备份

备份只能恢复到空图库，不会合并或覆盖已有数据。支持 3.x 创建的备份；4.0 创建的备份不能在 3.x 中恢复。

1. 打开空图库，关闭其他应用标签页。首次使用时先选择存储位置。
2. 点击「选择备份恢复」，选择 `backup-` 开头的文件夹。
3. 检查通过后，点击「恢复到当前空库」。
4. 完成后点击「重新加载图库」。

备份校验失败时不会导入；恢复中途失败时，已写入的数据会撤销。

## 浏览器兼容性

| 功能 | 桌面版 Chrome / Edge | Firefox / Safari |
| --- | --- | --- |
| 图库、画师串画廊、无限画布、元数据工具 | 支持 | 基本功能可用，图片格式取决于浏览器 |
| 存储保护 | 支持，由浏览器决定是否批准 | 取决于浏览器 |
| 本地文件夹存储 | 支持 | 不支持 |
| 完整备份与恢复 | 支持 | 不支持 |

本地文件夹存储和完整备份需通过 HTTPS 或 localhost 访问，或直接打开本地 HTML 文件，普通 HTTP 地址下不可用。

请勿在无痕 / 隐私窗口中保存图库，关闭窗口后数据会被清除。

## 开发与贡献

技术栈：Vue 3、TypeScript、Vite、Pinia、Dexie（IndexedDB）、Tailwind CSS v4、shadcn-vue / Reka UI、ExifReader、pako、fflate、hash-wasm。

| 命令 | 用途 |
| --- | --- |
| `npm run dev` | 启动开发服务器 |
| `npm run build` | 类型检查并构建 `dist/index.html` |
| `npm test` | 运行测试 |
| `npm run test:watch` | 以监听模式运行测试 |
| `npm run test:launcher` | 测试启动脚本 |

需要运行第二个实例时，使用 `npm run dev -- --port 5180`，两个端口的浏览器存储相互独立。

欢迎提交 [Issue](https://github.com/jsh135790/AIGC-Gallery/issues) 和 Pull Request。反馈元数据问题时，请附上生成工具、浏览器版本、复现步骤和示例图片。新增界面文案需同时提供中英文，修改解析器后请运行测试。

## 开源协议与致谢

本项目采用 [GPL-3.0](LICENSE) 协议。

感谢 [shadcn-vue](https://www.shadcn-vue.com/)、[Reka UI](https://reka-ui.com/)、[Dexie.js](https://dexie.org/)、[ExifReader](https://github.com/mattiasw/ExifReader) 等开源项目。

## 友情链接

- [Linux DO](https://linux.do/)
