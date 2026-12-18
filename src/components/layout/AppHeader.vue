<script setup lang="ts">
import { ref, computed, watch } from 'vue'
import { useAboutRequest } from '@/composables/useAboutDialog'
import { useRoute, useRouter } from 'vue-router'
import { Palette, Images, Wrench, Workflow, Github, Info, MessageCircle, Sparkle, Settings, HardDrive, User, FileText, PenTool, Tags, Copy, Check, ExternalLink, GitBranch, RefreshCw, Shield, ShieldCheck, ShieldOff, EyeOff, Keyboard, Languages, SunMoon } from 'lucide-vue-next'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Switch } from '@/components/ui/switch'
import { Separator } from '@/components/ui/separator'
import SectionLabel from '@/components/common/SectionLabel.vue'
import BrandIcon from '@/components/common/BrandIcon.vue'
import ThemeToggle from './ThemeToggle.vue'
import BossKeyRecorder from './BossKeyRecorder.vue'
import LanguageToggle from './LanguageToggle.vue'
import { useI18n } from '@/composables/useI18n'
import { useCopyFeedback } from '@/composables/useCopyFeedback'
import { useBlurEffect } from '@/composables/useBlurEffect'
import { useArtistSettings } from '@/composables/useArtistSettings'
import { useAigcSettings } from '@/composables/useAigcSettings'
import { useAccentColor, ACCENT_PRESETS } from '@/composables/useAccentColor'
import StorageBackupPanel from '@/components/storage/StorageBackupPanel.vue'
import { useBackup } from '@/composables/useBackup'
import { useUpdateCheck } from '@/composables/useUpdateCheck'
import { usePrivacyMode } from '@/composables/usePrivacyMode'
import ColorSwatchPicker from '@/components/common/ColorSwatchPicker.vue'
import SegmentedControl from '@/components/common/SegmentedControl.vue'
import { useThemeStore, type Theme } from '@/stores/themeStore'
import type { Locale } from '@/composables/useI18n'

const route = useRoute()
const router = useRouter()
const aboutOpen = ref(false)
const { preventClose } = useBackup()
const dialogOpen = computed({ get: () => aboutOpen.value, set: (open: boolean) => {
  if (open || !preventClose.value) aboutOpen.value = open
} })
const aboutTab = ref('settings')
// 别处请求打开某个 tab(见 useAboutDialog.ts)
watch(useAboutRequest(), next => {
  if (!next) return
  aboutTab.value = next.tab
  aboutOpen.value = true
})
const { t, locale, setLocale } = useI18n()
const themeStore = useThemeStore()
const { blurEnabled, toggleBlur } = useBlurEffect()
const { autoFillName, autoFillPrefix, customPrefix, canTogglePrefix, canEditPrefix, toggleAutoFillName, toggleAutoFillPrefix } = useArtistSettings()
const { autoParseTags, toggleAutoParseTags } = useAigcSettings()
const { accentColor, setAccent } = useAccentColor()
const { status: updateStatus, latest: latestRelease, enabled: checkUpdates, hasUnseenUpdate, markSeen: markUpdateSeen, retry: retryUpdateCheck, toggleEnabled: toggleCheckUpdates } = useUpdateCheck()
// file:// 打开的用户换路径就是另一份空图库;部署用户只需重新部署 —— 升级提示按入口分两版
const isFileOrigin = location.protocol === 'file:'

/*
 * 盾牌 = 老板键:单击在「全部遮住」与基础档之间切,不经过「关闭」。图标反映当前生效档位,
 * 只有全遮时上琥珀(单强调色)。基础档在功能设置里选。
 */
const { bossActive, level: privacyLevel, shortcutEnabled, bindingLabel, toggleBoss } = usePrivacyMode()
const privacyLevels = [
  { value: 'off', label: 'settings.privacyLevelOff' },
  { value: 'flagged', label: 'settings.privacyLevelFlagged' },
  { value: 'all', label: 'settings.privacyLevelAll' },
] as const
const privacyIcon = computed(() => privacyLevel.value === 'all' ? ShieldCheck : privacyLevel.value === 'flagged' ? Shield : ShieldOff)
const privacyTitle = computed(() => {
  const action = bossActive.value ? t('privacy.bossOff') : t('privacy.bossOn')
  return shortcutEnabled.value ? `${action} (${bindingLabel.value})` : action
})

/* vite.config.ts 的 define 注入,跟 package.json 同源。模板看不到全局 const,得转一手 */
const appVersion = __APP_VERSION__

const QQ_GROUP = '1046260326'

/* 行内换图标而不是弹 toast —— 弹窗开着时 toast 会被遮住(见 useCopyFeedback) */
const { copiedKey: groupCopied, copy: copyGroup } = useCopyFeedback()

/*
 * 悬停过的导航项保持展开,直到指针离开整个 nav。逐项「进展开、出收起」会让左邻收起、
 * 右邻整体左移,指针从「AIGC 图库」挪到「工具箱」时目标正好滑出指针之外。
 * 只增不减时文字只向右长,指针下的那一项始终不动。
 */
const navPeek = ref(new Set<string>())

const navItems = computed(() => [
  { path: '/gallery', label: t('nav.artistGallery'), icon: Palette },
  { path: '/aigc', label: t('nav.aigcManager'), icon: Images },
  { path: '/canvas', label: t('nav.canvas'), icon: Workflow },
  { path: '/toolbox', label: t('nav.toolbox'), icon: Wrench },
])

/*
 * 子 tab 归位放在**开启**这一侧,不能放在 @update:open 的关闭分支里。
 * 关闭时改 aboutTab,弹窗还在播 200ms 的退场动画,于是肉眼能看到它先跳回
 * "功能设置"再淡出 —— 从"关于作者"关闭时尤其明显。
 */
function openAbout() {
  // 有没看过的新版本就直接落到作者 tab(版本行在那里)并记为已看 —— 角标是「有新消息」,看过就熄。
  // preventClose 期间触发器是禁用的,v-model 会绕过它,所以这里也要守一下
  if (hasUnseenUpdate.value && !preventClose.value) {
    aboutTab.value = 'author'
    markUpdateSeen()
  } else {
    aboutTab.value = 'settings'
  }
  aboutOpen.value = true
}

// 主题色预设:墨色(null)的色点取前景色,浅色下黑、深色下近白;选色后 --primary 被覆盖,它不跟着变
const accentOptions = computed(() => ACCENT_PRESETS.map(p => ({
  value: p.hex,
  color: p.hex ?? 'hsl(var(--foreground))',
  label: t(`accent.${p.name}`),
})))

const privacyOptions = computed(() => privacyLevels.map(o => ({ value: o.value, label: t(o.label) })))

/*
 * 语言、主题在设置里各有一行,桌面端也显示。手机顶栏放不下这两个按钮(< sm 隐藏),设置里是它们唯一的入口。
 * 语言名不翻译:「中文 / English」各用自己的文字,切到看不懂的语言后才找得回来。
 */
const localeOptions = computed(() => [
  { value: 'zh-CN' as Locale, label: t('language.zh') },
  { value: 'en' as Locale, label: t('language.en') },
])
const themeOptions = computed(() => [
  { value: 'light' as Theme, label: t('theme.light') },
  { value: 'dark' as Theme, label: t('theme.dark') },
  { value: 'system' as Theme, label: t('theme.system') },
])
</script>

<template>
  <header
    class="glass-surface sticky top-0 z-50 w-full border-b"
  >
    <div class="flex h-[var(--header-height)] items-center px-4 md:px-6">
      <!-- Logo -->
      <button
        class="mr-6 flex items-center gap-2 transition-colors hover:text-primary"
        aria-label="AIGC Gallery"
        @click="router.push('/')"
      >
        <BrandIcon class="h-5 w-5 text-primary" />
        <span class="hidden text-[17px] font-semibold tracking-[-0.01em] sm:inline-block">AIGC Gallery</span>
      </button>

      <!--
        Navigation:活动项 = 主题色 10% 胶囊(与侧栏活动项同一规则)。
        未选中的只露图标,悬停 / 键盘聚焦时文字展开;当前页常显。悬停过的项在指针离开 nav 前不收(见 navPeek)。
        文字宽度用 grid 0fr → 1fr 过渡,不用 max-width 猜一个上限。
      -->
      <nav class="flex h-full items-center gap-1" @mouseleave="navPeek.clear()">
        <button
          v-for="item in navItems"
          :key="item.path"
          class="group/nav flex h-8 items-center rounded-full px-2.5 text-sm font-medium transition-colors"
          :class="route.path === item.path
            ? 'bg-primary/10 text-primary'
            : 'text-muted-foreground hover:bg-muted hover:text-foreground'"
          :aria-current="route.path === item.path ? 'page' : undefined"
          :aria-label="item.label"
          @mouseenter="navPeek.add(item.path)"
          @click="router.push(item.path)"
        >
          <component :is="item.icon" class="h-4 w-4 shrink-0" />
          <span
            class="hidden transition-[grid-template-columns,opacity,margin] duration-300 ease-[var(--ease-out-expo)] sm:grid"
            :class="route.path === item.path || navPeek.has(item.path)
              ? 'ml-2 grid-cols-[1fr] opacity-100'
              : 'ml-0 grid-cols-[0fr] opacity-0 group-focus-visible/nav:ml-2 group-focus-visible/nav:grid-cols-[1fr] group-focus-visible/nav:opacity-100'"
            aria-hidden="true"
          >
            <span class="min-w-0 overflow-hidden whitespace-nowrap">{{ item.label }}</span>
          </span>
        </button>
      </nav>

      <!-- Spacer -->
      <div class="flex-1" />

      <!-- Actions -->
      <div class="flex items-center gap-1">
        <!-- Privacy / boss key -->
        <Button
          variant="ghost"
          size="icon"
          class="h-9 w-9"
          :class="bossActive && 'bg-primary/10 text-primary hover:bg-primary/15 hover:text-primary'"
          :aria-pressed="bossActive"
          :title="privacyTitle"
          @click="toggleBoss"
        >
          <component :is="privacyIcon" class="h-4 w-4" />
          <span class="sr-only">{{ privacyTitle }}</span>
        </Button>

        <!-- About -->
        <Button
          variant="ghost"
          size="icon"
          class="h-9 w-9"
          @click="openAbout"
        >
          <span class="relative inline-flex">
            <Info class="h-4 w-4" />
            <!-- 未看过的新版本:主题色小点;语义交给下面的 sr-only 文案 -->
            <span v-if="hasUnseenUpdate" aria-hidden="true" class="absolute -right-1 -top-1 h-1.5 w-1.5 rounded-full bg-primary" />
          </span>
          <span class="sr-only">{{ hasUnseenUpdate ? t('update.badge') : t('nav.about') }}</span>
        </Button>

        <!-- 语言、主题:手机上收进设置 tab 的「全局」,顶栏只留盾牌和 ⓘ。contents 让两枚按钮仍吃外层的 gap -->
        <div class="hidden sm:contents">
          <LanguageToggle />
          <ThemeToggle />
        </div>
      </div>
    </div>
  </header>

  <!-- About Dialog -->
  <Dialog v-model:open="dialogOpen">
    <DialogContent class="max-w-md w-[calc(100vw-2rem)] max-h-[90dvh] overflow-y-auto scrollbar-none p-4 sm:p-6">
      <DialogHeader>
        <DialogTitle class="text-lg">{{ t('about.title') }}</DialogTitle>
        <DialogDescription>{{ t('about.description') }}</DialogDescription>
      </DialogHeader>

      <Tabs v-model="aboutTab" class="mt-2 min-w-0">
        <TabsList class="grid w-full grid-cols-3">
          <TabsTrigger value="settings" class="min-w-0 gap-1 px-0.5 text-xs sm:gap-1.5 sm:px-2 sm:text-sm" :disabled="preventClose">
            <Settings class="h-3.5 w-3.5 shrink-0" />
            {{ t('about.tabSettings') }}
          </TabsTrigger>
          <TabsTrigger value="storage" class="min-w-0 gap-1 px-0.5 text-xs sm:gap-1.5 sm:px-2 sm:text-sm">
            <HardDrive class="h-3.5 w-3.5 shrink-0" />
            {{ t('storage.tabShort') }}
          </TabsTrigger>
          <TabsTrigger value="author" class="min-w-0 gap-1 px-0.5 text-xs sm:gap-1.5 sm:px-2 sm:text-sm" :disabled="preventClose">
            <User class="h-3.5 w-3.5 shrink-0" />
            {{ t('about.tabAuthor') }}
          </TabsTrigger>
        </TabsList>

        <TabsContent value="storage" class="mt-4">
          <h2 class="mb-3 text-sm font-medium">{{ t('storage.tab') }}</h2>
          <StorageBackupPanel />
        </TabsContent>

        <!-- Settings Tab -->
        <TabsContent value="settings" class="mt-3 space-y-4">
          <!-- Global Settings -->
          <div class="space-y-1.5">
            <SectionLabel class="px-1">{{ t('settings.global') }}</SectionLabel>
            <button
              class="flex w-full items-center justify-between rounded-lg px-3 py-2.5 text-xs sm:text-sm transition-colors hover:bg-accent"
              @click="toggleBlur"
            >
              <div class="flex items-center gap-2">
                <Sparkle class="h-3.5 w-3.5 sm:h-4 sm:w-4 text-muted-foreground shrink-0" />
                <span>{{ t('settings.blurEffect') }}</span>
              </div>
              <Switch :model-value="blurEnabled" class="pointer-events-none" tabindex="-1" />
            </button>

            <!-- Check for updates on startup(App 唯一的对外请求,默认开,可关) -->
            <button
              class="flex w-full items-center justify-between rounded-lg px-3 py-2.5 text-xs sm:text-sm transition-colors hover:bg-accent"
              @click="toggleCheckUpdates"
            >
              <div class="flex items-center gap-2">
                <RefreshCw class="h-3.5 w-3.5 sm:h-4 sm:w-4 text-muted-foreground shrink-0" />
                <span>{{ t('settings.checkUpdates') }}</span>
              </div>
              <Switch :model-value="checkUpdates" class="pointer-events-none" tabindex="-1" />
            </button>

            <!-- Accent color:色卡叠放在右侧,点开向左扇开 -->
            <div class="flex items-center justify-between gap-3 rounded-lg px-3 py-2.5 text-xs sm:text-sm">
              <div class="flex items-center gap-2">
                <Palette class="h-3.5 w-3.5 sm:h-4 sm:w-4 text-muted-foreground shrink-0" />
                <span>{{ t('settings.accentColor') }}</span>
              </div>
              <ColorSwatchPicker
                :model-value="accentColor"
                :options="accentOptions"
                :aria-label="t('settings.accentColor')"
                @update:model-value="setAccent"
              />
            </div>

            <div class="flex items-center justify-between gap-3 rounded-lg px-3 py-2 text-xs sm:text-sm">
              <div class="flex items-center gap-2">
                <Languages class="h-3.5 w-3.5 sm:h-4 sm:w-4 text-muted-foreground shrink-0" />
                <span>{{ t('language.label') }}</span>
              </div>
              <SegmentedControl :model-value="locale" :options="localeOptions" :aria-label="t('language.label')" @update:model-value="setLocale" />
            </div>

            <div class="flex items-center justify-between gap-3 rounded-lg px-3 py-2 text-xs sm:text-sm">
              <div class="flex items-center gap-2">
                <SunMoon class="h-3.5 w-3.5 sm:h-4 sm:w-4 text-muted-foreground shrink-0" />
                <span>{{ t('settings.theme') }}</span>
              </div>
              <SegmentedControl :model-value="themeStore.theme" :options="themeOptions" :aria-label="t('settings.theme')" @update:model-value="themeStore.setTheme" />
            </div>
          </div>

          <!-- Privacy Settings(全部只存本机,见 usePrivacyMode) -->
          <div class="space-y-1.5">
            <SectionLabel class="px-1">{{ t('settings.privacy') }}</SectionLabel>
            <!-- 三档与顶栏盾牌共用一份状态:选「全部」= 按盾牌,盾牌再点回到前一档 -->
            <div class="flex items-center justify-between gap-3 rounded-lg px-3 py-2 text-xs sm:text-sm">
              <div class="flex items-center gap-2">
                <EyeOff class="h-3.5 w-3.5 sm:h-4 sm:w-4 text-muted-foreground shrink-0" />
                <span>{{ t('settings.privacyLevel') }}</span>
              </div>
              <SegmentedControl v-model="privacyLevel" :options="privacyOptions" :aria-label="t('settings.privacyLevel')" />
            </div>
            <button
              class="flex w-full items-center justify-between rounded-lg px-3 py-2.5 text-xs sm:text-sm transition-colors hover:bg-accent"
              @click="shortcutEnabled = !shortcutEnabled"
            >
              <div class="flex items-center gap-2">
                <Keyboard class="h-3.5 w-3.5 sm:h-4 sm:w-4 text-muted-foreground shrink-0" />
                <span>{{ t('settings.bossKeyShortcut') }}</span>
              </div>
              <Switch :model-value="shortcutEnabled" class="pointer-events-none" tabindex="-1" />
            </button>
            <BossKeyRecorder :disabled="!shortcutEnabled" />
          </div>

          <!-- Artist Gallery Settings -->
          <div class="space-y-1.5">
            <SectionLabel class="px-1">{{ t('settings.artistGallery') }}</SectionLabel>

            <!-- Auto-fill filename -->
            <button
              class="flex w-full items-center justify-between rounded-lg px-3 py-2.5 text-xs sm:text-sm transition-colors hover:bg-accent"
              @click="toggleAutoFillName"
            >
              <div class="flex items-center gap-2">
                <FileText class="h-3.5 w-3.5 sm:h-4 sm:w-4 text-muted-foreground shrink-0" />
                <span>{{ t('settings.autoFillName') }}</span>
              </div>
              <Switch :model-value="autoFillName" class="pointer-events-none" tabindex="-1" />
            </button>

            <!-- Auto-fill artist prefix -->
            <!-- 禁用态只在按钮这一层压一次:此前外层 opacity-40 里又套了一个
                 disabled:opacity-50 的 Switch,实际渲染 0.20,比旁边的行明显更淡 -->
            <button
              class="flex w-full items-center justify-between rounded-lg px-3 py-2.5 text-xs sm:text-sm transition-colors"
              :class="canTogglePrefix ? 'hover:bg-accent' : 'opacity-45 cursor-not-allowed'"
              :disabled="!canTogglePrefix"
              @click="toggleAutoFillPrefix"
            >
              <div class="flex items-center gap-2">
                <PenTool class="h-3.5 w-3.5 sm:h-4 sm:w-4 text-muted-foreground shrink-0" />
                <span>{{ t('settings.autoFillPrefix') }}</span>
              </div>
              <Switch :model-value="autoFillPrefix" class="pointer-events-none" tabindex="-1" />
            </button>
            <p v-if="!canTogglePrefix" class="text-2xs text-dim px-3">{{ t('settings.autoFillPrefixHint') }}</p>

            <!-- Custom prefix input -->
            <div class="px-3 pt-1">
              <label class="mb-1.5 block text-xs text-muted-foreground">{{ t('settings.customPrefix') }}</label>
              <input
                v-model="customPrefix"
                :disabled="!canEditPrefix"
                type="text"
                class="h-8 w-full rounded-full border bg-background px-3.5 text-xs font-mono transition-colors disabled:opacity-45 disabled:cursor-not-allowed"
                placeholder="artist:"
              />
            </div>
          </div>

          <!-- AIGC Library Settings -->
          <div class="space-y-1.5">
            <SectionLabel class="px-1">{{ t('settings.aigcManager') }}</SectionLabel>

            <!-- Auto-extract tags on upload -->
            <button
              class="flex w-full items-center justify-between rounded-lg px-3 py-2.5 text-xs sm:text-sm transition-colors hover:bg-accent"
              @click="toggleAutoParseTags"
            >
              <div class="flex items-center gap-2">
                <Tags class="h-3.5 w-3.5 sm:h-4 sm:w-4 text-muted-foreground shrink-0" />
                <span>{{ t('settings.autoParseTags') }}</span>
              </div>
              <Switch :model-value="autoParseTags" class="pointer-events-none" tabindex="-1" />
            </button>
          </div>
        </TabsContent>

        <!-- Author Tab -->
        <TabsContent value="author" class="mt-3 space-y-3">
          <!-- 铭牌:Folio heading-l(28 / 600)。主题色只留给 hover 的外链箭头和复制成功的对勾 -->
          <div class="px-1">
            <SectionLabel>{{ t('about.authorEyebrow') }}</SectionLabel>
            <a
              href="https://pilotgarage.pub"
              target="_blank"
              rel="noopener noreferrer"
              class="mt-1 inline-block text-[28px] font-semibold leading-tight tracking-[-0.02em] underline-offset-4 hover:underline"
            >Pilot1337</a>
          </div>

          <Separator />

          <!--
            四条读出行沿用「功能设置」的行骨架,但主次反过来:这里值才是主体,
            所以标签压成 text-muted-foreground,值用默认前景色。
          -->
          <div class="space-y-1">
            <!-- Homepage -->
            <a
              href="https://github.com/jsh135790"
              target="_blank"
              rel="noopener noreferrer"
              class="group flex items-center justify-between rounded-lg px-3 py-2.5 text-xs sm:text-sm transition-colors hover:bg-accent"
            >
              <span class="flex items-center gap-2">
                <Github class="h-3.5 w-3.5 sm:h-4 sm:w-4 text-muted-foreground shrink-0" />
                <span class="text-muted-foreground">{{ t('about.homepage') }}</span>
              </span>
              <span class="flex items-center gap-1.5 font-mono">
                jsh135790
                <ExternalLink class="h-3 w-3 text-dim transition-colors group-hover:text-primary" />
              </span>
            </a>

            <!-- Repository -->
            <a
              href="https://github.com/jsh135790/aigc-gallery"
              target="_blank"
              rel="noopener noreferrer"
              class="group flex items-center justify-between rounded-lg px-3 py-2.5 text-xs sm:text-sm transition-colors hover:bg-accent"
            >
              <span class="flex items-center gap-2">
                <GitBranch class="h-3.5 w-3.5 sm:h-4 sm:w-4 text-muted-foreground shrink-0" />
                <span class="text-muted-foreground">{{ t('about.repository') }}</span>
              </span>
              <span class="flex items-center gap-1.5 font-mono">
                aigc-gallery
                <ExternalLink class="h-3 w-3 text-dim transition-colors group-hover:text-primary" />
              </span>
            </a>

            <!-- QQ Group -->
            <div class="flex items-center justify-between rounded-lg px-3 py-2.5 text-xs sm:text-sm">
              <span class="flex items-center gap-2">
                <MessageCircle class="h-3.5 w-3.5 sm:h-4 sm:w-4 text-muted-foreground shrink-0" />
                <span class="text-muted-foreground">{{ t('about.feedbackGroup') }}</span>
              </span>
              <span class="flex items-center gap-1">
                <span class="readout font-mono font-medium">{{ QQ_GROUP }}</span>
                <Button
                  variant="ghost"
                  size="icon"
                  class="h-6 w-6"
                  :aria-label="t('common.copy')"
                  @click="copyGroup(QQ_GROUP)"
                >
                  <Check v-if="groupCopied" class="h-3 w-3 text-primary" />
                  <Copy v-else class="h-3 w-3" />
                </Button>
              </span>
            </div>

            <!-- Version -->
            <div class="flex items-center justify-between rounded-lg px-3 py-2.5 text-xs sm:text-sm">
              <span class="flex items-center gap-2">
                <BrandIcon class="h-3.5 w-3.5 sm:h-4 sm:w-4 text-muted-foreground shrink-0" />
                <span class="text-muted-foreground">{{ t('about.version') }}</span>
              </span>
              <span class="readout font-mono text-dim">v{{ appVersion }}</span>
            </div>

            <!-- Update check:启动时查过一次 GitHub Releases;只有失败态给重试,成功/无更新都不放按钮 -->
            <template v-if="updateStatus !== 'disabled' && updateStatus !== 'idle'">
              <div class="flex items-center justify-between rounded-lg px-3 py-2.5 text-xs sm:text-sm">
                <span class="flex items-center gap-2">
                  <RefreshCw class="h-3.5 w-3.5 sm:h-4 sm:w-4 text-muted-foreground shrink-0" :class="updateStatus === 'checking' && 'animate-spin'" />
                  <span class="text-muted-foreground">{{ t('update.label') }}</span>
                </span>
                <a
                  v-if="updateStatus === 'available' && latestRelease"
                  :href="latestRelease.url"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="group flex items-center gap-1.5 font-mono"
                >
                  {{ t('update.available', { version: latestRelease.version }) }}
                  <ExternalLink class="h-3 w-3 text-dim transition-colors group-hover:text-primary" />
                </a>
                <span v-else-if="updateStatus === 'failed'" class="flex items-center gap-1">
                  <span class="text-dim">{{ t('update.failed') }}</span>
                  <Button variant="ghost" size="sm" class="h-6 px-2 text-xs" @click="retryUpdateCheck">{{ t('update.retry') }}</Button>
                </span>
                <span v-else class="readout font-mono text-dim">{{ t(updateStatus === 'checking' ? 'update.checking' : 'update.upToDate') }}</span>
              </div>
              <p v-if="updateStatus === 'available'" class="px-3 text-2xs leading-relaxed text-dim">
                {{ t(isFileOrigin ? 'update.hintFile' : 'update.hintHosted') }}
              </p>
            </template>
          </div>
        </TabsContent>
      </Tabs>
    </DialogContent>
  </Dialog>
</template>
