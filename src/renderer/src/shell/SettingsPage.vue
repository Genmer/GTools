<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { PluginManifest } from '@sdk/manifest'
import type {
  AppSettings,
  BackgroundSettings,
  ClipboardPanelPosition,
  CommandHotkey,
  OutlineColor,
  ThemeName,
  TransparencySettings
} from '@sdk/settings'
import { OUTLINE_CUSTOM_COLOR_DEFAULT } from '@sdk/settings'
import { validateAccelerator } from '@sdk/shortcut-rules'
import { appInfo } from '../core/app-info'
import { host } from '../core/host-bridge'
import type { HostInitResult } from '../env'
import AboutSection from './AboutSection.vue'
import AiServicesSection from './AiServicesSection.vue'
import ApiServicesSection from './ApiServicesSection.vue'
import BackgroundPreview from './BackgroundPreview.vue'
import HotkeyRecorder from './HotkeyRecorder.vue'
import { warningsOf } from './settings-warnings'

const props = defineProps<{
  settings: AppSettings | null
  plugins: { manifest: PluginManifest; enabled: boolean }[]
  searchQuery?: string
  appVersion?: string
  loadIssues?: { pluginId: string; message: string }[]
  externalDetected?: { id: string; name: string }[]
}>()
const emit = defineEmits<{ clearSearch: [] }>()

const opError = ref<string | null>(null)
function clearOpError(): void {
  opError.value = null
}

// ---- 分区导航（外壳 UI 状态走 localStorage，照 App.vue RECENT_KEY 模式，零 IPC）----
type SectionId = 'general' | 'appearance' | 'hotkeys' | 'plugins' | 'data' | 'logs' | 'about'
const SECTION_KEY = 'gtools:settings-section'
const sections: { id: SectionId; title: string; icon: string }[] = [
  { id: 'general', title: '通用', icon: '⚙️' },
  { id: 'appearance', title: '外观', icon: '🎨' },
  { id: 'hotkeys', title: '快捷键', icon: '⌨️' },
  { id: 'plugins', title: '插件', icon: '🧩' },
  { id: 'data', title: '数据与服务', icon: '🗂️' },
  { id: 'logs', title: '日志', icon: '📋' },
  { id: 'about', title: '关于', icon: 'ℹ️' }
]

function loadSection(): SectionId {
  try {
    const v = localStorage.getItem(SECTION_KEY)
    return sections.some((s) => s.id === v) ? (v as SectionId) : 'general'
  } catch {
    return 'general'
  }
}

const sectionId = ref<SectionId>(loadSection())
watch(sectionId, (v) => {
  try {
    localStorage.setItem(SECTION_KEY, v)
  } catch {
    /* 存储不可用（隐私模式）时静默降级为不记忆 */
  }
})

// 快捷键设置域只有双平台槽（与主进程 hotkeyPlatform 同映射：darwin 之外一律 win32）
const platform = computed<'darwin' | 'win32'>(() => (appInfo.platform === 'darwin' ? 'darwin' : 'win32'))
const currentHotkey = computed(() => props.settings?.hotkey[platform.value] ?? '')
const themes: { id: ThemeName; label: string }[] = [
  { id: 'light', label: '白色' },
  { id: 'dark', label: '黑色' },
  { id: 'glass', label: '玻璃' }
]

const panelPositions: { id: ClipboardPanelPosition; label: string }[] = [
  { id: 'off', label: '关闭' },
  { id: 'left', label: '窗口左侧' },
  { id: 'right', label: '窗口右侧' },
  { id: 'below', label: '输入框下方' }
]
// 「剪贴板历史」插件是剪贴板功能的总开关：插件禁用即面板不显示、后台不采集，方位选择随之失效
const clipboardPluginOff = computed(() => props.plugins.find((p) => p.manifest.id === 'clipboard')?.enabled === false)
const panelPositionDesc = computed(() =>
  clipboardPluginOff.value
    ? '「剪贴板历史」插件已禁用：面板不显示、后台不采集；重新启用后按这里选的方位恢复'
    : '左侧/右侧/下方均在主窗外侧飞出（Win+V 式），下方贴主窗底缘、空间不足自动翻转到上方；主窗隐藏时面板随之隐藏；关闭即停止采集'
)

async function setClipboardPanel(position: ClipboardPanelPosition): Promise<void> {
  clearOpError()
  const r = await host('settings:set', { clipboardPanel: { position } })
  if (!r.ok) opError.value = r.error ?? '保存失败'
}

async function setTheme(theme: ThemeName): Promise<void> {
  clearOpError()
  const r = await host('settings:set', { theme })
  if (!r.ok) opError.value = r.error ?? '保存失败'
}

async function setTransparency(patch: Partial<TransparencySettings>): Promise<void> {
  clearOpError()
  const r = await host('settings:set', { transparency: patch })
  if (!r.ok) opError.value = r.error ?? '保存失败'
}

// 生效矩阵：磨砂度仅 darwin glass+blur-on 真实可调（.app backdrop-filter 采样）；win32 blur-on 走
// DWM 亚克力、无强度参数（window.ts setBackgroundMaterial），滑杆置灰交系统决定；非玻璃主题无消费点
const frostDisabled = computed(() => {
  if (props.settings?.theme !== 'glass') return true
  if (!(props.settings?.transparency?.blur ?? true)) return true
  return platform.value === 'win32'
})
const frostDesc = computed(() => {
  if (props.settings?.theme !== 'glass') return '仅玻璃主题消费磨砂度'
  if (!(props.settings?.transparency?.blur ?? true)) return '清透档无模糊'
  return platform.value === 'win32' ? 'Windows 桌面霜面强度由系统决定' : '玻璃材质的霜面模糊强度'
})

// ---- 自定义背景 ----
const bgImage = ref<string | null>(null)
const bgBusy = ref(false)

async function refreshBackground(): Promise<void> {
  const r = await host('background:get')
  if (r.ok) bgImage.value = (r.data as { dataUrl: string | null } | null)?.dataUrl ?? null
}

// 选图/清除由主进程广播 settings-changed 回流 props，按 file/enabled 变化重拉 dataUrl
watch(
  () => `${props.settings?.background?.file ?? ''}:${props.settings?.background?.enabled ?? false}`,
  () => void refreshBackground(),
  { immediate: true }
)

async function setBackground(patch: Partial<BackgroundSettings>): Promise<void> {
  clearOpError()
  const r = await host('settings:set', { background: patch })
  if (!r.ok) opError.value = r.error ?? '保存失败'
}

async function chooseBackground(): Promise<void> {
  if (bgBusy.value) return
  clearOpError()
  bgBusy.value = true
  try {
    const r = await host('background:choose')
    if (!r.ok) opError.value = r.error ?? '选图失败'
  } finally {
    bgBusy.value = false
  }
}

async function clearBackground(): Promise<void> {
  clearOpError()
  const r = await host('background:clear')
  if (!r.ok) opError.value = r.error ?? '清除失败'
}

async function setLaunchAtLogin(enabled: boolean): Promise<void> {
  clearOpError()
  const r = await host('settings:set', { launchAtLogin: enabled })
  if (!r.ok) opError.value = r.error ?? '保存失败'
}

async function setBehavior(field: 'clipboardSuggest' | 'hideOnBlur' | 'outlineEnabled', enabled: boolean): Promise<void> {
  clearOpError()
  const r = await host('settings:set', { [field]: enabled })
  if (!r.ok) opError.value = r.error ?? '保存失败'
}

// 轮廓线子设置在总开关关闭时置灰（仍可先存值，重开即生效）
const outlineOn = computed(() => props.settings?.outlineEnabled ?? true)
const rimColors: { id: OutlineColor; label: string }[] = [
  { id: 'auto', label: '跟随主题' },
  { id: 'white', label: '白色' },
  { id: 'black', label: '黑色' },
  { id: 'rainbow', label: '七彩' },
  { id: 'rainbow-gradient', label: '七彩渐变' },
  { id: 'custom', label: '自定义' }
]

async function setOutline(patch: {
  outlineWidth?: number
  outlineColor?: OutlineColor
  outlineCustomColor?: string
  outlineFlowSpeed?: number
}): Promise<void> {
  const r = await host('settings:set', patch)
  if (!r.ok) opError.value = r.error ?? '保存失败'
}

// 取色器一次成漠：@change 才下发（同既有滑杆纪律），拖动中高频 settings:set 会反复重设原生材质
function onCustomColor(e: Event): void {
  void setOutline({
    outlineColor: 'custom',
    outlineCustomColor: (e.target as HTMLInputElement).value
  })
}

// 流动速度只对会动的两档颜色有意义，其余颜色整行不渲染
const rimFlowActive = computed(
  () => props.settings?.outlineColor === 'rainbow' || props.settings?.outlineColor === 'rainbow-gradient'
)

// 外部插件与版本信息优先复用 App.vue 的 app:init 缓存，独立挂载未传 props 时才兜底拉取
const fallbackLoadIssues = ref<{ pluginId: string; message: string }[]>([])
const fallbackExternalDetected = ref<{ id: string; name: string }[]>([])
const fallbackAppVersion = ref('')
const loadIssues = computed(() => props.loadIssues ?? fallbackLoadIssues.value)
const externalDetected = computed(() => props.externalDetected ?? fallbackExternalDetected.value)
const appVersion = computed(() => props.appVersion ?? fallbackAppVersion.value)

onMounted(async () => {
  if (props.appVersion !== undefined && props.loadIssues !== undefined && props.externalDetected !== undefined) return
  const r = await host('app:init')
  if (!r.ok) return
  const d = r.data as HostInitResult
  fallbackAppVersion.value = d.version
  fallbackLoadIssues.value = d.loadIssues
  fallbackExternalDetected.value = d.externalDetected
})

interface SettingsSearchEntry {
  sectionId: SectionId
  sectionTitle: string
  title: string
  keywords: string
}
const SETTINGS_SEARCH_INDEX: SettingsSearchEntry[] = [
  { sectionId: 'general', sectionTitle: '通用', title: '开机自动启动', keywords: 'launch login 自启 开机' },
  { sectionId: 'general', sectionTitle: '通用', title: '失焦自动隐藏', keywords: 'blur hide 隐藏 失焦' },
  { sectionId: 'general', sectionTitle: '通用', title: '剪贴板记录面板位置', keywords: 'clipboard panel 剪贴板 面板 左侧 右侧 下方' },
  { sectionId: 'general', sectionTitle: '通用', title: '剪贴板推荐', keywords: 'clipboard suggest 推荐 json 图片' },
  { sectionId: 'appearance', sectionTitle: '外观', title: '主题', keywords: 'theme 白色 黑色 玻璃 light dark glass' },
  { sectionId: 'appearance', sectionTitle: '外观', title: '轮廓线与流动速度', keywords: 'outline rim border 边框 七彩 渐变 宽度 颜色 自定义' },
  { sectionId: 'appearance', sectionTitle: '外观', title: '应用图标（Logo 底色）', keywords: 'logo icon 图标 黑底 白底 托盘' },
  { sectionId: 'appearance', sectionTitle: '外观', title: '透明效果 / 透明度 / 磨砂度 / 实时模糊', keywords: 'transparency opacity blur frost 透明 磨砂 毛玻璃 亚克力' },
  { sectionId: 'appearance', sectionTitle: '外观', title: '自定义背景 / 纱罩浓度', keywords: 'background wallpaper 壁纸 背景 图片 纱罩' },
  { sectionId: 'hotkeys', sectionTitle: '快捷键', title: '全局快捷键', keywords: 'hotkey shortcut 唤起 快捷键 热键' },
  { sectionId: 'hotkeys', sectionTitle: '快捷键', title: '指令快捷键', keywords: 'command hotkey 指令 插件 热键' },
  { sectionId: 'plugins', sectionTitle: '插件', title: '已安装插件管理', keywords: 'plugin 启用 禁用 插件' },
  { sectionId: 'data', sectionTitle: '数据与服务', title: '翻译与 AI 服务配置', keywords: 'api translate ai openai deepL 百度 有道 代理 密钥 key' },
  { sectionId: 'data', sectionTitle: '数据与服务', title: '备份与恢复', keywords: 'backup export import 备份 导出 导入 迁移' },
  { sectionId: 'logs', sectionTitle: '日志', title: '应用运行日志', keywords: 'log console 日志 终端 白底 黑底' },
  { sectionId: 'about', sectionTitle: '关于', title: '版本信息与检查更新', keywords: 'about update version 关于 更新 下载 版本' }
]
const settingsQuery = computed(() => (props.searchQuery ?? '').trim().toLowerCase())
const isSearching = computed(() => settingsQuery.value !== '')
const matchedSettings = computed(() => {
  const q = settingsQuery.value
  if (q === '') return []
  return SETTINGS_SEARCH_INDEX.filter(
    (item) =>
      item.title.toLowerCase().includes(q) ||
      item.sectionTitle.toLowerCase().includes(q) ||
      item.keywords.toLowerCase().includes(q)
  )
})
const matchedPlugins = computed(() => {
  const q = settingsQuery.value
  if (q === '') return []
  return props.plugins.filter(
    (p) => p.manifest.name.toLowerCase().includes(q) || p.manifest.id.toLowerCase().includes(q)
  )
})
function jumpToSection(id: SectionId): void {
  sectionId.value = id
  emit('clearSearch')
}

const globalHotkeyWarnings = ref<string[]>([])
const commandHotkeyWarnings = ref<string[]>([])

async function saveGlobalHotkey(accel: string): Promise<string | null> {
  globalHotkeyWarnings.value = []
  const r = await host('settings:set', { hotkey: { [platform.value]: accel } })
  if (!r.ok) return r.error ?? '注册失败'
  globalHotkeyWarnings.value = warningsOf(r)
  return null
}

// 主键录音预检：与指令热键撞键会让后者让位失效，录入期即拦住（主键自身无撞可查）
function globalConflict(accel: string): string | null {
  for (const h of props.settings?.commandHotkeys ?? []) {
    if (h[platform.value] === accel) return `与「${commandLabel(h)}」的指令热键冲突`
  }
  return null
}

// ---- 指令快捷键 ----
const cmdPluginId = ref('')
const cmdCommandId = ref('')
// 只为启用中的插件新建指令热键；禁用插件的既有绑定不删除，仅在列表标注
const commandPlugins = computed(() => props.plugins.filter((p) => p.enabled && (p.manifest.commands?.length ?? 0) > 0))
const selectedCommands = computed(
  () => commandPlugins.value.find((p) => p.manifest.id === cmdPluginId.value)?.manifest.commands ?? []
)

// 已卸载的插件不算「禁用」（label 已回退显示原始 id），不标注
function pluginEnabled(pluginId: string): boolean {
  const p = props.plugins.find((x) => x.manifest.id === pluginId)
  return p === undefined ? true : p.enabled
}

function commandLabel(h: CommandHotkey): string {
  const p = props.plugins.find((x) => x.manifest.id === h.pluginId)
  const c = p?.manifest.commands?.find((c) => c.id === h.commandId)
  return `${p?.manifest.name ?? h.pluginId} / ${c?.title ?? h.commandId}`
}

function commandConflict(accel: string): string | null {
  const main = props.settings?.hotkey[platform.value]
  if (main && main === accel) return `与全局快捷键 ${main} 冲突`
  for (const h of props.settings?.commandHotkeys ?? []) {
    if (h.pluginId === cmdPluginId.value && h.commandId === cmdCommandId.value) continue
    if (h[platform.value] === accel) return `与「${commandLabel(h)}」冲突`
  }
  return null
}

async function saveCommandHotkey(accel: string): Promise<string | null> {
  if (cmdPluginId.value === '' || cmdCommandId.value === '') return '请先选择插件与指令'
  // 下拉只列启用插件，但已选中的插件可能在保存前一刻被禁用
  if (!commandPlugins.value.some((p) => p.manifest.id === cmdPluginId.value)) return '该插件已禁用，请重新选择'
  const prev = props.settings?.commandHotkeys ?? []
  const old = prev.find((h) => h.pluginId === cmdPluginId.value && h.commandId === cmdCommandId.value)
  const item: CommandHotkey = {
    pluginId: cmdPluginId.value,
    commandId: cmdCommandId.value,
    // 只录当前平台，另一平台沿用旧绑定、无则拷贝新值
    darwin: platform.value === 'darwin' ? accel : (old?.darwin ?? accel),
    win32: platform.value === 'win32' ? accel : (old?.win32 ?? accel)
  }
  // 拷贝新值在另一平台可能不合法（如 darwin 录 Alt+Space），主进程 sanitize 会整项剔除，提前拦住提示
  if (!validateAccelerator(item.darwin, 'darwin').ok || !validateAccelerator(item.win32, 'win32').ok) {
    return `组合 ${accel} 无法构成双平台合法绑定，请换一个快捷键`
  }
  const list = [...prev.filter((h) => h.pluginId !== item.pluginId || h.commandId !== item.commandId), item]
  const r = await host('settings:set', { commandHotkeys: list })
  if (!r.ok) return r.error ?? '保存失败'
  commandHotkeyWarnings.value = warningsOf(r)
  return null
}

async function removeCommandHotkey(h: CommandHotkey): Promise<void> {
  const list = (props.settings?.commandHotkeys ?? []).filter(
    (x) => x.pluginId !== h.pluginId || x.commandId !== h.commandId
  )
  const r = await host('settings:set', { commandHotkeys: list })
  if (!r.ok) opError.value = r.error ?? '操作失败'
  else commandHotkeyWarnings.value = warningsOf(r)
}

// ---- 插件分区 ----
async function togglePlugin(e: Event, id: string): Promise<void> {
  const input = e.target as HTMLInputElement
  const before = !input.checked
  const r = await host('plugins:set-enabled', { id, enabled: input.checked })
  if (!r.ok) {
    // 失败回滚：p.enabled 由宿主 plugin-state-changed 回流，DOM 开关不能领先于它
    input.checked = before
    opError.value = r.error ?? '操作失败'
  }
}

// 过滤框只做 name/id 子串匹配（大小写不敏感），不引入拼音（克制）
const pluginFilter = ref('')
const filteredPlugins = computed(() => {
  const q = pluginFilter.value.trim().toLowerCase()
  if (q === '') return props.plugins
  return props.plugins.filter((p) => p.manifest.name.toLowerCase().includes(q) || p.manifest.id.toLowerCase().includes(q))
})

// ---- 备份与恢复 ----
const backupMsg = ref<string | null>(null)
const backupIsError = ref(false)
const backupBusy = ref(false)
// 导入 recommend 重启时给出可点入口（app:relaunch），把「建议重启」文案变成动作
const restartNeeded = ref(false)

async function relaunchApp(): Promise<void> {
  const r = await host('app:relaunch')
  if (!r.ok) opError.value = r.error ?? '重启失败'
}

async function exportBackup(): Promise<void> {
  backupBusy.value = true
  backupMsg.value = null
  try {
    const r = await host('backup:export')
    if (!r.ok) {
      backupIsError.value = true
      backupMsg.value = r.error ?? '导出失败'
      return
    }
    const path = (r.data as { path: string | null } | null)?.path ?? null
    backupIsError.value = false
    backupMsg.value = path === null ? '已取消导出' : `已导出到 ${path}`
  } finally {
    backupBusy.value = false
  }
}

async function importBackup(): Promise<void> {
  backupBusy.value = true
  backupMsg.value = null
  restartNeeded.value = false
  try {
    const r = await host('backup:import')
    if (!r.ok) {
      backupIsError.value = true
      backupMsg.value = r.error ?? '导入失败'
      return
    }
    const d = r.data as {
      restored: boolean
      warnings: string[]
      restartRecommended: boolean
      safetyBackupPath: string | null
    }
    backupIsError.value = false
    if (!d.restored) {
      backupMsg.value = '已取消导入'
      return
    }
    const parts = ['导入成功']
    if (d.safetyBackupPath) parts.push(`导入前数据已快照到 ${d.safetyBackupPath}`)
    if (d.warnings.length > 0) parts.push(d.warnings.join('；'))
    backupMsg.value = parts.join('，')
    restartNeeded.value = d.restartRecommended
  } finally {
    backupBusy.value = false
  }
}
// ---- 应用日志 ----
// 条目结构与主进程 AppLog.entries 返回一致；底色皮肤走 appLogSkin 设置（themes.css 按_data-skin 定义配色）
interface LogEntry {
  t: number
  level: 'info' | 'warn' | 'error'
  source: 'main' | 'renderer'
  text: string
}
const logItems = ref<LogEntry[]>([])
const logSeq = ref(0)
const logAutoScroll = ref(true)
const logConsoleEl = ref<HTMLElement | null>(null)
const logSkin = computed(() => props.settings?.appLogSkin ?? 'black')

async function loadLogs(): Promise<void> {
  const r = await host('app-log:list', { since: logSeq.value })
  if (!r.ok) return
  const d = r.data as { seq: number; items: LogEntry[] }
  if (d.items.length > 0) logItems.value = logItems.value.concat(d.items).slice(-500)
  logSeq.value = d.seq
  if (logAutoScroll.value) void nextTick(() => logConsoleEl.value?.scrollTo({ top: logConsoleEl.value.scrollHeight }))
}

async function clearLogs(): Promise<void> {
  const r = await host('app-log:clear')
  if (!r.ok) {
    opError.value = r.error ?? '清空失败'
    return
  }
  logItems.value = []
}

async function setLogSkin(skin: 'black' | 'white'): Promise<void> {
  const r = await host('settings:set', { appLogSkin: skin })
  if (!r.ok) opError.value = r.error ?? '保存失败'
}

const logoSkin = computed(() => props.settings?.appLogoSkin ?? 'black')

async function setLogoSkin(skin: 'black' | 'white'): Promise<void> {
  const r = await host('settings:set', { appLogoSkin: skin })
  if (!r.ok) opError.value = r.error ?? '保存失败'
}

function fmtLogTime(t: number): string {
  return new Date(t).toLocaleTimeString('zh-CN', { hour12: false })
}

async function copyLogs(): Promise<void> {
  if (logItems.value.length === 0) return
  const text = logItems.value.map((l) => `[${fmtLogTime(l.t)}] [${l.level}] [${l.source}] ${l.text}`).join('\n')
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    opError.value = '复制失败（剪贴板不可用）'
  }
}

// 日志分区激活时拉取 + 3s 轮询增量，离开即停
let logTimer: number | null = null
watch(sectionId, (v) => {
  if (v === 'logs') {
    void loadLogs()
    logTimer = window.setInterval(() => void loadLogs(), 3000)
  } else if (logTimer !== null) {
    clearInterval(logTimer)
    logTimer = null
  }
})
onBeforeUnmount(() => {
  if (logTimer !== null) clearInterval(logTimer)
})
</script>

<template>
  <div class="settings-page">
    <aside class="settings-nav">
      <button
        v-for="s in sections"
        :key="s.id"
        class="nav-item"
        :class="{ active: sectionId === s.id }"
        @click="sectionId = s.id"
      >
        <span class="nav-icon">{{ s.icon }}</span>
        <span>{{ s.title }}</span>
      </button>
    </aside>

    <!-- 滚动面板类名必须保留 .settings：base.css 悬浮滚动条与 App.vue 顶栏溶解条按它匹配 -->
    <div class="settings">
      <template v-if="isSearching">
        <h2 class="page-title">搜索「{{ props.searchQuery?.trim() }}」</h2>
        <div v-if="matchedSettings.length > 0" class="group">
          <div class="group-title">设置项</div>
          <button
            v-for="item in matchedSettings"
            :key="`${item.sectionId}:${item.title}`"
            class="row hover-row search-hit-row"
            @click="jumpToSection(item.sectionId)"
          >
            <span class="name">{{ item.title }}</span>
            <span class="row-right desc">{{ item.sectionTitle }}</span>
          </button>
        </div>
        <div v-if="matchedPlugins.length > 0" class="group">
          <div class="group-title">插件</div>
          <div v-for="p in matchedPlugins" :key="p.manifest.id" class="row hover-row plugin-row">
            <span class="icon">
              <img v-if="p.manifest.icon.startsWith('data:image')" class="icon-img" :src="p.manifest.icon" alt="" />
              <template v-else>{{ p.manifest.icon }}</template>
            </span>
            <div class="row-main">
              <span class="name">{{ p.manifest.name }}</span>
              <span class="desc">{{ p.manifest.id }} · v{{ p.manifest.version }}</span>
            </div>
            <label class="switch">
              <input type="checkbox" :checked="p.enabled" @change="togglePlugin($event, p.manifest.id)" />
              <span>{{ p.enabled ? '已启用' : '已禁用' }}</span>
            </label>
          </div>
        </div>
        <p v-if="matchedSettings.length === 0 && matchedPlugins.length === 0" class="desc empty-hint">
          未找到匹配的设置项或插件
        </p>
      </template>

      <template v-else-if="sectionId === 'general'">
        <h2 class="page-title">通用</h2>
        <div class="group">
          <div class="group-title">启动与行为</div>
          <div class="stack">
            <div class="row">
              <div class="row-main">
                <span class="name">开机自动启动</span>
                <span class="desc">登录系统后自动运行（开发模式不写系统登录项）</span>
              </div>
              <label class="switch">
                <input
                  type="checkbox"
                  :checked="settings?.launchAtLogin ?? false"
                  @change="setLaunchAtLogin(($event.target as HTMLInputElement).checked)"
                />
                <span>{{ settings?.launchAtLogin ? '已开启' : '已关闭' }}</span>
              </label>
            </div>
            <div class="row">
              <div class="row-main">
                <span class="name">失焦自动隐藏</span>
                <span class="desc">点击其它窗口时自动隐藏主窗口</span>
              </div>
              <label class="switch">
                <input
                  type="checkbox"
                  :checked="settings?.hideOnBlur ?? true"
                  @change="setBehavior('hideOnBlur', ($event.target as HTMLInputElement).checked)"
                />
                <span>{{ settings?.hideOnBlur ? '已开启' : '已关闭' }}</span>
              </label>
            </div>
          </div>
        </div>
        <div class="group">
          <div class="group-title">剪贴板</div>
          <div class="stack">
            <div class="row">
              <div class="row-main">
                <span class="name">记录面板位置</span>
                <span class="desc">{{ panelPositionDesc }}</span>
              </div>
              <div class="seg">
                <button
                  v-for="p in panelPositions"
                  :key="p.id"
                  class="seg-item"
                  :class="{ active: (settings?.clipboardPanel?.position ?? 'right') === p.id }"
                  :disabled="clipboardPluginOff"
                  @click="setClipboardPanel(p.id)"
                >
                  {{ p.label }}
                </button>
              </div>
            </div>
            <div class="row">
              <div class="row-main">
                <span class="name">剪贴板推荐</span>
                <span class="desc">主窗可见期间读取剪贴板图片尺寸与非敏感 JSON 文本，生成「悬浮图片 / JSON 编辑器」推荐行；关闭后主窗不再读取剪贴板</span>
              </div>
              <label class="switch">
                <input
                  type="checkbox"
                  :checked="settings?.clipboardSuggest ?? true"
                  @change="setBehavior('clipboardSuggest', ($event.target as HTMLInputElement).checked)"
                />
                <span>{{ (settings?.clipboardSuggest ?? true) ? '已开启' : '已关闭' }}</span>
              </label>
            </div>
          </div>
        </div>
      </template>

      <template v-else-if="sectionId === 'appearance'">
        <h2 class="page-title">外观</h2>
        <div class="group">
          <div class="group-title">主题</div>
          <div class="seg">
            <button
              v-for="t in themes"
              :key="t.id"
              class="seg-item"
              :class="{ active: settings?.theme === t.id }"
              @click="setTheme(t.id)"
            >
              {{ t.label }}
            </button>
          </div>
          <div class="stack">
            <div class="row">
              <div class="row-main">
                <span class="name">轮廓线</span>
                <span class="desc">窗口边缘轮廓线：浅色主题黑线、深色白线、透明模式七彩环；宽度 0 为不显示</span>
              </div>
              <label class="switch">
                <input
                  type="checkbox"
                  :checked="settings?.outlineEnabled ?? true"
                  @change="setBehavior('outlineEnabled', ($event.target as HTMLInputElement).checked)"
                />
                <span>{{ settings?.outlineEnabled ? '已开启' : '已关闭' }}</span>
              </label>
            </div>
            <div class="row">
              <div class="row-main">
                <span class="name">轮廓线宽度</span>
              </div>
              <input
                class="slider"
                type="range"
                min="0"
                max="5"
                step="1"
                :value="settings?.outlineWidth ?? 3"
                :disabled="!outlineOn"
                @change="setOutline({ outlineWidth: Number(($event.target as HTMLInputElement).value) })"
              />
              <span class="accel">{{ settings?.outlineWidth ?? 3 }}px</span>
            </div>
            <div class="row">
              <div class="row-main">
                <span class="name">轮廓线颜色</span>
              </div>
              <div class="seg">
                <button
                  v-for="c in rimColors"
                  :key="c.id"
                  class="seg-item"
                  :class="{ active: (settings?.outlineColor ?? 'auto') === c.id }"
                  :disabled="!outlineOn"
                  @click="setOutline({ outlineColor: c.id })"
                >
                  <span
                    v-if="c.id !== 'auto'"
                    class="dot"
                    :class="`dot-${c.id}`"
                    :style="c.id === 'custom' ? { background: settings?.outlineCustomColor ?? OUTLINE_CUSTOM_COLOR_DEFAULT } : undefined"
                  ></span>
                  {{ c.label }}
                </button>
              </div>
              <input
                class="rim-color-input"
                type="color"
                :value="settings?.outlineCustomColor ?? OUTLINE_CUSTOM_COLOR_DEFAULT"
                :disabled="!outlineOn"
                title="自定义环色"
                @change="onCustomColor"
              />
            </div>
            <div v-if="rimFlowActive" class="row">
              <div class="row-main">
                <span class="name">流动速度</span>
                <span class="desc">七彩与七彩渐变的环带巡游速度：1 最慢，10 最快</span>
              </div>
              <input
                class="slider"
                type="range"
                min="1"
                max="10"
                step="1"
                :value="settings?.outlineFlowSpeed ?? 3"
                :disabled="!outlineOn"
                @change="setOutline({ outlineFlowSpeed: Number(($event.target as HTMLInputElement).value) })"
              />
              <span class="accel">{{ settings?.outlineFlowSpeed ?? 3 }} 档</span>
            </div>
          </div>
        </div>
        <div class="group">
          <div class="group-title">应用图标</div>
          <div class="stack">
            <div class="row">
              <div class="row-main">
                <span class="name">Logo 底色</span>
                <span class="desc">切换菜单栏托盘、访达与启动台（macOS）、窗口与任务栏（Windows）图标（黑底=经典彩色 G，白底=白底方块）</span>
              </div>
              <div class="seg">
                <button class="seg-item" :class="{ active: logoSkin === 'black' }" @click="setLogoSkin('black')">
                  <span class="logo-swatch" data-skin="black"><span class="g">G</span></span>黑底
                </button>
                <button class="seg-item" :class="{ active: logoSkin === 'white' }" @click="setLogoSkin('white')">
                  <span class="logo-swatch" data-skin="white"><span class="g">G</span></span>白底
                </button>
              </div>
            </div>
          </div>
        </div>
        <div class="group">
          <div class="group-title">透明效果</div>
          <div class="stack">
            <div class="row">
              <div class="row-main">
                <span class="name">透明效果</span>
                <span class="desc">所有主题可开：面板半透明透出桌面，模糊开走实时磨砂（Win11 亚克力 / macOS 实时毛玻璃）</span>
              </div>
              <label class="switch">
                <input
                  type="checkbox"
                  :checked="settings?.transparency?.enabled ?? true"
                  @change="setTransparency({ enabled: ($event.target as HTMLInputElement).checked })"
                />
                <span>{{ settings?.transparency?.enabled ? '已开启' : '已关闭' }}</span>
              </label>
            </div>
            <div class="row">
              <div class="row-main">
                <span class="name">透明度</span>
              </div>
              <input
                class="slider"
                type="range"
                min="0"
                max="100"
                step="5"
                :value="settings?.transparency?.opacity ?? 15"
                @change="setTransparency({ opacity: Number(($event.target as HTMLInputElement).value) })"
              />
              <span class="accel">{{ settings?.transparency?.opacity ?? 15 }}%</span>
            </div>
            <div class="row">
              <div class="row-main">
                <span class="name">磨砂度</span>
                <span class="desc">{{ frostDesc }}</span>
              </div>
              <input
                class="slider"
                type="range"
                min="0"
                max="100"
                step="5"
                :disabled="frostDisabled"
                :value="settings?.transparency?.glassFrost ?? 45"
                @change="setTransparency({ glassFrost: Number(($event.target as HTMLInputElement).value) })"
              />
              <span class="accel">{{ settings?.transparency?.glassFrost ?? 45 }}%</span>
            </div>
            <div class="row">
              <div class="row-main">
                <span class="name">实时模糊</span>
                <span class="desc">
                  {{
                    platform === 'darwin'
                      ? '实时毛玻璃模糊；关闭后仅保留透明着色'
                      : '亚克力实时演算；关闭后仅保留透明着色（切换需重建窗口生效）'
                  }}
                </span>
              </div>
              <label class="switch">
                <input
                  type="checkbox"
                  :checked="settings?.transparency?.blur ?? true"
                  @change="setTransparency({ blur: ($event.target as HTMLInputElement).checked })"
                />
                <span>{{ settings?.transparency?.blur ? '已开启' : '已关闭' }}</span>
              </label>
            </div>
          </div>
        </div>
        <div class="group">
          <div class="group-title">自定义背景</div>
          <div class="stack">
            <div class="row">
              <div class="row-main">
                <span class="name">启用自定义背景</span>
                <span class="desc">仅白色/黑色主题生效，玻璃主题使用自身材质；含透明通道的 PNG 透明区呈深底，建议照片类不透明图片</span>
              </div>
              <label class="switch">
                <input
                  type="checkbox"
                  :checked="settings?.background?.enabled ?? false"
                  @change="setBackground({ enabled: ($event.target as HTMLInputElement).checked })"
                />
                <span>{{ settings?.background?.enabled ? '已开启' : '已关闭' }}</span>
              </label>
            </div>
            <div class="row">
              <div class="row-main">
                <span class="name">背景图片</span>
                <span class="desc">
                  {{ settings?.background?.file ? `当前：${settings?.background?.file}` : '未选择图片' }}；选图后自动压缩重编码存本机
                </span>
              </div>
              <button class="btn" :disabled="bgBusy" @click="chooseBackground">选择图片…</button>
              <button class="btn" :disabled="bgBusy || (settings?.background?.file ?? '') === ''" @click="clearBackground">清除</button>
            </div>
            <div class="row">
              <div class="row-main">
                <span class="name">纱罩浓度</span>
                <span class="desc">图片上的纱罩不透明度，越高文字越可读</span>
              </div>
              <input
                class="slider"
                type="range"
                min="0"
                max="100"
                step="5"
                :value="settings?.background?.dim ?? 40"
                @change="setBackground({ dim: Number(($event.target as HTMLInputElement).value) })"
              />
              <span class="accel">{{ settings?.background?.dim ?? 40 }}%</span>
            </div>
          </div>
          <div class="bg-previews">
            <BackgroundPreview :image="bgImage" :dim="settings?.background?.dim ?? 40" variant="search" />
            <BackgroundPreview :image="bgImage" :dim="settings?.background?.dim ?? 40" variant="settings" />
          </div>
        </div>
      </template>

      <template v-else-if="sectionId === 'hotkeys'">
        <h2 class="page-title">快捷键</h2>
        <div class="group">
          <div class="group-title">全局快捷键</div>
          <div class="row">
            <span class="accel">{{ currentHotkey || '未设置' }}</span>
            <HotkeyRecorder :platform="platform" :conflict-check="globalConflict" :save="saveGlobalHotkey" />
          </div>
          <p v-if="globalHotkeyWarnings.length > 0" class="partial-warn">
            部分未生效：{{ globalHotkeyWarnings.join('；') }}
          </p>
        </div>
        <div class="group">
          <div class="group-title">指令快捷键</div>
          <p class="desc">为启用中的插件指令绑定全局唤起热键；保存即注册生效，按下直达对应指令</p>
          <div class="row">
            <select v-model="cmdPluginId" class="select" @change="cmdCommandId = ''">
              <option value="" disabled>选择插件</option>
              <option v-for="p in commandPlugins" :key="p.manifest.id" :value="p.manifest.id">
                {{ p.manifest.name }}
              </option>
            </select>
            <select v-model="cmdCommandId" class="select" :disabled="cmdPluginId === ''">
              <option value="" disabled>选择指令</option>
              <option v-for="c in selectedCommands" :key="c.id" :value="c.id">{{ c.title }}</option>
            </select>
            <HotkeyRecorder :platform="platform" :conflict-check="commandConflict" :save="saveCommandHotkey" />
          </div>
          <p v-if="(settings?.commandHotkeys ?? []).length === 0" class="desc empty-hint">暂无指令热键，选择插件与指令后录入</p>
          <div v-for="h in settings?.commandHotkeys ?? []" :key="`${h.pluginId}:${h.commandId}`" class="row hover-row cmd-row">
            <span class="name">{{ commandLabel(h) }}</span>
            <span v-if="!pluginEnabled(h.pluginId)" class="desc">插件已禁用</span>
            <span class="row-right">
              <span class="accel">{{ h[platform] || '未设置' }}</span>
              <button class="btn small" @click="removeCommandHotkey(h)">删除</button>
            </span>
          </div>
          <p v-if="commandHotkeyWarnings.length > 0" class="partial-warn">
            部分未生效：{{ commandHotkeyWarnings.join('；') }}
          </p>
        </div>
      </template>

      <template v-else-if="sectionId === 'plugins'">
        <h2 class="page-title">插件</h2>
        <div v-if="loadIssues.length > 0 || externalDetected.length > 0" class="notice">
          <p v-for="i in loadIssues" :key="`${i.pluginId}:${i.message}`" class="error">
            {{ i.pluginId }}：{{ i.message }}
          </p>
          <p v-for="d in externalDetected" :key="d.id" class="desc">
            检测到外部插件 {{ d.name }}：动态加载尚未开放，仅检测不安装
          </p>
        </div>
        <div class="group">
          <div class="group-title">已安装插件</div>
          <input v-model="pluginFilter" class="select filter-input" placeholder="过滤插件（名称 / id）" spellcheck="false" />
          <div v-for="p in filteredPlugins" :key="p.manifest.id" class="row hover-row plugin-row">
            <span class="icon">
              <img v-if="p.manifest.icon.startsWith('data:image')" class="icon-img" :src="p.manifest.icon" alt="" />
              <template v-else>{{ p.manifest.icon }}</template>
            </span>
            <div class="row-main">
              <span class="name">{{ p.manifest.name }}</span>
              <span class="desc">{{ p.manifest.id }} · v{{ p.manifest.version }}</span>
            </div>
            <label class="switch">
              <input type="checkbox" :checked="p.enabled" @change="togglePlugin($event, p.manifest.id)" />
              <span>{{ p.enabled ? '已启用' : '已禁用' }}</span>
            </label>
          </div>
          <p v-if="filteredPlugins.length === 0" class="desc empty-hint">没有匹配的插件</p>
        </div>
      </template>

      <template v-else-if="sectionId === 'data'">
        <h2 class="page-title">数据与服务</h2>
        <ApiServicesSection />
        <AiServicesSection />
        <div class="group">
          <div class="group-title">备份与恢复</div>
          <div class="row">
            <button class="btn" :disabled="backupBusy" @click="exportBackup">导出备份…</button>
            <button class="btn" :disabled="backupBusy" @click="importBackup">导入备份…</button>
          </div>
          <p v-if="backupMsg" class="backup-msg" :class="{ error: backupIsError }">{{ backupMsg }}</p>
          <p v-if="restartNeeded" class="restart-hint">
            <span>建议重启应用，使常驻插件加载导入的数据</span>
            <button class="btn small" @click="relaunchApp">重启应用</button>
          </p>
          <p class="desc">备份包含应用设置、API 服务配置、插件启用状态与全部插件数据，可用于 Windows / macOS 之间迁移。</p>
        </div>
      </template>

      <template v-else-if="sectionId === 'logs'">
        <h2 class="page-title">日志</h2>
        <div class="group">
          <div class="group-title">应用日志</div>
          <div class="row">
            <div class="row-main">
              <span class="name">查看器底色</span>
              <span class="desc">日志查看区域的背景，黑底仿终端 / 白底仿纸面；macOS 与 Windows 效果一致</span>
            </div>
            <div class="seg">
              <button class="seg-item" :class="{ active: logSkin === 'black' }" @click="setLogSkin('black')">黑底</button>
              <button class="seg-item" :class="{ active: logSkin === 'white' }" @click="setLogSkin('white')">白底</button>
            </div>
          </div>
          <div class="row">
            <div class="row-main">
              <span class="name">运行日志</span>
              <span class="desc">主进程与渲染层输出（内存态最多 500 条，重启清空；打开本页自动刷新）</span>
            </div>
            <span class="row-right">
              <label class="switch">
                <input v-model="logAutoScroll" type="checkbox" />
                <span>自动滚动</span>
              </label>
              <button class="btn small" @click="loadLogs">刷新</button>
              <button class="btn small" @click="copyLogs">复制全部</button>
              <button class="btn small" @click="clearLogs">清空</button>
            </span>
          </div>
          <div ref="logConsoleEl" class="log-console" :data-skin="logSkin">
            <p v-if="logItems.length === 0" class="log-empty">暂无日志</p>
            <p v-for="(l, i) in logItems" :key="i" class="log-line" :class="`lv-${l.level}`">
              <span class="log-t">{{ fmtLogTime(l.t) }}</span>
              <span class="log-src">{{ l.source === 'main' ? '主' : '染' }}</span>
              <span class="log-text">{{ l.text }}</span>
            </p>
          </div>
        </div>
      </template>

      <template v-else-if="sectionId === 'about'">
        <h2 class="page-title">关于</h2>
      </template>

      <!-- KeepAlive 须常驻在分区条件分支链之外：包在 v-else 分支内会随分支一起卸载、缓存失效；内部 v-if 切换才走缓存保态 -->
      <KeepAlive>
        <AboutSection v-if="!isSearching && sectionId === 'about'" :app-version="appVersion" />
      </KeepAlive>
    </div>

    <div v-if="opError" class="op-error-toast" role="alert">
      <span class="op-error-msg">{{ opError }}</span>
      <button class="op-error-close" title="关闭提示" @click="clearOpError">×</button>
    </div>
  </div>
</template>

<style scoped>
.settings-page {
  position: relative;
  display: flex;
  height: 100%;
  background: var(--bg-content);
}
.search-hit-row {
  width: 100%;
  border: none;
  background: transparent;
  font-family: inherit;
  text-align: left;
  cursor: pointer;
}
.op-error-toast {
  position: absolute;
  top: 72px;
  right: var(--sp-4);
  z-index: 20;
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  max-width: min(460px, calc(100% - 200px));
  padding: 6px 12px;
  border: 1px solid var(--danger);
  border-radius: var(--r-md);
  background: var(--bg-raised);
  color: var(--danger);
  font-size: var(--fs-sub);
  box-shadow: var(--shadow-window);
}
.op-error-msg {
  min-width: 0;
  overflow-wrap: anywhere;
}
.op-error-close {
  flex: none;
  padding: 0 2px;
  border: none;
  background: transparent;
  color: var(--fg-dim);
  font-size: 16px;
  line-height: 1;
  cursor: pointer;
}
.op-error-close:hover {
  color: var(--fg);
}
/* 侧边栏不做 backdrop-filter：.settings 滚动面板自带 mask，后代玻璃会断 backdrop 采样链（玻璃纪律） */
.settings-nav {
  flex: none;
  width: 168px;
  padding: 80px var(--sp-2) 46px;
  display: flex;
  flex-direction: column;
  gap: var(--sp-1);
  position: relative;
}
/* 分隔线限定在让位区内（与滚动面板 padding 80/46 对位），满高 border-right 会穿到顶栏/底栏下方 */
.settings-nav::after {
  content: '';
  position: absolute;
  top: 80px;
  bottom: 46px;
  right: 0;
  width: 1px;
  background: var(--border);
}
.nav-item {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  padding: var(--sp-2) var(--sp-3);
  border: none;
  border-radius: var(--r-md);
  background: transparent;
  color: var(--fg-dim);
  font-size: var(--fs-title);
  font-family: inherit;
  text-align: left;
  cursor: pointer;
}
.nav-item:hover {
  background: var(--hover);
  color: var(--fg);
}
.nav-item.active {
  background: var(--active-row);
  color: var(--fg);
}
.nav-icon {
  flex: none;
}
.settings {
  flex: 1;
  min-width: 0;
  height: 100%;
  overflow-y: auto;
  /* 顶部 80px 让位悬浮玻璃胶囊（64px 栏 + 16px 原上留白），底部 46px 让位玻璃底栏（30px + 16px） */
  padding: 80px var(--sp-4) 46px;
  scroll-padding-top: 80px;
  background: var(--bg-content);
  /* 顶部/底部溶解：设置项滚入玻璃胶囊或底栏下方渐隐（#000 为 alpha 蒙版形状色，非 UI 颜色） */
  -webkit-mask-image: linear-gradient(to bottom, transparent 0, #000 64px, #000 calc(100% - 40px), transparent);
  mask-image: linear-gradient(to bottom, transparent 0, #000 64px, #000 calc(100% - 40px), transparent);
}
.page-title {
  font-size: var(--fs-input);
  font-weight: 600;
  margin: 0 0 var(--sp-4);
}
.group {
  border: 1px solid var(--border);
  border-radius: var(--r-lg);
  background: var(--bg-raised);
  padding: var(--sp-3) var(--sp-4);
  margin-bottom: var(--sp-4);
}
.group-title {
  display: flex;
  gap: var(--sp-2);
  font-size: var(--fs-title);
  color: var(--fg-dim);
  font-weight: 600;
  margin: 0 0 var(--sp-2);
}
.row {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  padding: var(--sp-1) 0;
}
/* 堆叠行组：行间细分隔（首行不加），用于通用/透明卡这类纯设置行 */
.stack .row + .row {
  border-top: 1px solid var(--border);
  margin-top: var(--sp-1);
  padding-top: var(--sp-2);
}
.row-main {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.row-right {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: var(--sp-2);
}
/* 可操作行（插件行/指令热键行）悬浮高亮 */
.hover-row {
  border-radius: var(--r-md);
  padding: var(--sp-1) var(--sp-2);
}
.hover-row:hover {
  background: var(--hover);
}
.name {
  font-size: var(--fs-title);
  color: var(--fg);
}
.desc {
  font-size: var(--fs-sub);
  color: var(--fg-dim);
}
.accel {
  font-family: ui-monospace, monospace;
  background: var(--accent-dim);
  padding: 4px 10px;
  border-radius: var(--r-sm);
  font-size: var(--fs-sub);
}
.seg {
  display: inline-flex;
  border: 1px solid var(--border);
  border-radius: var(--r-sm);
  overflow: hidden;
}
.seg-item {
  padding: 6px 18px;
  border: none;
  background: transparent;
  color: var(--fg-dim);
  font-size: var(--fs-title);
  font-family: inherit;
  cursor: pointer;
}
.seg-item.active {
  background: var(--accent);
  color: var(--on-accent);
}
/* disabled 元素 hover 不反白（:hover 对禁用项仍命中） */
.seg-item:not(.active):not(:disabled):hover {
  background: var(--hover);
  color: var(--fg);
}
.seg-item:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
/* 环色色点：取 themes.css 轮廓环源色变量，不另立色值 */
.dot {
  display: inline-block;
  width: 10px;
  height: 10px;
  border: 1px solid var(--border);
  border-radius: 50%;
  vertical-align: -1px;
}
.dot-white {
  background: var(--rim-white);
}
.dot-black {
  background: var(--rim-black);
}
.dot-rainbow {
  background: linear-gradient(
    135deg,
    var(--rim-rainbow-c1),
    var(--rim-rainbow-c2) 33%,
    var(--rim-rainbow-c3) 66%,
    var(--rim-rainbow-c4)
  );
}
.dot-rainbow-gradient {
  /* 与七彩点同源色但用平滑过渡，示意渐变环 */
  background: linear-gradient(135deg, var(--rim-rainbow-c1), var(--rim-rainbow-c2) 50%, var(--rim-rainbow-c3) 75%, var(--rim-rainbow-c4));
}
.dot-custom {
  background: var(--rim-custom, var(--rim-rainbow-c3));
}
/* 原生取色器：仅调外形，色值由控件自身与 --rim-custom 变量承载 */
.rim-color-input {
  flex: none;
  width: 32px;
  height: 26px;
  padding: 0;
  border: 1px solid var(--border);
  border-radius: var(--r-sm);
  background: none;
  cursor: pointer;
}
.rim-color-input:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.seg-item + .seg-item {
  border-left: 1px solid var(--border);
}
.select {
  background: var(--bg);
  color: var(--fg);
  border: 1px solid var(--border);
  border-radius: var(--r-sm);
  padding: 5px 10px;
  font-size: var(--fs-title);
  font-family: inherit;
  outline: none;
}
.filter-input {
  width: 100%;
  margin-bottom: var(--sp-2);
  box-sizing: border-box;
}
.slider {
  flex: none;
  width: 180px;
  accent-color: var(--accent);
}
.slider:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.bg-previews {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: var(--sp-2);
  margin-top: var(--sp-2);
}
.btn {
  background: var(--bg);
  color: var(--fg);
  border: 1px solid var(--border);
  border-radius: var(--r-sm);
  padding: 5px 12px;
  font-size: var(--fs-title);
  font-family: inherit;
  cursor: pointer;
}
.btn.primary {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--on-accent);
}
.btn.small {
  padding: 2px 8px;
  font-size: var(--fs-sub);
}
.btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.plugin-row .icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  flex: none;
  font-size: 18px;
}
.plugin-row .icon-img {
  width: 20px;
  height: 20px;
  border-radius: 4px;
  object-fit: contain;
}
.cmd-row .name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.notice {
  margin-bottom: var(--sp-3);
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: var(--r-sm);
  background: var(--bg-raised);
}
.notice p {
  margin: 2px 0;
}
/* 视觉走 base.css 全局 iOS 拨动开关；此处只管行内布局 */
.switch {
  margin-left: auto;
}
.error {
  color: var(--danger);
  font-size: var(--fs-title);
  margin: var(--sp-2) 0 0;
}
.backup-msg {
  margin: 4px 0 8px;
  font-size: var(--fs-sub);
  color: var(--fg-dim);
  word-break: break-all;
}
.backup-msg.error {
  color: var(--danger);
}
.restart-hint {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  margin: 0 0 8px;
  font-size: var(--fs-sub);
  color: var(--fg-dim);
}
.empty-hint {
  margin: var(--sp-1) 0;
}
/* 保存生效但个别热键注册失败的「部分未生效」警告 */
.partial-warn {
  margin: 4px 0 8px;
  font-size: var(--fs-sub);
  color: var(--warn);
}
/* 日志查看器：配色（底色/等级色）按 data-skin 在 themes.css 全局定义，此处只管布局 */
.log-console {
  height: 320px;
  overflow-y: auto;
  border: 1px solid var(--log-border);
  border-radius: var(--r-md);
  background: var(--log-bg);
  color: var(--log-fg);
  padding: 8px 10px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  line-height: 1.6;
}
.log-empty {
  color: var(--log-dim);
  margin: 0;
}
.log-line {
  display: flex;
  gap: 8px;
  margin: 0;
  align-items: baseline;
}
.log-t {
  flex: none;
  color: var(--log-dim);
}
.log-src {
  flex: none;
  width: 1.5em;
  text-align: center;
  color: var(--log-dim);
}
.log-text {
  min-width: 0;
  word-break: break-all;
  white-space: pre-wrap;
}
.log-line.lv-warn .log-text {
  color: var(--log-warn);
}
.log-line.lv-error .log-text {
  color: var(--log-error);
}
</style>
