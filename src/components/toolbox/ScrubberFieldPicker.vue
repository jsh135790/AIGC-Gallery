<script setup lang="ts">
import { computed, ref } from 'vue'
import { ChevronDown, ChevronRight, Lock } from 'lucide-vue-next'
import { useI18n } from '@/composables/useI18n'
import { useMetadataScrubber } from '@/composables/useMetadataScrubber'
import type { FieldOption } from '@/composables/useMetadataScrubber'
import { SCRUB_GROUPS } from '@/lib/scrubber/groups'
import type { ScrubGroup } from '@/lib/scrubber/groups'
import { Checkbox } from '@/components/ui/checkbox'
import SectionLabel from '@/components/common/SectionLabel.vue'

/*
 * 自定义模式的勾选表:分组一行,可展开到单字段。批量时整批共用一份勾选,字段取并集,
 * 每个字段标出在几张图里出现 —— 勾一次作用于全部,没有这个字段的图自然不受影响。
 */
const { t } = useI18n()
const {
  items, fieldOptions, fieldsByGroup, toggleField, setGroup, isFieldRemoved, isFieldLocked,
} = useMetadataScrubber()

const expanded = ref<Set<ScrubGroup>>(new Set())

const visibleGroups = computed(() => SCRUB_GROUPS.filter(group => fieldsByGroup.value.get(group)?.length))

/** 能做字段级清除的图有几张 —— 「出现在 N/总数 张」的分母 */
const eligibleCount = computed(() => items.value.filter(item => item.inventory.ok).length)

function groupState(group: ScrubGroup): 'all' | 'some' | 'none' {
  const fields = fieldsByGroup.value.get(group) ?? []
  const removed = fields.filter(isFieldRemoved).length
  if (removed === 0) return 'none'
  return removed === fields.length ? 'all' : 'some'
}

/** Checkbox 的三态写法:部分字段被勾 = 半选横杠 */
function groupChecked(group: ScrubGroup): boolean | 'indeterminate' {
  const state = groupState(group)
  return state === 'some' ? 'indeterminate' : state === 'all'
}

function toggleGroup(group: ScrubGroup) {
  setGroup(group, groupState(group) !== 'all')
}

function toggleExpanded(group: ScrubGroup) {
  const next = new Set(expanded.value)
  if (next.has(group)) next.delete(group)
  else next.add(group)
  expanded.value = next
}

/** 删提示词会连带删 signed_hash(见 selective.ts),这里提前说明,别让用户以为勾选失灵 */
const showSignedHashNote = computed(() =>
  fieldOptions.value.some(field => field.id === 'comment:signed_hash')
  && fieldOptions.value.some(field => (field.group === 'prompt' || field.group === 'negative') && isFieldRemoved(field))
)

function fieldTitle(field: FieldOption): string | undefined {
  return isFieldLocked(field) ? t('scrubber.anchorLocked') : undefined
}
</script>

<template>
  <section class="flex flex-col gap-2">
    <!-- 外框由清除工具的设置栏提供,这里不再自带 .panel。注释放在根里面,免得编译成 fragment 根 -->
    <SectionLabel>{{ t('scrubber.fields') }}</SectionLabel>

    <p v-if="!visibleGroups.length" class="text-xs leading-relaxed text-dim">{{ t('scrubber.fieldsEmpty') }}</p>

    <div v-for="group in visibleGroups" :key="group" class="flex flex-col">
      <div class="flex items-center gap-2 py-1">
        <Checkbox
          :model-value="groupChecked(group)"
          :aria-label="t(`scrubber.group.${group}`)"
          @update:model-value="toggleGroup(group)"
        />
        <button
          type="button"
          class="flex min-w-0 flex-1 items-center gap-1.5 text-left text-xs transition-colors hover:text-foreground"
          :aria-expanded="expanded.has(group)"
          @click="toggleExpanded(group)"
        >
          <ChevronDown v-if="expanded.has(group)" class="h-3 w-3 shrink-0 text-muted-foreground" />
          <ChevronRight v-else class="h-3 w-3 shrink-0 text-muted-foreground" />
          <span class="truncate">{{ t(`scrubber.group.${group}`) }}</span>
          <span class="micro shrink-0">{{ t('scrubber.fieldCount', { count: fieldsByGroup.get(group)!.length }) }}</span>
        </button>
      </div>

      <div v-if="expanded.has(group)" class="mb-1 ml-5 flex flex-col gap-0.5 border-l border-border pl-3">
        <label
          v-for="field in fieldsByGroup.get(group)"
          :key="field.id"
          class="flex items-center gap-2 py-0.5"
          :class="isFieldLocked(field) ? 'cursor-not-allowed' : 'cursor-pointer'"
          :title="fieldTitle(field)"
        >
          <Checkbox
            :model-value="isFieldRemoved(field)"
            :disabled="isFieldLocked(field)"
            @update:model-value="toggleField(field.id)"
          />
          <span class="min-w-0 flex-1 truncate font-mono text-2xs">{{ field.label }}</span>
          <Lock v-if="isFieldLocked(field)" class="h-3 w-3 shrink-0 text-dim" />
          <span v-if="eligibleCount > 1" class="readout shrink-0 text-2xs text-dim">
            {{ t('scrubber.fieldInImages', { count: field.count, total: eligibleCount }) }}
          </span>
        </label>
      </div>
    </div>

    <p v-if="showSignedHashNote" class="text-2xs leading-relaxed text-dim">{{ t('scrubber.signedHashNote') }}</p>
  </section>
</template>
