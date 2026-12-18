<script setup lang="ts">
import { computed, inject, ref } from 'vue'
import { useResizeObserver } from '@vueuse/core'
import { Check } from 'lucide-vue-next'
import { useI18n } from '@/composables/useI18n'
import type { CanvasNode } from '@/types'
import { CANVAS_BOARD } from './context'
import ArtistNode from './ArtistNode.vue'
import ImageNode from './ImageNode.vue'
import RecipeNode from './RecipeNode.vue'
import NoteNode from './NoteNode.vue'
import RegionNode from './RegionNode.vue'
import GoneNode from './GoneNode.vue'

/*
 * 节点外框:定位、层级、选中态、量尺寸,把按下交给板。各类节点的内容在各自组件里。
 * 选中态在墨色默认下靠「加粗描边」+ 左上角对勾两个载体,不只靠颜色。
 * 画师与图片左上角有勾选圈:悬停(或已有选中时常显)出现,点它加选 / 取消,不用按 Shift。
 * 层级用 z-index:区域 1、选中的区域 2、连线 3、节点 4、选中的节点 5 —— 不靠重排 DOM 置顶。
 */
const props = defineProps<{
  node: CanvasNode
  selected: boolean
  memberCount?: number
  nodesById: Map<string, CanvasNode>
}>()
const board = inject(CANVAS_BOARD)!
const { t } = useI18n()
const root = ref<HTMLElement | null>(null)

// 量的是未缩放的布局尺寸(offsetWidth 不受父级 scale 影响),连线端口与区域成员都用它
useResizeObserver(root, () => {
  const el = root.value
  if (el) board.reportSize(props.node.id, { w: el.offsetWidth, h: el.offsetHeight })
})

const isCard = computed(() => props.node.kind !== 'region' && props.node.kind !== 'gone')
const checkable = computed(() => props.node.kind === 'artist' || props.node.kind === 'image')
const anySelected = computed(() => board.selection.value.size > 0)
const connectable = computed(() => board.connectable.value.has(props.node.id))
const layer = computed(() => props.node.kind === 'region' ? (props.selected ? 2 : 1) : (props.selected ? 5 : 4))

function onPointerDown(event: PointerEvent) {
  if (event.button !== 0) return
  const target = event.target as HTMLElement
  // 节点里的按钮、输入框、端口、手柄各管各的
  if (target.closest('button, input, textarea, select, a, [data-no-drag]')) return
  // 区域内部当空白(交给板去平移或框选),只有标题条能拖动区域
  if (props.node.kind === 'region' && !target.closest('[data-region-handle]')) return
  board.startNodeDrag(event, props.node)
}
</script>

<template>
  <div
    ref="root"
    class="group/node absolute top-0 left-0 select-none"
    :style="{ transform: `translate(${node.x}px, ${node.y}px)`, zIndex: layer }"
    :data-node-id="node.id"
    :data-node-kind="node.kind"
    @pointerdown="onPointerDown"
  >
    <div
      class="relative rounded-lg border transition-[border-color,box-shadow] duration-150"
      :class="[
        isCard && 'bg-card',
        node.kind === 'region' && 'rounded-xl',
        node.kind === 'gone' && 'bg-muted',
        selected ? 'border-foreground shadow-[0_0_0_1px_hsl(var(--foreground))]' : 'border-[var(--hair-soft)]',
        connectable && 'outline-[1.5px] outline-offset-4 outline-foreground/60 outline-dashed',
      ]"
    >
      <ArtistNode v-if="node.kind === 'artist'" :node="node" />
      <ImageNode v-else-if="node.kind === 'image'" :node="node" />
      <RecipeNode v-else-if="node.kind === 'recipe'" :node="node" :nodes-by-id="nodesById" />
      <NoteNode v-else-if="node.kind === 'note'" :node="node" />
      <RegionNode v-else-if="node.kind === 'region'" :node="node" :member-count="memberCount ?? 0" />
      <GoneNode v-else :node="node" />
      <span
        v-if="checkable"
        role="checkbox"
        :aria-checked="selected"
        :aria-label="selected ? t('canvas.deselect') : t('canvas.toggleSelectHint')"
        :title="selected ? t('canvas.deselect') : t('canvas.toggleSelectHint')"
        class="absolute top-2 left-2 z-10 flex h-5 w-5 cursor-pointer items-center justify-center rounded-full transition-opacity"
        :class="selected
          ? 'bg-foreground text-background'
          : ['border-2 border-white bg-black/25 shadow-[0_1px_3px_rgb(0_0_0/0.35)] hover:bg-black/45', anySelected ? 'opacity-100' : 'opacity-0 group-hover/node:opacity-100']"
        data-no-drag
        @pointerdown.stop.prevent="$event.button === 0 && board.toggleSelect(node.id)"
      >
        <Check v-if="selected" class="h-3 w-3" :stroke-width="3" />
      </span>
    </div>
  </div>
</template>
