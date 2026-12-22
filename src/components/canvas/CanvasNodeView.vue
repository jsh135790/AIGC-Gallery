<script setup lang="ts">
import { computed, inject, ref } from 'vue'
import { useResizeObserver } from '@vueuse/core'
import { Check, Link2 } from 'lucide-vue-next'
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
 * 层级用 z-index:区域 1、选中的区域 2、连线 3、节点 4、选中的节点 5、正在拖的线 6、它要接上的节点 7
 * (线从右边绕回来时不压住落点提示)—— 不靠重排 DOM 置顶。
 * 拖线时能接的节点只把边框变墨色;指针所在的那个再加粗边框,底边挂一个胶囊说明松手会怎样,不盖住内容。
 * 进出场的缩放放在内层元素上:外层的 transform 管位置,ResizeObserver 量的也是外层。
 */
const props = defineProps<{
  node: CanvasNode
  selected: boolean
  memberCount?: number
  nodesById: Map<string, CanvasNode>
  /** 刚加上来,淡入 */
  entering?: boolean
  /** 已经从画布上移除,正在淡出:不可交互 */
  leaving?: boolean
}>()
const board = inject(CANVAS_BOARD)!
const { t } = useI18n()
const root = ref<HTMLElement | null>(null)

// 量的是未缩放的布局尺寸(offsetWidth 不受父级 scale 影响),连线端口与区域成员都用它
useResizeObserver(root, () => {
  const el = root.value
  if (el) board.reportSize(props.node.id, { w: el.offsetWidth, h: el.offsetHeight })
})

const isRegion = computed(() => props.node.kind === 'region')
const checkable = computed(() => props.node.kind === 'artist' || props.node.kind === 'image')
const anySelected = computed(() => board.selection.value.size > 0)
const connectable = computed(() => board.connectable.value.has(props.node.id))
const target = computed(() => board.connectTarget.value === props.node.id)
const layer = computed(() => isRegion.value ? (props.selected ? 2 : 1) : target.value ? 7 : props.selected ? 5 : 4)

/** 描边。缩得很小时 1px 会糊成没有,各加粗一档;描边走阴影,不改外框尺寸 */
const outline = computed(() => {
  const compact = board.compact.value && !isRegion.value
  if (props.selected || target.value) {
    return ['border-foreground', compact ? 'shadow-[0_0_0_3px_hsl(var(--foreground))]' : 'shadow-[0_0_0_1px_hsl(var(--foreground))]']
  }
  return [
    connectable.value ? 'border-foreground' : props.node.kind === 'gone' ? 'border-dashed border-dim' : 'border-[var(--hair-soft)]',
    compact && 'shadow-[0_0_0_2px_var(--hair-soft)]',
  ]
})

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
    :class="leaving && 'pointer-events-none'"
    :style="{ transform: `translate(${node.x}px, ${node.y}px)`, zIndex: layer }"
    :data-node-id="node.id"
    :data-node-kind="node.kind"
    :data-selected="selected || undefined"
    :inert="leaving"
    @pointerdown="onPointerDown"
    @pointerenter="!isRegion && board.enterNode(node.id)"
    @pointerleave="!isRegion && board.leaveNode(node.id)"
  >
    <div
      class="relative border transition-[border-color,box-shadow] duration-150"
      :class="[isRegion ? 'rounded-xl' : 'rounded-lg bg-card', outline, leaving ? 'canvas-node-out' : entering && 'canvas-node-in']"
    >
      <ArtistNode v-if="node.kind === 'artist'" :node="node" />
      <ImageNode v-else-if="node.kind === 'image'" :node="node" />
      <RecipeNode v-else-if="node.kind === 'recipe'" :node="node" :nodes-by-id="nodesById" />
      <NoteNode v-else-if="node.kind === 'note'" :node="node" />
      <RegionNode v-else-if="node.kind === 'region'" :node="node" :member-count="memberCount ?? 0" />
      <GoneNode v-else :node="node" />
      <span
        v-if="checkable && (selected || !board.compact.value)"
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
      <span
        v-if="target"
        class="pointer-events-none absolute -bottom-[19px] left-1/2 z-10 flex h-[26px] -translate-x-1/2 items-center gap-1.5 rounded-full bg-foreground px-2.5 text-xs font-medium whitespace-nowrap text-background"
      >
        <Link2 class="h-3 w-3" />
        {{ board.connecting.value?.mode === 'result' ? t('canvas.dropToLink') : t('canvas.dropToConnect') }}
      </span>
    </div>
  </div>
</template>
