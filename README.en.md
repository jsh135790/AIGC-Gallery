<div align="center">
  <img src="docs/images/aigc-gallery-a1.png" alt="AIGC Gallery — 藏画匣" width="128" height="128" />
  <h1>AIGC Gallery</h1>
  <p>A local manager for AI-generated images</p>
  <p>
    <img src="https://img.shields.io/badge/Chrome-✓-0078D7?style=flat-square&logo=googlechrome&logoColor=white" alt="Chrome">
    <img src="https://img.shields.io/badge/Edge-✓-0078D7?style=flat-square&logo=microsoftedge&logoColor=white" alt="Edge">
    <a href="#browser-compatibility"><img src="https://img.shields.io/badge/Firefox-partial%20support-B45309?style=flat-square&logo=firefox&logoColor=white" alt="Firefox: partial support" title="Local folder storage and complete backups are currently unavailable. Click for compatibility details."></a>
    <img src="https://img.shields.io/badge/Group-1046260326-0078D7?style=flat-square&logo=QQ&logoColor=white" alt="QQGroup">
  </p>
  <p><a href="README.md">简体中文</a> · <strong>English</strong></p>
  <p>
    <a href="https://github.com/jsh135790/AIGC-Gallery/releases">Download</a> ·
    <a href="CHANGELOG.md">Changelog</a> ·
    <a href="https://github.com/jsh135790/AIGC-Gallery/issues">Report an issue</a> ·
    <a href="LICENSE">GPL-3.0</a>
  </p>
  <p>
    <a href="https://github.com/jsh135790/AIGC-Gallery/releases/tag/v4.0.0">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/banner-en-dark.svg">
        <img src="docs/images/banner-en-light.svg" alt="AIGC Gallery 4.0: Infinite canvas, Local folder storage" width="100%">
      </picture>
    </a>
  </p>
</div>

AIGC Gallery is a local AI image manager that runs in the browser. It supports image metadata from Stable Diffusion WebUI, NovelAI, and ComfyUI. No account, backend, or API key is required. Images are processed on your device and are not uploaded.

The library can be stored in a local folder or in browser storage (IndexedDB). The app is a single `index.html` file that works offline and can also be deployed as a static website.

On startup, the app contacts GitHub to check for a new version. No library data is sent. You can turn this off under **About → Settings**.

## Features

| Feature | Description |
| --- | --- |
| AIGC Library | Import images in bulk and manage them by category, tag, and favorites, with search, batch actions, and grid and masonry views |
| Artist Gallery | Manage artist prompts in groups, with sample images, style categories, tags, ratings, and favorites; JSON import and export |
| Infinite canvas (preview) | Combine artists with adjustable weights into an artist string in SD or NovelAI syntax; upload results and compare them |
| Metadata editor | Edit prompts, generation parameters, and character prompts of SD WebUI / NovelAI images, then export or save to the library |
| Metadata inspector | View raw metadata, parsed fields, and reading status, including ComfyUI; check and complete library metadata |
| Metadata scrubber | Remove all metadata, or only prompts or selected fields, with batch processing |
| Privacy mode | Mark content as NSFW and blur it, or blur everything with one click; affects display only and does not encrypt data |
| Storage & backup | Local folder or browser storage, with migration in both directions; full backup and restore |
| Interface | English / Chinese, light / dark / system theme, custom accent color |

## Getting started

### Deploy (recommended)

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https://github.com/jsh135790/AIGC-Gallery)

- **Vercel**: click the button above to clone the repository to your own Git account and deploy it. Use the Vite preset, build command `npm run build`, and output directory `dist`. To update, sync the repository first, then redeploy. `*.vercel.app` domains may be unreachable from mainland China; a custom domain is recommended there.
- **Other static servers**: run `npm run build` and upload `dist/index.html` to an HTTPS static site (Nginx, Cloudflare Pages, GitHub Pages, etc.).

### Open locally

1. Download a release archive from [Releases](https://github.com/jsh135790/AIGC-Gallery/releases) and extract it.
2. Open `index.html` in desktop Chrome or Edge.
3. Choose a [library storage location](#library-storage) when adding content for the first time.

When the app is opened this way, the browser does not keep folder permissions. With local folder storage, select the library folder again each time you open the app. To update, replace the old `index.html` with the new one.

### Run from source

Requires [Node.js](https://nodejs.org/) 22.12 or later. Node.js 24 LTS is recommended.

Download the source or clone the repository, then run the launcher in the root directory:

- **Windows**: double-click `start.bat`
- **macOS / Linux**: run `bash start.sh` in a terminal

The launcher installs dependencies on the first run or when they change (internet access required), then opens [http://localhost:5173](http://localhost:5173). Keep the terminal window open while using the app, and press **Ctrl+C** to stop.

To run it manually:

```bash
git clone https://github.com/jsh135790/AIGC-Gallery.git
cd AIGC-Gallery
npm ci
npm run dev
```

The port is fixed at 5173. If it is in use, the server exits with an error.

### Upgrade from 3.x

Create a full backup before upgrading. See the [v4.0.0 release notes](https://github.com/jsh135790/AIGC-Gallery/releases/tag/v4.0.0) for the steps.

## Metadata support

| Format | Read | Edit and export | Scrub |
| --- | --- | --- | --- |
| SD WebUI PNG | Prompts, generation parameters, and other fields | Supported | All or by field |
| NovelAI PNG | Prompts, generation parameters, v4 character prompts and positions | Supported | All or by field |
| NovelAI WebP | Same as above | Supported | All |
| ComfyUI PNG | Workflow and API formats, node information | Not supported | All |
| Other JPEG / WebP | Generation parameters in EXIF `UserComment` | Not supported | All |
| AVIF | Generation parameters in EXIF `UserComment` | Not supported | Not supported |
| PNG without metadata | — | Enter values and export as SD or NovelAI | — |

Hidden metadata stored in PNG pixels (stealth) can be read and is updated after editing. The editor shows a warning when it cannot be updated.

### Edit

Upload an image in **Toolbox → Metadata editor**, or open it from the image details in the library. After editing, export it as a new file. Images opened from the library can also be saved with **Save to library**, which replaces that image in the library. Neither option changes the original file you imported.

Unmodified fields keep their original values. Edited PNGs include the edit time and app version. Refreshing or closing the page discards unsaved changes.

### Check and complete

View a single image in **Toolbox → Metadata inspector**, or switch to **Check library** to compare the original images with the library records.

The check does not modify the library. **Complete metadata** fills in missing parameters and updates the raw metadata. Prompts are reread only for images that failed to parse. Tags, favorites, and categories stay unchanged.

### Scrub

Add images in **Toolbox → Metadata scrubber**, or open it from the image details or the library's multi-select bar.

| Scrub mode | Scope | Supported formats |
| --- | --- | --- |
| Remove all | All metadata, including hidden metadata | PNG / WebP / JPEG |
| Hide prompts | Prompts, references, and unknown fields; generation parameters are kept | SD / NovelAI PNG |
| Custom | Selected fields | SD / NovelAI PNG |

Results are download only and do not modify the library. Multiple images are packed into a ZIP file. Files are renamed by default; select **Keep original filenames** to keep the names, which may contain prompts and seeds.

### Automatic tag extraction

**Extract tags from prompts** is off by default. It is intended for comma-separated prompts, can be turned on under **About → Settings**, and applies only to images imported afterwards.

## Library storage

Choose a storage location when adding content for the first time. You can migrate or switch later under **About → Storage**.

| Option | Description |
| --- | --- |
| Create library folder (Recommended) | Stored in a local folder you select, unaffected by clearing browser data, and can be opened in other browsers or on other devices |
| Open existing library folder | Continue using a library folder you created earlier |
| Use browser storage | Stored in the current browser; clearing site data also deletes the library |

### Local folder

Original images are stored in `media/` and data is stored as JSON in `records/`. Changes are written to the folder after about 2 seconds. If the selected folder already contains other files, the library is created in a subfolder named "AIGC Gallery 图库".

- You can browse and search while the folder is disconnected. Connect it before saving changes, importing images, or viewing originals.
- Do not edit the same library in multiple browsers or devices at the same time. If a conflict is detected, sync pauses, and you can discard the unwritten local changes and reload from the folder.
- Browsers grant folder permissions per site address. If you choose "Allow on every visit", other pages at the same address can also read and write the folder, such as other local projects that use `localhost:5173`.

### Browser storage

Data is separate for each browser, profile, and site address. Changing the browser, domain, protocol, or port opens a different library. Existing data is not migrated automatically; use backup and restore to move it.

### Migrate and switch

- **Migrate to local folder**: copies and verifies each original image, and removes the browser copies only after all of them pass. Cancelling or a failure leaves existing data intact, and selecting the same folder resumes the migration.
- **Migrate to browser storage**: copies the library to the browser and keeps the folder.
- **Switch library folder**: opens another library folder. If browser storage already contains a library, migrate it to a local folder first, or create a full backup and select **Replace and open**.

## Backup and restore

These features are under **About → Storage**.

### Storage protection

Storage protection prevents the browser from automatically clearing the library when space runs low. The app requests it once library data exists, and you can also turn it on manually. The browser decides whether to grant it.

Storage protection does not prevent site data from being cleared manually and does not replace a backup.

### Create a backup

Click **Back up to folder** and choose a location. Each backup creates a separate `backup-` folder, does not overwrite existing backups, and takes about as much space as the library. With local folder storage, connect the library folder first.

A backup includes:

- Library images and artist sample images, with their original file contents
- Artists, groups, categories, tags, favorites, ratings, NSFW marks, and canvases
- Settings such as language, theme, accent color, and import preferences

Privacy mode, shortcut, and update check settings are stored on the current device only and are not included.

Keep the backup folder complete. An unfinished backup cannot be restored, and a backup cannot be opened directly as a library.

JSON export in the Artist Gallery contains only the details of the current group, without images, and does not replace a full backup.

### Restore a backup

A backup can only be restored to an empty library. Existing data is not merged or overwritten. Backups created in 3.x are supported; backups created in 4.0 cannot be restored in 3.x.

1. Open an empty library and close other tabs of the app. On first use, choose a storage location first.
2. Click **Select backup** and select the folder that starts with `backup-`.
3. After the check passes, click **Restore to empty library**.
4. When it finishes, click **Reload library**.

If the backup fails verification, nothing is imported. If the restore fails partway, the data already written is rolled back.

## Browser compatibility

| Feature | Desktop Chrome / Edge | Firefox / Safari |
| --- | --- | --- |
| AIGC Library, Artist Gallery, Infinite canvas, metadata tools | Supported | Basic features available; image formats depend on the browser |
| Storage protection | Supported; granted by the browser | Depends on the browser |
| Local folder storage | Supported | Not supported |
| Full backup and restore | Supported | Not supported |

Local folder storage and full backup require HTTPS or localhost, or opening the local HTML file directly. They are not available over plain HTTP.

Do not keep a library in a private / incognito window. Its data is deleted when the window is closed.

## Development and contributing

Built with Vue 3, TypeScript, Vite, Pinia, Dexie (IndexedDB), Tailwind CSS v4, shadcn-vue / Reka UI, ExifReader, pako, fflate, and hash-wasm.

| Command | Purpose |
| --- | --- |
| `npm run dev` | Start the development server |
| `npm run build` | Type-check and build `dist/index.html` |
| `npm test` | Run the tests |
| `npm run test:watch` | Run the tests in watch mode |
| `npm run test:launcher` | Test the launcher scripts |

To run a second instance, use `npm run dev -- --port 5180`. The two ports have separate browser storage.

[Issues](https://github.com/jsh135790/AIGC-Gallery/issues) and pull requests are welcome. For metadata issues, include the generation tool, browser version, steps to reproduce, and a sample image. Add new interface text in both English and Chinese, and run the tests after changing the parser.

## License and acknowledgments

Licensed under [GPL-3.0](LICENSE).

Thanks to [shadcn-vue](https://www.shadcn-vue.com/), [Reka UI](https://reka-ui.com/), [Dexie.js](https://dexie.org/), [ExifReader](https://github.com/mattiasw/ExifReader), and other open-source projects.

## Links

- [Linux DO](https://linux.do/)
