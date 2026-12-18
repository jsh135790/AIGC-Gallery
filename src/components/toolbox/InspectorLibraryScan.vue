<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted, watch } from 'vue'
import { ScanSearch, Wrench, Loader2, CheckCircle2, ChevronRight, Eye } from 'lucide-vue-next'
import {
  useAigcStore,
  type MetadataIssueKind,
  type MetadataScanResult,
} from '@/stores/aigcStore'
import { useI18n } from '@/composables/useI18n'
import { useToast } from '@/composables/useToast'
import { usePrivacyMode } from '@/composables/usePrivacyMode'
import { getThumbnail, librarySession } from '@/lib/library/runtime'
import { Button } from '@/components/ui/button'
import SectionLabel from '@/components/common/SectionLabel.vue'

/*
 * 第二个模式:全库扫描。
 *
 * 先出数字再动手 —— 扫描是**只读**的,它只回答"有多少张图、丢了什么"。
 * 回补是另一次显式点击,而且只补不覆盖:用户手动加的 tag、改过的 prompt
 * 一律不碰(规则写在 aigcStore.backfillMetadata 的注释里)。
 */
const emit = defineEmits<{
  inspect: [imageId: number]
}>()

const store = useAigcStore()
const { t } = useI18n()
const toast = useToast()
const privacy = usePrivacyMode()

const scanning = ref(false)
const backfilling = ref(false)
const progress = ref({ done: 0, total: 0 })
const result = ref<MetadataScanResult | null>(null)
// 换了库:扫描结果按 id 指向旧库的行,回补会落到别的图上
watch(librarySession.generation, () => { result.value = null; filter.value = null })
/** 按问题类型筛选。单选,再点一次取消 */
const filter = ref<MetadataIssueKind | null>(null)

/*
 * 色点与标签同色:红 = 正文取不到,橙 = 读出来了但和库不一致,琥珀 = 能补上。
 * 顺序就是计数 chip 的排列顺序,严重的在前。
 */
const ISSUE_META: Record<MetadataIssueKind, { label: string; text: string; dot: string }> = {
  'decode-failed': { label: 'inspector.issue.decodeFailed', text: 'text-destructive', dot: 'bg-destructive' },
  'encoding-fallback': { label: 'inspector.issue.encodingFallback', text: 'text-warning', dot: 'bg-warning' },
  'raw-mismatch': { label: 'inspector.issue.rawMismatch', text: 'text-warning', dot: 'bg-warning' },
  'missing-params': { label: 'inspector.issue.missingParams', text: 'text-primary', dot: 'bg-primary' },
  'stealth-unflagged': { label: 'inspector.issue.stealthUnflagged', text: 'text-primary', dot: 'bg-primary' },
  'source-mismatch': { label: 'inspector.issue.sourceMismatch', text: 'text-primary', dot: 'bg-primary' },
  'missing-v4': { label: 'inspector.issue.missingV4', text: 'text-primary', dot: 'bg-primary' },
}
const ISSUE_ORDER = Object.keys(ISSUE_META) as MetadataIssueKind[]

const percent = computed(() =>
  progress.value.total ? Math.round((progress.value.done / progress.value.total) * 100) : 0
)

const busy = computed(() => scanning.value || backfilling.value)

const issueCounts = computed(() => {
  const counts = new Map<MetadataIssueKind, number>()
  for (const finding of result.value?.findings ?? []) {
    for (const issue of finding.issues) counts.set(issue, (counts.get(issue) ?? 0) + 1)
  }
  return ISSUE_ORDER.filter(kind => counts.has(kind)).map(kind => ({ kind, count: counts.get(kind)! }))
})

const visibleFindings = computed(() => {
  const findings = result.value?.findings ?? []
  const kind = filter.value
  return kind ? findings.filter(finding => finding.issues.includes(kind)) : findings
})

function toggleFilter(kind: MetadataIssueKind) {
  filter.value = filter.value === kind ? null : kind
}

/*
 * 结果行的缩略图。按 imageId 管 blob URL:结果变了就建新撤旧,卸载时全撤
 * (blob URL 生命周期是这个仓库的老坑)。用库里存的缩略图,不碰原图 blob。
 */
const thumbUrls = ref(new Map<number, string>())
// 缩略图要异步从 media 表取;结果变化很快时只认最后一次,URL 在所有 await 之后才创建,过期的一次不留 URL
let thumbToken = 0
watch(result, async next => {
  const token = ++thumbToken
  const ids = new Set((next?.findings ?? []).map(finding => finding.imageId))
  const blobs = new Map<number, Blob>()
  for (const id of ids) {
    if (thumbUrls.value.has(id)) continue
    const hash = store.images.find(image => image.id === id)?.mediaHash
    const thumbnail = hash ? await getThumbnail(hash).catch(() => undefined) : undefined
    if (thumbnail) blobs.set(id, thumbnail)
  }
  if (token !== thumbToken) return

  const urls = new Map<number, string>()
  for (const id of ids) {
    const existing = thumbUrls.value.get(id)
    const blob = blobs.get(id)
    if (existing) urls.set(id, existing)
    else if (blob) urls.set(id, URL.createObjectURL(blob))
  }
  for (const [id, url] of thumbUrls.value) {
    if (!ids.has(id)) URL.revokeObjectURL(url)
  }
  thumbUrls.value = urls
})

onUnmounted(() => {
  thumbToken++
  for (const url of thumbUrls.value.values()) URL.revokeObjectURL(url)
})

/* 只遮缩略图,文字不遮。reveal key 与图库卡片 / 详情面板共用 aigc:<id> */
function isMasked(imageId: number): boolean {
  const nsfw = store.images.find(image => image.id === imageId)?.nsfw
  return privacy.isMasked(`aigc:${imageId}`, nsfw)
}

/*
 * 只有 /aigc 与 /gallery 会 loadAll。直接落在这个 tab 上(或刷新)时 images 是空的,
 * 扫描按钮会莫名其妙地灰着 —— 自己把库拉起来。loadAll 走 enqueueImageMutation,
 * 与图库页各自调用不会打架。
 */
onMounted(() => {
  if (!store.images.length) void store.loadAll()
})

async function runScan() {
  scanning.value = true
  result.value = null
  filter.value = null
  progress.value = { done: 0, total: store.images.length }
  try {
    result.value = await store.scanMetadataIntegrity((done, total) => {
      progress.value = { done, total }
    })
  } catch {
    toast.error(t('inspector.scanFailed'))
  } finally {
    scanning.value = false
  }
}

async function runBackfill() {
  const findings = result.value?.findings ?? []
  if (!findings.length) return
  backfilling.value = true
  progress.value = { done: 0, total: findings.length }
  try {
    const { updated, failed } = await store.backfillMetadata(
      findings.map(f => f.imageId),
      (done, total) => { progress.value = { done, total } }
    )
    /*
     * 逐行失败(写库被拒、结构化克隆失败)不再静默 —— 只报「补了 N 条」时,
     * 数字对不上会被当成"扫描误报"。失败数走 error 提示,细节在 console。
     */
    if (failed) {
      toast.error(t('inspector.backfillPartial', { n: updated, failed }))
    } else {
      toast.success(t('inspector.backfillDone', { n: updated }))
    }
    // 回补后重扫,让剩下的问题(真解不开的块)如实留在列表里
    await runScan()
  } catch {
    toast.error(t('inspector.backfillFailed'))
  } finally {
    backfilling.value = false
  }
}
</script>

<template>
  <div class="flex flex-col gap-4">
    <!-- 操作区:一行按钮 + 进度 -->
    <section class="panel flex flex-col gap-3 rounded-lg p-4">
      <SectionLabel>{{ t('inspector.scanTitle') }}</SectionLabel>

      <div class="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Button size="sm" class="h-8 gap-2 text-xs" :disabled="busy || !store.images.length" @click="runScan">
          <Loader2 v-if="scanning" class="h-3.5 w-3.5 animate-spin" />
          <ScanSearch v-else class="h-3.5 w-3.5" />
          {{ t('inspector.runScan') }}
        </Button>

        <Button
          v-if="result?.findings.length"
          size="sm"
          variant="outline"
          class="h-8 gap-2 text-xs"
          :disabled="busy"
          @click="runBackfill"
        >
          <Loader2 v-if="backfilling" class="h-3.5 w-3.5 animate-spin" />
          <Wrench v-else class="h-3.5 w-3.5" />
          {{ t('inspector.runBackfill') }} · {{ result.findings.length }}
        </Button>

        <!-- 进度条推到行尾,窄屏换行后占满一行 -->
        <div v-if="busy" class="flex min-w-[12rem] flex-1 items-center gap-2.5 sm:ml-auto sm:max-w-xs">
          <div class="h-1 flex-1 overflow-hidden rounded-full bg-muted">
            <div class="h-full rounded-full bg-primary transition-[width] duration-200" :style="{ width: `${percent}%` }" />
          </div>
          <span class="readout shrink-0 text-2xs text-dim">{{ progress.done }} / {{ progress.total }}</span>
        </div>
        <span v-else-if="store.isLoading" class="text-xs text-dim">{{ t('inspector.libraryLoading') }}</span>
        <span v-else-if="!store.images.length" class="text-xs text-dim">{{ t('inspector.libraryEmpty') }}</span>
      </div>

      <!-- 长句不用 .micro:英文下它会整句大写 -->
      <p v-if="result?.findings.length" class="text-2xs leading-relaxed text-warning">
        {{ t('inspector.backfillSafety') }}
      </p>
    </section>

    <!-- 结果 -->
    <section v-if="result" class="flex flex-col gap-2.5">
      <SectionLabel>
        {{ t('inspector.scanned') }} {{ result.scanned }} · {{ t('inspector.affected') }} {{ result.findings.length }}
      </SectionLabel>

      <div v-if="!result.findings.length" class="flex items-center gap-2 text-xs text-muted-foreground">
        <CheckCircle2 class="h-4 w-4 text-primary" />
        {{ t('inspector.allClean') }}
      </div>

      <template v-else>
        <!-- 问题类型计数,兼作筛选 -->
        <div class="flex flex-wrap gap-1.5" role="group" :aria-label="t('inspector.filterLabel')">
          <button
            v-for="{ kind, count } in issueCounts"
            :key="kind"
            type="button"
            class="border flex h-7 items-center gap-1.5 rounded-full px-3 text-xs transition-colors"
            :class="filter === kind ? 'border-primary bg-primary/10 font-medium text-primary' : 'text-muted-foreground hover:bg-muted hover:text-foreground'"
            :aria-pressed="filter === kind"
            @click="toggleFilter(kind)"
          >
            <span class="h-1.5 w-1.5 shrink-0 rounded-full" :class="ISSUE_META[kind].dot" />
            {{ t(ISSUE_META[kind].label) }}
            <span class="readout text-dim">{{ count }}</span>
          </button>
        </div>

        <ul class="panel flex flex-col overflow-hidden rounded-lg">
          <li
            v-for="finding in visibleFindings"
            :key="finding.imageId"
            class="flex items-center gap-3 border-b px-3 py-2 transition-colors last:border-b-0 hover:bg-accent"
          >
            <div class="border relative h-10 w-10 shrink-0 overflow-hidden rounded-md bg-muted">
              <img
                v-if="thumbUrls.get(finding.imageId)"
                :src="thumbUrls.get(finding.imageId)"
                :alt="finding.filename"
                class="h-full w-full object-cover [--privacy-blur:8px]"
                :class="isMasked(finding.imageId) && 'privacy-mask'"
              />
              <button
                v-if="isMasked(finding.imageId)"
                type="button"
                class="absolute inset-0 flex items-center justify-center text-white/80 transition-colors hover:text-white"
                :aria-label="t('privacy.reveal')"
                :title="t('privacy.reveal')"
                @click.stop="privacy.reveal(`aigc:${finding.imageId}`)"
              >
                <Eye class="h-3.5 w-3.5" />
              </button>
            </div>

            <div class="flex min-w-0 flex-1 flex-col gap-1">
              <div class="flex items-baseline gap-2">
                <span class="min-w-0 flex-1 truncate font-mono text-xs" :title="finding.filename">
                  {{ finding.filename }}
                </span>
                <span v-if="finding.storedSource !== finding.parsedSource" class="readout shrink-0 text-2xs text-primary">
                  {{ finding.storedSource }} → {{ finding.parsedSource }}
                </span>
                <span v-else class="readout shrink-0 text-2xs text-dim">{{ finding.storedSource }}</span>
              </div>

              <div class="flex flex-wrap items-center gap-x-3 gap-y-0.5">
                <span
                  v-for="issue in finding.issues"
                  :key="issue"
                  class="flex items-center gap-1.5 text-2xs"
                  :class="ISSUE_META[issue].text"
                >
                  <span class="h-1 w-1 shrink-0 rounded-full" :class="ISSUE_META[issue].dot" />
                  {{ t(ISSUE_META[issue].label) }}
                </span>
              </div>

              <p v-if="finding.missingKeys.length" class="truncate font-mono text-2xs text-dim" :title="finding.missingKeys.join(', ')">
                {{ finding.missingKeys.join(', ') }}
              </p>
            </div>

            <Button
              variant="ghost"
              size="sm"
              class="h-7 shrink-0 gap-1 px-2 text-xs"
              @click="emit('inspect', finding.imageId)"
            >
              {{ t('inspector.inspectOne') }}
              <ChevronRight class="h-3.5 w-3.5" />
            </Button>
          </li>
        </ul>
      </template>
    </section>
  </div>
</template>
