<script setup lang="ts">
import { computed } from 'vue'
import { MousePointer2, Hand, FlaskConical, StickyNote, BoxSelect, Undo2, Redo2, Minus, Plus, Maximize, ChevronDown } from 'lucide-vue-next'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useI18n } from '@/composables/useI18n'
import type { CanvasTool } from './CanvasBoard.vue'

/*
 * 画布底部的浮动工具条:选择 / 抓手、加节点、撤销重做、缩放。放在画布板外面(兄弟节点),
 * 在条上按下不会触发板的平移或框选。按钮不抢焦点(mousedown.prevent):否则点过「配方」再按 Space,
 * 会重复触发那个按钮,而不是临时平移。画布区 < 768px 时按钮只留图标(容器查询):带字的整条英文约 674px,
 * 加上两侧 16px 内缩,768 以下放不全;滚动条已藏起,放不全就会被无声裁掉。
 *
 * 再窄(画布区 < 512px,手机)整条放不下:加节点三项折成「＋▾」,缩放四项折成「100%▾」,
 * 两个菜单都向上开。缩放不能删 —— 画布没有双指缩放,手机上只剩这里能缩。
 * 菜单关闭时不把焦点还给触发按钮(close-auto-focus.prevent),理由同上:焦点留在按钮上,Space 会再点开它。
 */
const props = defineProps<{
  tool: CanvasTool
  zoom: number
  canUndo: boolean
  canRedo: boolean
}>()
const emit = defineEmits<{
  'update:tool': [tool: CanvasTool]
  add: [kind: 'recipe' | 'note' | 'region']
  undo: []
  redo: []
  zoomIn: []
  zoomOut: []
  zoomReset: []
  fit: []
}>()
const { t } = useI18n()

const tools = computed(() => [
  { value: 'select' as const, label: t('canvas.toolSelect'), icon: MousePointer2, key: 'V' },
  { value: 'hand' as const, label: t('canvas.toolHand'), icon: Hand, key: 'H' },
])
const adds = computed(() => [
  { kind: 'recipe' as const, label: t('canvas.addRecipe'), hint: t('canvas.addRecipeHint'), menuHint: t('canvas.recipeMenuHint'), icon: FlaskConical },
  { kind: 'note' as const, label: t('canvas.addNote'), hint: t('canvas.addNoteHint'), menuHint: '', icon: StickyNote },
  { kind: 'region' as const, label: t('canvas.addRegion'), hint: t('canvas.addRegionHint'), menuHint: t('canvas.regionMenuHint'), icon: BoxSelect },
])
const zoomLabel = computed(() => `${Math.round(props.zoom * 100)}%`)

const iconButton = 'flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-accent disabled:pointer-events-none disabled:opacity-45'
const menuTrigger = 'flex h-8 shrink-0 items-center gap-1 rounded-full px-2.5 transition-colors hover:bg-accent data-[state=open]:bg-accent @lg:hidden'

/* 步进项按住菜单不关,方便连点 */
function keepOpen(event: Event, action: () => void) {
  event.preventDefault()
  action()
}
</script>

<template>
  <div
    class="panel-float scrollbar-none flex max-w-full items-center gap-1 overflow-x-auto rounded-full p-1"
    role="toolbar"
    :aria-label="t('canvas.toolbar')"
    @mousedown.prevent
  >
    <div role="group" :aria-label="t('canvas.toolMode')" class="flex shrink-0 rounded-full bg-muted p-0.5">
      <button
        v-for="option in tools"
        :key="option.value"
        type="button"
        class="flex h-7 items-center gap-1.5 rounded-full px-2.5 text-xs whitespace-nowrap transition-colors"
        :class="option.value === tool ? 'bg-thumb font-medium text-foreground shadow-thumb' : 'text-muted-foreground hover:text-foreground'"
        :aria-pressed="option.value === tool"
        :title="`${option.label} (${option.key})`"
        @click="emit('update:tool', option.value)"
      >
        <component :is="option.icon" class="h-3.5 w-3.5" />
        <span class="@max-3xl:hidden">{{ option.label }}</span>
      </button>
    </div>

    <span class="mx-0.5 h-5 w-px shrink-0 bg-border" aria-hidden="true" />

    <button
      v-for="item in adds"
      :key="item.kind"
      type="button"
      class="flex h-8 shrink-0 items-center gap-1.5 rounded-full px-3 text-[13px] font-medium whitespace-nowrap transition-colors hover:bg-accent @max-3xl:w-8 @max-3xl:justify-center @max-3xl:px-0 @max-lg:hidden"
      :title="item.hint"
      :aria-label="item.label"
      @click="emit('add', item.kind)"
    >
      <component :is="item.icon" class="h-3.5 w-3.5 shrink-0" />
      <span class="@max-3xl:hidden">{{ item.label }}</span>
    </button>

    <DropdownMenu>
      <DropdownMenuTrigger as-child>
        <button type="button" :class="menuTrigger" :title="t('canvas.addMenu')" :aria-label="t('canvas.addMenu')">
          <Plus class="h-4 w-4" />
          <ChevronDown class="h-3 w-3 text-muted-foreground" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" :side-offset="10" class="w-64" @close-auto-focus.prevent>
        <DropdownMenuItem v-for="item in adds" :key="item.kind" class="items-start gap-2.5 py-2" @select="emit('add', item.kind)">
          <component :is="item.icon" class="mt-0.5" />
          <span class="flex min-w-0 flex-col gap-0.5">
            <span class="font-medium">{{ item.label }}</span>
            <span v-if="item.menuHint" class="text-xs text-muted-foreground">{{ item.menuHint }}</span>
          </span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>

    <span class="mx-0.5 h-5 w-px shrink-0 bg-border" aria-hidden="true" />

    <button type="button" :class="iconButton" :disabled="!canUndo" :title="`${t('canvas.undo')} (Ctrl+Z)`" :aria-label="t('canvas.undo')" @click="emit('undo')">
      <Undo2 class="h-4 w-4" />
    </button>
    <button type="button" :class="iconButton" :disabled="!canRedo" :title="`${t('canvas.redo')} (Ctrl+Shift+Z)`" :aria-label="t('canvas.redo')" @click="emit('redo')">
      <Redo2 class="h-4 w-4" />
    </button>

    <span class="mx-0.5 h-5 w-px shrink-0 bg-border" aria-hidden="true" />

    <div class="flex shrink-0 items-center gap-1 @max-lg:hidden">
      <button type="button" :class="iconButton" :title="`${t('canvas.zoomOut')} (Ctrl+-)`" :aria-label="t('canvas.zoomOut')" @click="emit('zoomOut')">
        <Minus class="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        class="readout h-8 min-w-12 shrink-0 rounded-full px-1 text-xs transition-colors hover:bg-accent"
        :title="`${t('canvas.zoomReset')} (Ctrl+0)`"
        @click="emit('zoomReset')"
      >
        {{ zoomLabel }}
      </button>
      <button type="button" :class="iconButton" :title="`${t('canvas.zoomIn')} (Ctrl+=)`" :aria-label="t('canvas.zoomIn')" @click="emit('zoomIn')">
        <Plus class="h-3.5 w-3.5" />
      </button>
      <button type="button" :class="iconButton" :title="t('canvas.fit')" :aria-label="t('canvas.fit')" @click="emit('fit')">
        <Maximize class="h-3.5 w-3.5" />
      </button>
    </div>

    <DropdownMenu>
      <DropdownMenuTrigger as-child>
        <button type="button" :class="menuTrigger" :aria-label="`${t('canvas.zoomMenu')} ${zoomLabel}`">
          <span class="readout min-w-9 text-xs">{{ zoomLabel }}</span>
          <ChevronDown class="h-3 w-3 text-muted-foreground" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="end" :side-offset="10" class="w-52" @close-auto-focus.prevent>
        <div class="flex items-center gap-1">
          <DropdownMenuItem class="h-8 w-8 justify-center p-0" :aria-label="t('canvas.zoomOut')" @select="keepOpen($event, () => emit('zoomOut'))">
            <Minus />
          </DropdownMenuItem>
          <span class="readout flex-1 text-center text-xs">{{ zoomLabel }}</span>
          <DropdownMenuItem class="h-8 w-8 justify-center p-0" :aria-label="t('canvas.zoomIn')" @select="keepOpen($event, () => emit('zoomIn'))">
            <Plus />
          </DropdownMenuItem>
        </div>
        <DropdownMenuSeparator />
        <DropdownMenuItem @select="emit('zoomReset')">
          <span class="readout w-4 text-center text-[11px] text-muted-foreground">1:1</span>
          {{ t('canvas.zoomReset') }}
        </DropdownMenuItem>
        <DropdownMenuItem @select="emit('fit')">
          <Maximize />
          {{ t('canvas.fit') }}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  </div>
</template>
