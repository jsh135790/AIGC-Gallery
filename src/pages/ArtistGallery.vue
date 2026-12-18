<script setup lang="ts">
import { ref, onMounted, computed, watch } from 'vue'
import { Plus, Heart, ArrowUpDown, Download, Upload, SlidersHorizontal } from 'lucide-vue-next'
import { useArtistStore, type ArtistDraft } from '@/stores/artistStore'
import LibraryUpgradeNotice from '@/components/storage/LibraryUpgradeNotice.vue'
import LibraryChooser from '@/components/storage/LibraryChooser.vue'
import { useLibraryUpgrade } from '@/lib/library/runtime'
import { requireLibraryChoice, useLibraryAccess } from '@/composables/useLibraryAccess'
import { useToast } from '@/composables/useToast'
import { useI18n } from '@/composables/useI18n'
import { Button } from '@/components/ui/button'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import SearchBar from '@/components/common/SearchBar.vue'
import AppShell from '@/components/layout/AppShell.vue'
import ArtistGrid from '@/components/gallery/ArtistGrid.vue'
import ArtistForm from '@/components/gallery/ArtistForm.vue'
import ArtistGroupPanel from '@/components/gallery/ArtistGroupPanel.vue'
import { downloadBlob } from '@/lib/download'
import type { Artist } from '@/types'

const store = useArtistStore()
const toast = useToast()
const { t, translateCategory } = useI18n()

const formOpen = ref(false)
const editingArtist = ref<Artist | null>(null)
const fileInput = ref<HTMLInputElement | null>(null)

const currentPageLabel = computed(() => {
  const p = store.pages.find(pg => pg.id === store.selectedPageId)
  return p?.name ?? ''
})

// 数据升级没完成时 store 不会载入;升级失败后点重试成功,要在这里补一次载入
const { state: upgradeState } = useLibraryUpgrade()
const upgradeBlocking = computed(() => upgradeState.value === 'running' || upgradeState.value === 'failed')
// 载入被升级失败挡住时记一笔,升级最终完成再补载(重试会经过 checking,不能看上一个状态)
let loadBlocked = false
function load() {
  loadBlocked = false
  store.loadAll().catch(error => {
    // 升级失败时 loadAll 会被写入门拒绝;原因由升级卡片展示,这里只记日志
    console.error('Failed to load artists:', error)
    if (upgradeState.value === 'failed') loadBlocked = true
  })
}
watch(upgradeState, next => {
  if (next === 'done' && loadBlocked) load()
})

onMounted(load)

const { needsChoice, generation } = useLibraryAccess()

// 换了库:正在编辑的画师在新库里不存在(或同 id 是另一个人),关掉表单
watch(generation, () => {
  formOpen.value = false
  editingArtist.value = null
})

function openAdd() {
  // 空库还没选存储方式:先选
  if (!requireLibraryChoice()) return
  editingArtist.value = null
  formOpen.value = true
}

function openEdit(artist: Artist) {
  // Always get the latest data from store to ensure reactivity
  const latestArtist = store.artists.find(a => a.id === artist.id)
  editingArtist.value = latestArtist || artist
  formOpen.value = true
}

async function handleSave(data: ArtistDraft) {
  if (editingArtist.value?.id) {
    await store.updateArtist(editingArtist.value.id, data)
    toast.success(t('artist.updated'))
  } else {
    await store.addArtist(data)
    toast.success(t('artist.added'))
  }
}

async function handleDelete(id: number) {
  await store.deleteArtist(id)
  toast.success(t('artist.deleted'))
}

async function handleExport() {
  try {
    const json = await store.exportCurrentPage()
    downloadBlob(new Blob([json], { type: 'application/json' }), `artist-${new Date().toISOString().slice(0, 10)}.json`)
    // 成功提示留在 try 里 —— 旧实现无条件弹,导出失败也报成功
    toast.success(t('artist.exportSuccess'))
  } catch {
    toast.error(t('artist.exportFailed'))
  }
}

function handleImportClick() {
  if (!requireLibraryChoice()) return
  fileInput.value?.click()
}

async function handleImport(e: Event) {
  const file = (e.target as HTMLInputElement).files?.[0]
  if (!file) return
  try {
    const text = await file.text()
    await store.importArtists(text)
    toast.success(t('artist.importSuccess'))
  } catch {
    toast.error(t('artist.importFailed'))
  }
}

function copyPrompt(_prompt: string) {
  toast.success(t('artist.promptCopied'))
}
</script>

<template>
  <AppShell>
    <template #sidebar>
      <ArtistGroupPanel />
    </template>

    <template #search>
      <SearchBar v-model="store.searchQuery" :placeholder="t('artist.searchPlaceholder')" class="w-full" />
    </template>

    <template #toolbar>
      <Select v-model="store.selectedCategory">
        <SelectTrigger class="h-9 w-[120px] shrink-0 cursor-pointer">
          <SelectValue :placeholder="t('artist.allCategories')" />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="all">{{ t('artist.allCategories') }}</SelectItem>
          <SelectItem
            v-for="cat in store.categories.filter(c => c !== 'all')"
            :key="cat"
            :value="cat"
          >
            {{ translateCategory(cat) }}
          </SelectItem>
        </SelectContent>
      </Select>
    </template>

    <template #toolbar-end>
      <Button
        variant="outline"
        size="sm"
        class="gap-1.5 h-8 cursor-pointer"
        :class="store.showFavoritesOnly && 'border-primary bg-primary/10 text-primary hover:bg-primary/15 hover:text-primary'"
        :aria-label="t('common.favorites')"
        @click="store.showFavoritesOnly = !store.showFavoritesOnly"
      >
        <Heart class="h-4 w-4" :class="store.showFavoritesOnly && 'fill-current'" />
        <span class="hidden sm:inline">{{ t('common.favorites') }}</span>
      </Button>

      <DropdownMenu>
        <DropdownMenuTrigger as-child>
          <Button variant="outline" size="sm" class="gap-1.5 h-8 cursor-pointer" :aria-label="t('common.more')">
            <SlidersHorizontal class="h-4 w-4" />
            <span class="hidden sm:inline">{{ t('common.more') }}</span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem @click="handleExport" class="gap-2">
            <Download class="h-4 w-4" />
            {{ t('artist.exportFavorites') }}
          </DropdownMenuItem>
          <DropdownMenuItem @click="handleImportClick" class="gap-2">
            <Upload class="h-4 w-4" />
            {{ t('artist.importData') }}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem @click="store.sortField = 'name'; store.sortOrder = 'asc'" class="gap-2">
            <ArrowUpDown class="h-4 w-4" />
            {{ t('artist.sortByName') }}
          </DropdownMenuItem>
          <DropdownMenuItem @click="store.sortField = 'rating'; store.sortOrder = 'desc'" class="gap-2">
            <ArrowUpDown class="h-4 w-4" />
            {{ t('artist.sortByRating') }}
          </DropdownMenuItem>
          <DropdownMenuItem @click="store.sortField = 'createdAt'; store.sortOrder = 'desc'" class="gap-2">
            <ArrowUpDown class="h-4 w-4" />
            {{ t('artist.sortByTime') }}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <Button size="sm" class="gap-1.5 h-8 cursor-pointer" :aria-label="t('artist.addArtist')" @click="openAdd">
        <Plus class="h-4 w-4" />
        <span class="hidden sm:inline">{{ t('artist.addArtist') }}</span>
      </Button>
    </template>

    <LibraryUpgradeNotice v-if="upgradeBlocking" />

    <template v-else>
    <!-- Results count -->
    <p class="mb-4 text-xs text-muted-foreground">
      {{ t('artist.totalCount', { count: String(store.filteredArtists.length) }) }}
      <span v-if="currentPageLabel"> · {{ currentPageLabel }}</span>
      <span v-if="store.searchQuery">{{ t('artist.searchResult', { query: store.searchQuery }) }}</span>
    </p>

    <!-- 空库还没选存储方式:空状态就是选择页 -->
    <LibraryChooser v-if="needsChoice && !store.isLoading && store.artists.length === 0" class="mt-4" />

    <!-- Grid -->
    <ArtistGrid
      v-else
      :artists="store.filteredArtists"
      :is-loading="store.isLoading || upgradeState === 'checking'"
      @toggle-favorite="store.toggleFavorite($event)"
      @view="openEdit"
      @copy="copyPrompt"
      @create-first="openAdd"
    />
    </template>

    <!-- Add/Edit Form Panel (with delete) -->
    <ArtistForm
      :open="formOpen"
      :edit-artist="editingArtist"
      @update:open="formOpen = $event"
      @save="handleSave"
      @delete="handleDelete"
    />

    <!-- Hidden file input for import -->
    <input
      ref="fileInput"
      type="file"
      accept=".json"
      class="hidden"
      @change="handleImport"
    />
  </AppShell>
</template>
