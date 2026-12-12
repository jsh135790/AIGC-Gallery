<script setup lang="ts" generic="T extends string | null">
import { computed, ref } from 'vue'
import { onClickOutside } from '@vueuse/core'

/*
 * 全站唯一的色卡选择:主题色、图片分类色、画师分组色都用它。
 *
 * 收起时圆点从右向左叠放,只露一小条;点任意一颗(或键盘回车)展开,
 * 圆点用 transform 从叠放位置向左扇开,背后一条浮层胶囊同步拉宽。
 * 根元素只占收起时的宽度,展开部分绝对定位向左溢出、盖住左侧标签,
 * 所以所在行不会因为展开而换行或抖动。
 *
 * 圆点的分隔环与选中环走 shadow 工具类而不是 ring:全局焦点光晕写在
 * --tw-ring-shadow 里,shadow 工具类会把它合成进来,ring 工具类则会把它覆盖掉。
 */
const props = defineProps<{
  modelValue: T
  options: ReadonlyArray<{ value: T; color: string; label: string }>
  ariaLabel?: string
}>()

const emit = defineEmits<{
  'update:modelValue': [value: T]
}>()

const SIZE = 20
const STACK = 6
const SPREAD = 26
const PAD = 6

const open = ref(false)
const root = ref<HTMLElement | null>(null)
onClickOutside(root, () => { open.value = false })

const count = computed(() => props.options.length)
const step = computed(() => (open.value ? SPREAD : STACK))
const footprint = computed(() => SIZE + (count.value - 1) * STACK)
const trackWidth = computed(() => SIZE + (count.value - 1) * step.value)
const selectedIndex = computed(() => props.options.findIndex(o => o.value === props.modelValue))
const selected = computed(() => props.options[selectedIndex.value])

// 收起时只有一颗进 Tab 序(选中的那颗,没有选中就取最上面那颗),其余对读屏也隐藏
function isEntry(i: number) {
  return i === selectedIndex.value || (selectedIndex.value < 0 && i === count.value - 1)
}

function offset(i: number) {
  return (count.value - 1 - i) * step.value
}

// 只在展开时吞掉 Esc;收起时放行,好让所在的对话框照常被 Esc 关闭
function onEscape(e: KeyboardEvent) {
  if (!open.value) return
  e.stopPropagation()
  open.value = false
}

function onSwatch(value: T) {
  if (!open.value) {
    open.value = true
    return
  }
  emit('update:modelValue', value)
  open.value = false
}
</script>

<template>
  <div
    ref="root"
    class="relative shrink-0"
    :class="open ? 'z-20' : 'z-0'"
    :style="{ width: `${footprint}px`, height: `${SIZE}px` }"
    :role="open ? 'radiogroup' : undefined"
    :aria-label="ariaLabel"
    @keydown.esc="onEscape"
  >
    <!-- 展开时的浮层胶囊:右缘对齐,宽度跟着圆点间距一起过渡 -->
    <div
      class="panel-float pointer-events-none absolute top-1/2 -translate-y-1/2 rounded-full transition-[width,opacity] duration-300 ease-[var(--ease-out-expo)]"
      :class="open ? 'opacity-100' : 'opacity-0'"
      :style="{ right: `-${PAD}px`, height: `${SIZE + PAD * 2}px`, width: `${trackWidth + PAD * 2}px` }"
      aria-hidden="true"
    />

    <button
      v-for="(option, i) in options"
      :key="option.label"
      type="button"
      class="absolute top-0 right-0 rounded-full transition-[transform,scale] duration-300 ease-[var(--ease-out-expo)]"
      :class="[
        i === selectedIndex
          ? 'shadow-[0_0_0_2px_hsl(var(--popover)),0_0_0_3.5px_hsl(var(--foreground))]'
          : 'shadow-[0_0_0_2px_hsl(var(--popover))]',
        open && 'hover:scale-110',
      ]"
      :style="{
        width: `${SIZE}px`,
        height: `${SIZE}px`,
        backgroundColor: option.color,
        transform: `translateX(-${offset(i)}px)`,
        transitionDelay: `${(count - 1 - i) * 15}ms`,
        zIndex: i === selectedIndex ? count + 1 : i,
      }"
      :role="open ? 'radio' : undefined"
      :aria-checked="open ? i === selectedIndex : undefined"
      :aria-expanded="!open && isEntry(i) ? false : undefined"
      :aria-hidden="!open && !isEntry(i) ? true : undefined"
      :aria-label="open ? option.label : `${ariaLabel ? `${ariaLabel}: ` : ''}${selected?.label ?? option.label}`"
      :title="open ? option.label : undefined"
      :tabindex="open || isEntry(i) ? 0 : -1"
      @click.stop="onSwatch(option.value)"
    />
  </div>
</template>
