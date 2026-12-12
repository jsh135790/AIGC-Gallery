<script setup lang="ts" generic="T extends string | null">
import { computed, nextTick, ref } from 'vue'
import { onClickOutside } from '@vueuse/core'

/*
 * 全站唯一的色卡选择:主题色、图片分类色、画师分组色都用它。
 *
 * 收起时圆点从右向左按原顺序叠放,只露一小条,选中的那颗只加描边、不抬层;点任意一颗(或键盘回车)展开,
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
const swatchEls: (HTMLButtonElement | null)[] = []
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

// 收起后焦点若留在一颗已被藏起(tabindex=-1、aria-hidden)的圆点上,键盘用户就丢了位置,
// 所以收起时把焦点交回入口那颗。nextTick 里再算入口:选色后要等父组件把新值传下来
function close() {
  open.value = false
  nextTick(() => {
    const entry = props.options.findIndex((_, i) => isEntry(i))
    swatchEls[entry]?.focus()
  })
}

// 只在展开时吞掉 Esc;收起时放行,好让所在的对话框照常被 Esc 关闭
function onEscape(e: KeyboardEvent) {
  if (!open.value) return
  e.stopPropagation()
  close()
}

function onSwatch(value: T) {
  if (!open.value) {
    open.value = true
    return
  }
  emit('update:modelValue', value)
  close()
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
      :ref="el => { swatchEls[i] = el as HTMLButtonElement | null }"
      type="button"
      class="absolute top-0 right-0 rounded-full transition-[translate,scale] duration-300 ease-[var(--ease-out-expo)]"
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
        /*
         * 位移必须走独立的 translate 属性,不能写进 transform:浏览器按 translate → scale → transform
         * 的顺序合成,transform 里的位移会被 hover 的 scale 一起放大,越靠左的圆点悬停时甩得越远。
         */
        translate: `-${offset(i)}px 0`,
        // 错峰只给位移;第二项是 scale,悬停放大不该等错峰
        transitionDelay: `${(count - 1 - i) * 15}ms, 0ms`,
        // 选中的不单独抬到最上层,按原顺序叠放,只靠描边区分
        zIndex: i,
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
