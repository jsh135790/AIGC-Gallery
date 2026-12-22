<script setup lang="ts">
import { computed, ref } from 'vue'
import { Search, X } from 'lucide-vue-next'
import SegmentedControl from '@/components/common/SegmentedControl.vue'
import SectionLabel from '@/components/common/SectionLabel.vue'
import { useArtistStore } from '@/stores/artistStore'
import { useAigcStore } from '@/stores/aigcStore'
import { useI18n } from '@/composables/useI18n'
import type { CanvasItem } from '@/stores/canvasStore'
import type { CanvasNode } from '@/types'
import CanvasLibraryItem from './CanvasLibraryItem.vue'

/*
 * 画布页的素材栏。路由之间不能拖拽,所以画布要用的画师和图都从这里拖进去。
 * 渲染数量有上限:几千张图全挂上去,每张一个缩略图 URL,侧栏会卡;搜索收窄后再拖。
 */
const props = defineProps<{ nodes: CanvasNode[] }>()
const emit = defineEmits<{ add: [item: CanvasItem]; locate: [item: CanvasItem] }>()

const RENDER_LIMIT = 120

const artistStore = useArtistStore()
const aigcStore = useAigcStore()
const { t } = useI18n()

const source = ref<'artists' | 'images'>('artists')
const query = ref('')

const sourceOptions = computed(() => [
  { value: 'artists' as const, label: t('canvas.libraryArtists') },
  { value: 'images' as const, label: t('canvas.libraryImages') },
])

const onCanvas = computed(() => {
  const artists = new Set<number>()
  const images = new Set<number>()
  for (const node of props.nodes) {
    if (node.kind === 'artist') artists.add(node.artistId)
    else if (node.kind === 'image') images.add(node.imageId)
  }
  return { artists, images }
})

const needle = computed(() => query.value.trim().toLowerCase())

const entries = computed(() => {
  const q = needle.value
  if (source.value === 'artists') {
    const list = q
      ? artistStore.artists.filter(artist => artist.name.toLowerCase().includes(q) || artist.prompt.toLowerCase().includes(q))
      : artistStore.artists
    return list.map(artist => ({
      key: `artist:${artist.id}`,
      item: { kind: 'artist', id: artist.id! } as CanvasItem,
      name: artist.name,
      detail: artist.prompt,
      hash: artist.mediaHashes[0],
      nsfw: artist.nsfw,
      onCanvas: onCanvas.value.artists.has(artist.id!),
    }))
  }
  // 图库按新到旧,刚生成的结果图在最前面
  const list = (q
    ? aigcStore.images.filter(image => image.filename.toLowerCase().includes(q) || image.prompt.toLowerCase().includes(q))
    : aigcStore.images
  ).slice().sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
  return list.map(image => ({
    key: `image:${image.id}`,
    item: { kind: 'image', id: image.id! } as CanvasItem,
    name: image.filename,
    detail: image.prompt,
    hash: image.mediaHash,
    nsfw: image.nsfw,
    onCanvas: onCanvas.value.images.has(image.id!),
  }))
})
const shown = computed(() => entries.value.slice(0, RENDER_LIMIT))
const hidden = computed(() => Math.max(0, entries.value.length - RENDER_LIMIT))
</script>

<template>
  <div class="flex h-full flex-col">
    <div class="flex flex-col gap-3 p-4 pb-3">
      <SectionLabel>{{ t('canvas.library') }}</SectionLabel>
      <SegmentedControl v-model="source" :options="sourceOptions" :aria-label="t('canvas.librarySource')" stretch />
      <label class="relative block">
        <Search class="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
        <input
          v-model="query"
          type="search"
          class="h-8 w-full rounded-full border bg-background pr-8 pl-8 text-xs outline-none placeholder:text-dim [&::-webkit-search-cancel-button]:hidden"
          :placeholder="source === 'artists' ? t('canvas.searchArtists') : t('canvas.searchImages')"
          :aria-label="source === 'artists' ? t('canvas.searchArtists') : t('canvas.searchImages')"
        />
        <button
          v-if="query"
          type="button"
          class="absolute top-1/2 right-2 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded-full text-muted-foreground hover:bg-accent"
          :aria-label="t('aigc.clearSearch')"
          @click="query = ''"
        >
          <X class="h-3 w-3" />
        </button>
      </label>
    </div>
    <div class="min-h-0 flex-1 overflow-y-auto px-4 pb-4">
      <p v-if="!entries.length" class="px-1 py-6 text-center text-xs text-muted-foreground">{{ t(needle ? 'canvas.libraryNoMatch' : 'canvas.libraryEmpty') }}</p>
      <div v-else class="grid grid-cols-2 gap-x-2.5 gap-y-3">
        <CanvasLibraryItem
          v-for="entry in shown"
          :key="entry.key"
          :item="entry.item"
          :name="entry.name"
          :detail="entry.detail"
          :hash="entry.hash"
          :nsfw="entry.nsfw"
          :on-canvas="entry.onCanvas"
          @add="emit('add', entry.item)"
          @locate="emit('locate', entry.item)"
        />
      </div>
      <p v-if="hidden" class="readout pt-3 text-center text-[11px] text-muted-foreground">{{ t('canvas.libraryMore', { count: hidden }) }}</p>
    </div>
  </div>
</template>
