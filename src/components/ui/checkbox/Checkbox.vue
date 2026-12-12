<script setup lang="ts">
import type { CheckboxRootEmits, CheckboxRootProps } from 'reka-ui'
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { Check, Minus } from 'lucide-vue-next'
import { CheckboxIndicator, CheckboxRoot, useForwardPropsEmits } from 'reka-ui'
import { cn } from '@/lib/utils'

const props = defineProps<CheckboxRootProps & { class?: HTMLAttributes['class'] }>()

const emits = defineEmits<CheckboxRootEmits>()

const delegatedProps = reactiveOmit(props, 'class')

const forwarded = useForwardPropsEmits(delegatedProps, emits)

/*
 * 配色规则同 Switch:勾 / 横杠用 --primary-foreground,它由 useAccentColor 按强调色亮度
 * 算出近黑或近白,9 个预设色都读得清。未选态的框用 --dim 而不是 --input ——
 * 深色下 --input 对 card 只差约 10% 亮度,框几乎看不见。
 *
 * 这段说明不能放进 <template> 顶层:dev 构建保留模板注释,注释 + 根元素会编译成 fragment 根,
 * aria-label 之类的非 prop 属性就不再透传到 CheckboxRoot 上。
 */
</script>

<template>
  <CheckboxRoot
    v-slot="slotProps"
    v-bind="forwarded"
    :class="cn(
      'peer inline-flex size-3.5 shrink-0 cursor-pointer items-center justify-center rounded-[4px] border border-dim bg-transparent transition-colors hover:border-muted-foreground disabled:cursor-not-allowed disabled:opacity-45 data-[state=checked]:border-primary data-[state=checked]:bg-primary data-[state=checked]:text-primary-foreground data-[state=indeterminate]:border-primary data-[state=indeterminate]:bg-primary data-[state=indeterminate]:text-primary-foreground',
      props.class,
    )"
  >
    <CheckboxIndicator class="flex items-center justify-center text-current">
      <slot v-bind="slotProps">
        <Minus v-if="slotProps.state === 'indeterminate'" class="size-3" :stroke-width="3" />
        <Check v-else class="size-3" :stroke-width="3" />
      </slot>
    </CheckboxIndicator>
  </CheckboxRoot>
</template>
