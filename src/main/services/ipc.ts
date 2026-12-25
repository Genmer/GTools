import { ipcMain, dialog as electronDialog, app } from 'electron'
import { join } from 'node:path'
import type { ApiCallResult } from '@sdk/api'
import { peekJsonCandidate } from '@sdk/json-detect'
import type { PluginLoader } from '../plugin-loader'
import type { SettingsStore, AppSettings, ThemeName, CommandHotkey, OutlineColor, AppLogSkin, AppLogoSkin } from '../settings-store'
import type { ServiceBag } from './dispatch'
import { dispatchApi } from './dispatch'
import { isAppLogLevel, type AppLog } from './app-log'
import { PROVIDER_PRESETS, getPreset } from './api-center'
import type { ApiCenterService, ProviderForm, ProviderType } from './api-center'
import type { NativeAppsService } from './native-apps'
import type { ClipboardHistoryService } from './clipboard-history'
import type { BackgroundService } from './background'
import { assertHttpUrl } from './net-guard'
import type { DetachedWindowManager } from '../detached-window-manager'
import {
  allLiveWindows,
  applyHideOnBlur,
  applyThemeToWindow,
  getSearchWindow,
  hideSearchWindow,
  isTransparentWindow,
  restoreSearchWindowSize,
  resizeSearchWindowBy,
  setSearchWindowHeight,
  setSearchWindowResizable,
  showSearchWindow,
  suspendBlurHide
} from '../window'
import { isAllWindowsBroadcast } from './broadcast-channels'
import {
  applyThemeToClipboardFlyout,
  getClipboardFlyoutWindow,
  reanchorClipboardFlyout,
  setClipboardFlyoutPosition
} from '../clipboard-flyout-window'
import { rebindHotkey, suspendHotkeys, resumeHotkeys, armHotkeyProbe, disarmHotkeyProbe, syncCommandHotkeys } from '../shortcut'
import { applyAppLogoSkin } from '../logo-skin'
import { applyTraySkin } from '../tray'
import { createHotkeyCapture, type HotkeyCaptureHandler } from '../hotkey-capture'
import { syncLoginItemWithFingerprint } from '../login-item'
import {
  describeCommandHotkeySync,
  hotkeyPlatform,
  isClipboardPanelSender,
  isSearchWindowSender,
  pluginsSnapshot,
  serviceOf,
  type HostInitResult,
  type HostResult
} from './ipc/helpers'
import { createBackupHandlers, type BackupImportResult } from './ipc/backup-handlers'
import { createUpdateHandlers } from './ipc/update-handlers'
import { createUtoolsHandlers } from './ipc/utools-handlers'

export type { HostInitResult, BackupImportResult }

// 剪贴板单次读取上限：渲染层逐键全量正则扫描，极端大文本会卡 UI；64K 兼顾大 JSON 匹配
const CLIPBOARD_PEEK_MAX_CHARS = 65_536

/** 宿主事件广播：登记进 broadcast-channels 的通道投递所有存活窗口，其余（含新通道）fail-closed 只发主窗 */
export function broadcast(channel: string, payload: unknown): void {
  if (isAllWindowsBroadcast(channel)) {
    for (const w of allLiveWindows()) w.webContents.send(channel, payload)
    return
  }
  getSearchWindow()?.webContents.send(channel, payload)
}

// 录入期按键捕获：Alt+Space 的 keyDown 被 Windows 系统键通道吞掉，主进程 before-input-event 据带修饰标志的 keyUp 重建后转发录入框
let hotkeyCaptureHandler: HotkeyCaptureHandler | null = null

function attachHotkeyCapture(): void {
  const wc = getSearchWindow()?.webContents
  if (!wc || wc.isDestroyed() || hotkeyCaptureHandler) return
  hotkeyCaptureHandler = createHotkeyCapture((accel) => {
    if (!wc.isDestroyed()) wc.send('hotkey-captured', accel)
  })
  wc.on('before-input-event', hotkeyCaptureHandler)
}

function detachHotkeyCapture(): void {
  const wc = getSearchWindow()?.webContents
  if (wc && !wc.isDestroyed() && hotkeyCaptureHandler) wc.removeListener('before-input-event', hotkeyCaptureHandler)
  hotkeyCaptureHandler = null
}

export function setupIpc(deps: {
  loader: PluginLoader
  settings: SettingsStore
  services: ServiceBag
  apiCenter: ApiCenterService
  nativeApps: NativeAppsService
  clipboardHistory?: ClipboardHistoryService
  background?: BackgroundService
  detached: DetachedWindowManager
  appLog: AppLog
  onHotkeyToggle: () => void
}): void {
  const { loader, settings, services, apiCenter } = deps

  deps.clipboardHistory?.onChanged(() => {
    broadcast('clipboard-history-changed', null)
    getClipboardFlyoutWindow()?.webContents.send('clipboard-history-changed', null)
  })

  const fireCommandHotkey = (pluginId: string, commandId: string): void => {
    showSearchWindow()
    broadcast('command-hotkey', { pluginId, commandId })
    void loader.ensureBackendStarted(pluginId)
  }

  const currentBindings = (): { accel: string; pluginId: string; commandId: string }[] =>
    settings.settings.commandHotkeys.map((h: CommandHotkey) => ({
      accel: h[hotkeyPlatform()],
      pluginId: h.pluginId,
      commandId: h.commandId
    }))

  const hotkeySyncOpts = (): { disabledPluginIds: Set<string> } => ({
    disabledPluginIds: new Set(settings.settings.disabledPlugins)
  })

  syncCommandHotkeys(currentBindings(), settings.settings.hotkey[hotkeyPlatform()], fireCommandHotkey, undefined, hotkeySyncOpts())

  /** 禁用插件 = 停 backend + 关掉它的全部浮窗与独立窗口（防泄漏），设置持久化由调用方负责 */
  async function disablePlugin(id: string): Promise<void> {
    await loader.setEnabled(id, false)
    services.window.float.closeAllForPlugin(id)
    deps.detached.closeForPlugin(id)
  }

  function syncClipboardPanel(s: AppSettings): void {
    const on = !s.disabledPlugins.includes('clipboard') && s.clipboardPanel.position !== 'off'
    deps.clipboardHistory?.setEnabled(on)
    setClipboardFlyoutPosition(on ? s.clipboardPanel.position : 'off')
    if (on && getSearchWindow()?.isVisible()) reanchorClipboardFlyout()
  }

  /** 退出前清理链（app:relaunch 与 update:install 共用），3s 超时兜底防挂死 */
  async function runQuitCleanup(): Promise<void> {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 3000)
      void (async () => {
        try {
          services.window.float.closeAll()
          deps.detached.closeAll()
          await loader.disposeAll()
          await settings.flush()
          await apiCenter.flush()
        } catch (err) {
          console.error('GTools 重启前清理失败：', err)
        } finally {
          clearTimeout(timer)
          resolve()
        }
      })()
    })
  }

  const { exportBackup, importBackup } = createBackupHandlers({
    loader,
    settings,
    services,
    apiCenter,
    detached: deps.detached,
    onHotkeyToggle: deps.onHotkeyToggle,
    fireCommandHotkey,
    currentBindings,
    hotkeySyncOpts,
    disablePlugin,
    syncClipboardPanel,
    broadcast
  })
  const handleUpdate = createUpdateHandlers({ services, broadcast, runQuitCleanup })
  const handleUtools = createUtoolsHandlers(services)

  // 插件能力通道：权限与启用校验在 dispatchApi 内；pluginId 另须绑定 sender（主窗或登记独立窗），防跨插件冒用
  ipcMain.handle('gtools:api', (e, req: { pluginId: string; api: string; payload: unknown[] }): Promise<ApiCallResult> => {
    if (!req || typeof req.pluginId !== 'string' || typeof req.api !== 'string' || !Array.isArray(req.payload)) {
      return Promise.resolve({ ok: false, error: 'BAD_REQUEST', message: '非法调用格式' })
    }
    if (isSearchWindowSender(e)) return dispatchApi(loader.registry, services, req.pluginId, req.api, req.payload)
    const boundPluginId = deps.detached.pluginIdForWebContents(e.sender.id)
    if (boundPluginId === null) return Promise.resolve({ ok: false, error: 'FORBIDDEN_SENDER', message: '非插件宿主窗口' })
    if (boundPluginId !== req.pluginId) return Promise.resolve({ ok: false, error: 'PLUGIN_MISMATCH', message: '窗口与插件不一致' })
    return dispatchApi(loader.registry, services, req.pluginId, req.api, req.payload)
  })

  // 浮窗页面专用通道：只认 float preload 的 sender，按 webContents 定位
  ipcMain.handle(
    'gtools:float',
    (
      e,
      req: {
        op: 'close' | 'event' | 'info' | 'geometry'
        event?: string
        payload?: unknown
        x?: number
        y?: number
        width?: number
        height?: number
      }
    ): { ok: boolean; data?: unknown } => {
      const float = services.window.float
      switch (req?.op) {
        case 'close':
          return { ok: float.closeByWebContents(e.sender.id) }
        case 'event': {
          if (typeof req.event !== 'string' || req.event === '') return { ok: false }
          return { ok: float.emitFromWebContents(e.sender.id, req.event, req.payload ?? null) }
        }
        case 'info': {
          const info = float.infoByWebContents(e.sender.id)
          return info === null ? { ok: false } : { ok: true, data: info }
        }
        case 'geometry':
          return { ok: float.setGeometryByWebContents?.(e.sender.id, req) ?? false }
        default:
          return { ok: false }
      }
    }
  )

  // 宿主自身通道（设置页等宿主 UI 用，非插件能力面）
  ipcMain.handle('gtools:host', async (e, req: { api: string; payload: unknown }): Promise<HostResult> => {
    try {
      const api = req?.api
      const updateResult = handleUpdate(api, e, req?.payload)
      if (updateResult !== null) return await updateResult
      const utoolsResult = handleUtools(api, e, req?.payload)
      if (utoolsResult !== null) return await utoolsResult

      switch (api) {
        case 'screenshot:overlay-event': {
          if (e.sender.id !== services.screenshot.overlayWebContentsId()) return { ok: false, error: '非活跃截图遮罩窗' }
          services.screenshot.handleOverlayEvent(req.payload)
          return { ok: true, data: null }
        }
        case 'app:init': {
          const data: HostInitResult = {
            version: app.getVersion(),
            platform: services.app.platform,
            settings: settings.settings,
            plugins: pluginsSnapshot(loader),
            loadIssues: loader.issues.map((i) => ({ pluginId: i.pluginId, message: `${i.field}: ${i.message}` })),
            externalDetected: loader.externalDetected.map((d) => ({ id: d.manifest.id, name: d.manifest.name }))
          }
          return { ok: true, data }
        }
        case 'settings:set': {
          if (!isSearchWindowSender(e)) return { ok: false, error: '仅主搜索窗口可调用' }
          const p = (req.payload ?? {}) as {
            theme?: ThemeName
            transparency?: Partial<AppSettings['transparency']>
            hotkey?: Partial<AppSettings['hotkey']>
            outlineEnabled?: boolean
            outlineWidth?: number
            outlineColor?: OutlineColor
            outlineCustomColor?: string
            outlineFlowSpeed?: number
            appLogSkin?: AppLogSkin
            appLogoSkin?: AppLogoSkin
            launchAtLogin?: boolean
            clipboardPanel?: Partial<AppSettings['clipboardPanel']>
            background?: Partial<AppSettings['background']>
            hideOnBlur?: boolean
            commandHotkeys?: CommandHotkey[]
          }
          let reboundFrom: string | null = null
          if (p.hotkey) {
            const platform = hotkeyPlatform()
            const newAccel = p.hotkey[platform]
            if (newAccel) {
              const accelChanged = newAccel !== settings.settings.hotkey[platform]
              if (accelChanged) syncCommandHotkeys(currentBindings(), newAccel, fireCommandHotkey, undefined, hotkeySyncOpts())
              const r = rebindHotkey(newAccel, deps.onHotkeyToggle)
              if (!r.ok) {
                if (accelChanged) {
                  syncCommandHotkeys(currentBindings(), settings.settings.hotkey[platform], fireCommandHotkey, undefined, hotkeySyncOpts())
                }
                return { ok: false, error: r.error ?? '快捷键注册失败' }
              }
              if (accelChanged) reboundFrom = settings.settings.hotkey[platform]
            }
          }
          if (typeof p.launchAtLogin === 'boolean') {
            try {
              syncLoginItemWithFingerprint(app, p.launchAtLogin, join(app.getPath('userData'), 'login-item.json'))
            } catch (err) {
              deps.appLog.push('error', 'main', `开机启动设置失败 v${app.getVersion()}：${err instanceof Error ? err.message : String(err)}`)
              if (reboundFrom !== null) {
                rebindHotkey(reboundFrom, deps.onHotkeyToggle)
                syncCommandHotkeys(currentBindings(), reboundFrom, fireCommandHotkey, undefined, hotkeySyncOpts())
              }
              return { ok: false, error: `开机自启设置失败：${err instanceof Error ? err.message : String(err)}` }
            }
          }
          const next = await settings.update(p)
          if (
            p.theme ||
            p.transparency ||
            p.outlineEnabled !== undefined ||
            p.outlineWidth !== undefined ||
            p.outlineColor !== undefined ||
            p.outlineCustomColor !== undefined ||
            p.outlineFlowSpeed !== undefined
          ) {
            applyThemeToWindow(next.theme, next.transparency)
            deps.detached.applyThemeToAll(next.theme, next.transparency, {
              enabled: next.outlineEnabled,
              width: next.outlineWidth,
              color: next.outlineColor,
              customColor: next.outlineCustomColor,
              flowSpeed: next.outlineFlowSpeed
            })
            applyThemeToClipboardFlyout(next.theme, next.transparency)
          }
          if (p.appLogoSkin) {
            applyAppLogoSkin(next.appLogoSkin)
            applyTraySkin(next.appLogoSkin)
          }
          if (typeof p.hideOnBlur === 'boolean') {
            applyHideOnBlur(next.hideOnBlur)
          }
          if (p.clipboardPanel) syncClipboardPanel(next)
          let hotkeyNotice: string | null = null
          if (Array.isArray(p.commandHotkeys)) {
            const platform = hotkeyPlatform()
            hotkeyNotice = describeCommandHotkeySync(
              syncCommandHotkeys(
                next.commandHotkeys.map((h) => ({ accel: h[platform], pluginId: h.pluginId, commandId: h.commandId })),
                next.hotkey[platform],
                fireCommandHotkey,
                undefined,
                hotkeySyncOpts()
              )
            )
          }
          broadcast('settings-changed', next)
          return hotkeyNotice ? { ok: true, data: next, warnings: [hotkeyNotice] } : { ok: true, data: next }
        }
        case 'window:hide':
          if (!isSearchWindowSender(e)) return { ok: false, error: '仅主搜索窗口可调用' }
          hideSearchWindow()
          return { ok: true, data: null }
        case 'window:show':
          if (!isSearchWindowSender(e)) return { ok: false, error: '仅主搜索窗口可调用' }
          showSearchWindow()
          return { ok: true, data: null }
        case 'hotkey:suspend': {
          if (!isSearchWindowSender(e)) return { ok: false, error: '仅主搜索窗口可调用' }
          attachHotkeyCapture()
          const suspended = suspendHotkeys()
          const probe =
            hotkeyPlatform() === 'win32'
              ? armHotkeyProbe('Alt+Space', () => {
                  const wc = getSearchWindow()?.webContents
                  if (wc && !wc.isDestroyed()) wc.send('hotkey-captured', 'Alt+Space')
                })
              : true
          return { ok: true, data: { suspended, probe } }
        }
        case 'hotkey:resume': {
          if (!isSearchWindowSender(e)) return { ok: false, error: '仅主搜索窗口可调用' }
          detachHotkeyCapture()
          disarmHotkeyProbe()
          return { ok: true, data: resumeHotkeys() }
        }
        case 'window:set-resizable': {
          if (!isSearchWindowSender(e)) return { ok: false, error: '仅主搜索窗口可调用' }
          const p = (req.payload ?? {}) as { resizable?: unknown; minWidth?: unknown; minHeight?: unknown }
          if (typeof p.resizable !== 'boolean') return { ok: false, error: 'resizable 必须是布尔值' }
          const mw = typeof p.minWidth === 'number' ? p.minWidth : undefined
          const mh = typeof p.minHeight === 'number' ? p.minHeight : undefined
          const mainWin = getSearchWindow()
          if (p.resizable && mainWin && process.platform === 'win32' && isTransparentWindow(mainWin)) {
            return { ok: false, error: 'win32 透明窗不支持系统拉伸，请使用窗口内自绘手柄' }
          }
          setSearchWindowResizable(p.resizable, mw, mh)
          if (!p.resizable) restoreSearchWindowSize()
          return { ok: true, data: null }
        }
        case 'window:resize-by': {
          if (!isSearchWindowSender(e)) return { ok: false, error: '仅主搜索窗口可调用' }
          const p = (req.payload ?? {}) as { dw?: unknown; dh?: unknown }
          const dw = Number(p.dw)
          const dh = Number(p.dh)
          if (!Number.isFinite(dw) || !Number.isFinite(dh)) return { ok: false, error: 'dw/dh 必须是数字' }
          resizeSearchWindowBy(Math.max(-100, Math.min(100, dw)), Math.max(-100, Math.min(100, dh)))
          return { ok: true, data: null }
        }
        case 'app-log:list': {
          const sinceRaw = (req.payload as { since?: unknown } | null)?.since
          const since = typeof sinceRaw === 'number' && Number.isFinite(sinceRaw) && sinceRaw >= 0 ? Math.floor(sinceRaw) : 0
          return { ok: true, data: deps.appLog.entries(since) }
        }
        case 'app-log:clear': {
          if (!isSearchWindowSender(e)) return { ok: false, error: '仅主搜索窗口可调用' }
          deps.appLog.clear()
          return { ok: true, data: null }
        }
        case 'app-log:push': {
          if (!isSearchWindowSender(e)) return { ok: false, error: '仅主搜索窗口可调用' }
          const p = (req.payload ?? {}) as { level?: unknown; text?: unknown }
          const level = isAppLogLevel(p.level) ? p.level : 'info'
          const text = typeof p.text === 'string' ? p.text : ''
          if (text !== '') deps.appLog.push(level, 'renderer', text)
          return { ok: true, data: null }
        }
        case 'window:detach-plugin': {
          if (!isSearchWindowSender(e)) return { ok: false, error: '仅主搜索窗口可调用' }
          const p = (req.payload ?? {}) as { id?: unknown; query?: unknown }
          if (typeof p.id !== 'string' || p.id === '') return { ok: false, error: '缺少插件 id' }
          const entry = loader.registry.get(p.id)
          if (!entry || !entry.enabled) return { ok: false, error: '插件未启用或不存在' }
          deps.detached.open(p.id, typeof p.query === 'string' ? p.query : '')
          return { ok: true, data: null }
        }
        case 'window:close-detached': {
          const closed = deps.detached.closeByWebContents(e.sender.id)
          return closed ? { ok: true, data: null } : { ok: false, error: '独立窗口不存在' }
        }
        case 'window:set-always-on-top': {
          const v = (req.payload as { value?: unknown } | null)?.value
          if (typeof v !== 'boolean') return { ok: false, error: 'value 必须是布尔值' }
          const done = deps.detached.setAlwaysOnTopFor(e.sender.id, v)
          return done ? { ok: true, data: v } : { ok: false, error: '独立窗口不存在' }
        }
        case 'window:set-height': {
          if (!isSearchWindowSender(e)) return { ok: false, error: '仅主搜索窗口可调用' }
          const h = (req.payload as { height?: unknown } | null)?.height
          if (typeof h !== 'number' || !Number.isFinite(h)) return { ok: false, error: 'height 必须是数字' }
          setSearchWindowHeight(Math.min(720, Math.max(120, Math.round(h))))
          return { ok: true, data: null }
        }
        case 'plugin:enter': {
          const id = (req.payload as { id: string })?.id
          if (!isSearchWindowSender(e)) {
            const owner = deps.detached.pluginIdForWebContents(e.sender.id)
            if (owner === null || id !== owner) return { ok: false, error: '仅插件宿主窗口可调用' }
          }
          if (typeof id === 'string') await loader.ensureBackendStarted(id)
          return { ok: true, data: null }
        }
        case 'plugins:set-enabled': {
          if (!isSearchWindowSender(e)) return { ok: false, error: '仅主搜索窗口可调用' }
          const { id, enabled } = req.payload as { id: string; enabled: boolean }
          if (enabled) {
            const r = await loader.setEnabled(id, true)
            if (!r.ok) return { ok: false, error: r.error ?? '操作失败' }
          } else {
            await disablePlugin(id)
          }
          const disabled = loader.registry.all().filter((e2) => !e2.enabled).map((e2) => e2.manifest.id)
          await settings.update({ disabledPlugins: disabled })
          if (id === 'clipboard') syncClipboardPanel(settings.settings)
          syncCommandHotkeys(currentBindings(), settings.settings.hotkey[hotkeyPlatform()], fireCommandHotkey, undefined, hotkeySyncOpts())
          broadcast('plugin-state-changed', { id, enabled, plugins: pluginsSnapshot(loader) })
          return { ok: true, data: null }
        }
        case 'backup:export':
          if (!isSearchWindowSender(e)) return { ok: false, error: '仅主搜索窗口可调用' }
          return await suspendBlurHide(() => exportBackup())
        case 'backup:import':
          if (!isSearchWindowSender(e)) return { ok: false, error: '仅主搜索窗口可调用' }
          return await suspendBlurHide(() => importBackup())
        case 'api-services:get':
          if (!isSearchWindowSender(e)) return { ok: false, error: '仅主搜索窗口可调用' }
          return { ok: true, data: { services: apiCenter.sanitized(), presets: PROVIDER_PRESETS } }
        case 'api-services:open-console': {
          if (!isSearchWindowSender(e)) return { ok: false, error: '仅主搜索窗口可调用' }
          const type = (req.payload as { type?: unknown } | null)?.type
          const preset = typeof type === 'string' ? getPreset(type as ProviderType) : undefined
          if (!preset || preset.consoleUrl === null) {
            return { ok: false, error: '该服务商类型没有控制台链接' }
          }
          assertHttpUrl(preset.consoleUrl)
          await services.shell.openExternal(preset.consoleUrl)
          return { ok: true, data: null }
        }
        case 'api-services:upsert-provider': {
          if (!isSearchWindowSender(e)) return { ok: false, error: '仅主搜索窗口可调用' }
          const p = (req.payload ?? {}) as ProviderForm & { service?: unknown }
          return { ok: true, data: await apiCenter.upsertProvider(p, serviceOf(p.service)) }
        }
        case 'api-services:remove-provider': {
          if (!isSearchWindowSender(e)) return { ok: false, error: '仅主搜索窗口可调用' }
          const p = (req.payload ?? {}) as { id?: unknown; service?: unknown }
          if (typeof p.id !== 'string' || p.id === '') return { ok: false, error: '缺少服务商 id' }
          return { ok: true, data: await apiCenter.removeProvider(p.id, serviceOf(p.service)) }
        }
        case 'api-services:set-active': {
          if (!isSearchWindowSender(e)) return { ok: false, error: '仅主搜索窗口可调用' }
          const p = (req.payload ?? {}) as { id?: unknown; service?: unknown }
          if (typeof p.id !== 'string') return { ok: false, error: 'id 必须是字符串（空串 = 回退默认）' }
          return { ok: true, data: await apiCenter.setActive(p.id, serviceOf(p.service)) }
        }
        case 'api-services:test': {
          if (!isSearchWindowSender(e)) return { ok: false, error: '仅主搜索窗口可调用' }
          const p = (req.payload ?? {}) as { id?: unknown; draft?: ProviderForm; service?: unknown }
          return {
            ok: true,
            data: await apiCenter.testProvider(
              typeof p.id === 'string' && p.id !== '' ? p.id : undefined,
              p.draft,
              serviceOf(p.service)
            )
          }
        }
        case 'apps:list': {
          const p = (req.payload ?? {}) as { refresh?: unknown }
          return { ok: true, data: await deps.nativeApps.list({ refresh: p.refresh === true }) }
        }
        case 'apps:open': {
          if (!isSearchWindowSender(e)) return { ok: false, error: '仅主搜索窗口可调用' }
          const path = (req.payload as { path?: unknown } | null)?.path
          if (typeof path !== 'string' || path.trim() === '') return { ok: false, error: '缺少应用路径' }
          const isMacApp = path.endsWith('.app')
          const isWinApp = path.toLowerCase().endsWith('.lnk') || path.toLowerCase().endsWith('.exe')
          if (process.platform === 'darwin' && !isMacApp) return { ok: false, error: '缺少 .app 应用路径' }
          if (process.platform === 'win32' && !isWinApp) return { ok: false, error: '缺少 Windows 应用路径 (.lnk / .exe)' }
          const r = await deps.nativeApps.open(path)
          return r.ok ? { ok: true, data: null } : { ok: false, error: r.error ?? '打开失败' }
        }
        case 'apps:pin':
        case 'apps:unpin': {
          if (!isSearchWindowSender(e)) return { ok: false, error: '仅主搜索窗口可调用' }
          const id = (req.payload as { id?: unknown } | null)?.id
          if (typeof id !== 'string' || id === '') return { ok: false, error: '缺少应用 id' }
          const pinned = req.api === 'apps:pin' ? await deps.nativeApps.pin(id) : await deps.nativeApps.unpin(id)
          return { ok: true, data: pinned }
        }
        case 'apps:reorder-pins': {
          if (!isSearchWindowSender(e)) return { ok: false, error: '仅主搜索窗口可调用' }
          const rawIds = (req.payload as { ids?: unknown } | null)?.ids
          if (!Array.isArray(rawIds)) return { ok: false, error: '缺少置顶排序数组' }
          const ids = rawIds.filter((x): x is string => typeof x === 'string' && x !== '')
          return { ok: true, data: await deps.nativeApps.reorderPins(ids) }
        }
        case 'clipboard:peek': {
          if (!isSearchWindowSender(e)) return { ok: false, error: '仅主搜索窗口可调用' }
          if (!settings.settings.clipboardSuggest) return { ok: false, error: '剪贴板推荐已关闭' }
          const text = await services.clipboard.readText()
          return { ok: true, data: text.length > CLIPBOARD_PEEK_MAX_CHARS ? text.slice(0, CLIPBOARD_PEEK_MAX_CHARS) : text }
        }
        case 'clipboard:peek-image': {
          if (!isSearchWindowSender(e)) return { ok: false, error: '仅主搜索窗口可调用' }
          if (!settings.settings.clipboardSuggest) return { ok: false, error: '剪贴板推荐已关闭' }
          return { ok: true, data: await services.clipboard.readImageThumb() }
        }
        case 'clipboard:peek-json': {
          if (!isSearchWindowSender(e)) return { ok: false, error: '仅主搜索窗口可调用' }
          if (!settings.settings.clipboardSuggest) return { ok: false, error: '剪贴板推荐已关闭' }
          return { ok: true, data: peekJsonCandidate(await services.clipboard.readText()) }
        }
        case 'clipboard-history:list': {
          if (!isClipboardPanelSender(e)) return { ok: false, error: '仅主搜索窗口可调用' }
          if (!deps.clipboardHistory) return { ok: false, error: '剪贴板历史服务不可用' }
          return { ok: true, data: deps.clipboardHistory.items() }
        }
        case 'clipboard-history:copy': {
          if (!isClipboardPanelSender(e)) return { ok: false, error: '仅主搜索窗口可调用' }
          if (!deps.clipboardHistory) return { ok: false, error: '剪贴板历史服务不可用' }
          const id = (req.payload as { id?: unknown } | null)?.id
          if (typeof id !== 'string' || id === '') return { ok: false, error: '缺少条目 id' }
          const hit = await deps.clipboardHistory.copy(id)
          return hit ? { ok: true, data: null } : { ok: false, error: '条目不存在' }
        }
        case 'clipboard-history:remove': {
          if (!isClipboardPanelSender(e)) return { ok: false, error: '仅主搜索窗口可调用' }
          if (!deps.clipboardHistory) return { ok: false, error: '剪贴板历史服务不可用' }
          const id = (req.payload as { id?: unknown } | null)?.id
          if (typeof id !== 'string' || id === '') return { ok: false, error: '缺少条目 id' }
          deps.clipboardHistory.remove(id)
          return { ok: true, data: null }
        }
        case 'clipboard-history:clear': {
          if (!isClipboardPanelSender(e)) return { ok: false, error: '仅主搜索窗口可调用' }
          if (!deps.clipboardHistory) return { ok: false, error: '剪贴板历史服务不可用' }
          deps.clipboardHistory.clear()
          return { ok: true, data: null }
        }
        case 'background:choose': {
          if (!isSearchWindowSender(e)) return { ok: false, error: '仅主搜索窗口可调用' }
          const svc = deps.background
          if (!svc) return { ok: false, error: '背景服务不可用' }
          const parent = getSearchWindow()
          const openOpts = {
            title: '选择背景图片',
            filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg'] }],
            properties: ['openFile' as const]
          }
          return await suspendBlurHide(async () => {
            const r = parent ? await electronDialog.showOpenDialog(parent, openOpts) : await electronDialog.showOpenDialog(openOpts)
            if (r.canceled || r.filePaths.length === 0) return { ok: true, data: null }
            const file = await svc.chooseAndStore(r.filePaths[0])
            const next = await settings.update({ background: { file, enabled: true } })
            broadcast('settings-changed', next)
            return { ok: true, data: { file } }
          })
        }
        case 'background:clear': {
          if (!isSearchWindowSender(e)) return { ok: false, error: '仅主搜索窗口可调用' }
          const svc = deps.background
          if (!svc) return { ok: false, error: '背景服务不可用' }
          await svc.clear()
          const next = await settings.update({ background: { enabled: false, file: '' } })
          broadcast('settings-changed', next)
          return { ok: true, data: null }
        }
        case 'background:get': {
          if (!isSearchWindowSender(e)) return { ok: false, error: '仅主搜索窗口可调用' }
          const svc = deps.background
          if (!svc) return { ok: false, error: '背景服务不可用' }
          const b = settings.settings.background
          const dataUrl = b.enabled && b.file !== '' ? await svc.resolveDataUrl(b.file) : null
          return { ok: true, data: { dataUrl, file: b.file, dim: b.dim } }
        }
        case 'app:relaunch': {
          if (!isSearchWindowSender(e)) return { ok: false, error: '仅主搜索窗口可调用' }
          app.relaunch()
          await runQuitCleanup()
          app.exit(0)
          return { ok: true, data: null }
        }
        default:
          return { ok: false, error: `未知宿主 api：${String(api)}` }
      }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })
}
