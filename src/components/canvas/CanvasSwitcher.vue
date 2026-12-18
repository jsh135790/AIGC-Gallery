<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import { ChevronDown, Plus, Pencil, Trash2, Check } from 'lucide-vue-next'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { useCanvasStore } from '@/stores/canvasStore'
import { useI18n } from '@/composables/useI18n'
import { useToast } from '@/composables/useToast'
import { requireLibraryChoice } from '@/composables/useLibraryAccess'
import { canvasErrorKey } from '@/composables/useAddToCanvas'

/* 工具栏左端的画布切换:列表(带节点数)、新建、重命名、删除(先确认) */
const store = useCanvasStore()
const { t } = useI18n()
const toast = useToast()

const renameOpen = ref(false)
const renameValue = ref('')
const deleteOpen = ref(false)
const renameInput = ref<InstanceType<typeof Input> | null>(null)

const current = computed(() => store.current)

async function create() {
  if (!requireLibraryChoice()) return
  try {
    await store.createCanvas(t('canvas.untitled'))
  } catch (error) {
    toast.error(t(canvasErrorKey(error)))
  }
}

async function openRename() {
  if (!current.value) return
  renameValue.value = current.value.name
  renameOpen.value = true
  await nextTick()
}

async function saveRename() {
  const id = current.value?.id
  const name = renameValue.value.trim()
  if (id == null || !name) return
  renameOpen.value = false
  if (name === current.value?.name) return
  try {
    await store.renameCanvas(id, name)
  } catch (error) {
    toast.error(t(canvasErrorKey(error)))
  }
}

async function confirmDelete() {
  const id = current.value?.id
  deleteOpen.value = false
  if (id == null) return
  try {
    await store.deleteCanvas(id)
  } catch (error) {
    toast.error(t(canvasErrorKey(error)))
  }
}


</script>

<template>
  <DropdownMenu>
    <DropdownMenuTrigger as-child>
      <button
        type="button"
        class="flex h-8 max-w-56 shrink-0 items-center max-md:max-w-40 gap-1.5 rounded-full border bg-background pr-2.5 pl-3.5 text-[13px] font-medium transition-colors hover:bg-accent"
        :aria-label="t('canvas.switcher')"
      >
        <span class="truncate">{{ current?.name ?? t('canvas.title') }}</span>
        <ChevronDown class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      </button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="start" class="w-64">
      <DropdownMenuItem
        v-for="canvas in store.sortedCanvases"
        :key="canvas.id"
        class="gap-2"
        @select="store.select(canvas.id!)"
      >
        <Check class="h-3.5 w-3.5 shrink-0" :class="canvas.id === store.currentId ? 'opacity-100' : 'opacity-0'" />
        <span class="min-w-0 flex-1 truncate" :class="canvas.id === store.currentId && 'font-medium'">{{ canvas.name }}</span>
        <span class="readout shrink-0 text-[11px] text-muted-foreground">{{ canvas.nodes.length }}</span>
      </DropdownMenuItem>
      <DropdownMenuSeparator v-if="store.sortedCanvases.length" />
      <DropdownMenuItem class="gap-2" @select="create">
        <Plus class="h-3.5 w-3.5" />
        {{ t('canvas.new') }}
      </DropdownMenuItem>
      <DropdownMenuItem v-if="current" class="gap-2" @select="openRename">
        <Pencil class="h-3.5 w-3.5" />
        {{ t('canvas.rename') }}
      </DropdownMenuItem>
      <DropdownMenuItem v-if="current" class="gap-2 text-destructive focus:text-destructive" @select="deleteOpen = true">
        <Trash2 class="h-3.5 w-3.5" />
        {{ t('canvas.delete') }}
      </DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>

  <Dialog :open="renameOpen" @update:open="renameOpen = $event">
    <DialogContent class="w-[calc(100vw-2rem)] max-w-sm">
      <DialogHeader>
        <DialogTitle>{{ t('canvas.rename') }}</DialogTitle>
        <DialogDescription class="sr-only">{{ t('canvas.renamePrompt') }}</DialogDescription>
      </DialogHeader>
      <Input
        ref="renameInput"
        v-model="renameValue"
        :placeholder="t('canvas.renamePrompt')"
        :aria-label="t('canvas.renamePrompt')"
        @keydown.enter="saveRename"
      />
      <DialogFooter>
        <Button variant="outline" @click="renameOpen = false">{{ t('common.cancel') }}</Button>
        <Button :disabled="!renameValue.trim()" @click="saveRename">{{ t('common.save') }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>

  <Dialog :open="deleteOpen" @update:open="deleteOpen = $event">
    <DialogContent class="w-[calc(100vw-2rem)] max-w-sm">
      <DialogHeader>
        <DialogTitle>{{ t('canvas.deleteConfirmTitle', { name: current?.name ?? '' }) }}</DialogTitle>
        <DialogDescription>{{ t('canvas.deleteConfirmDesc') }}</DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <Button variant="outline" @click="deleteOpen = false">{{ t('common.cancel') }}</Button>
        <Button variant="destructive" @click="confirmDelete">{{ t('common.delete') }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
