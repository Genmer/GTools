import { app, dialog as electronDialog } from 'electron'
import * as nodeFs from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { PluginLoader } from '../../plugin-loader'
import type { AppSettings, SettingsStore } from '../../settings-store'
import type { ServiceBag } from '../dispatch'
import type { ApiCenterService } from '../api-center'
import type { DetachedWindowManager } from '../../detached-window-manager'
import { applyThemeToWindow, getSearchWindow } from '../../window'
import { applyThemeToClipboardFlyout } from '../../clipboard-flyout-window'
import { rebindHotkey, syncCommandHotkeys } from '../../shortcut'
import {
  defaultBackupFileName,
  parseBackup,
  restorePathTokens,
  serializeBackup,
  stringifyBackupChunked,
  tokenizePathValues
} from '../backup'
import { backupRoots, describeCommandHotkeySync, pluginsSnapshot, type HostResult } from './helpers'

export interface BackupImportResult {
  restored: boolean
  warnings: string[]
  restartRecommended: boolean
  /** 导入前当前数据的安全快照路径（回退依据），取消导入时为 null */
  safetyBackupPath: string | null
}

// 与 backup 插件的导入前快照约定一致（<userData>/backups/pre-import-*.gtools，保留 5 份），两条导入路径共用同一目录互相续期
const SAFETY_DIR = 'backups'
const SAFETY_KEEP = 5
const PRE_IMPORT_RE = /^pre-import-\d{8}-\d{6}\.gtools$/

function preImportFileName(now: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0')
  return (
    `pre-import-${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}` +
    `-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}.gtools`
  )
}

/** 导入前快照按文件名时间降序留最近 SAFETY_KEEP 份（≥1 永不删尽）；单份删除失败不阻塞导入（多留一份无害） */
async function prunePreImportFiles(dir: string): Promise<void> {
  let names: string[]
  try {
    names = await nodeFs.readdir(dir)
  } catch {
    return
  }
  const stale = names.filter((n) => PRE_IMPORT_RE.test(n)).sort((a, b) => b.localeCompare(a)).slice(SAFETY_KEEP)
  for (const n of stale) await nodeFs.rm(join(dir, n), { force: true }).catch(() => {})
}

export interface BackupHandlerDeps {
  loader: PluginLoader
  settings: SettingsStore
  services: ServiceBag
  apiCenter: ApiCenterService
  detached: DetachedWindowManager
  onHotkeyToggle: () => void
  fireCommandHotkey: (pluginId: string, commandId: string) => void
  currentBindings: () => { accel: string; pluginId: string; commandId: string }[]
  hotkeySyncOpts: () => { disabledPluginIds: Set<string> }
  disablePlugin: (id: string) => Promise<void>
  syncClipboardPanel: (s: AppSettings) => void
  broadcast: (channel: string, payload: unknown) => void
}

export function createBackupHandlers(deps: BackupHandlerDeps): {
  exportBackup: () => Promise<HostResult<{ path: string | null }>>
  importBackup: () => Promise<HostResult<BackupImportResult>>
} {
  const { loader, settings, services, apiCenter } = deps

  async function exportBackup(): Promise<HostResult<{ path: string | null }>> {
    const pluginStorage = await services.storage.dumpAll()
    const backup = serializeBackup({
      settings: settings.settings,
      pluginStorage,
      platform: process.platform,
      appVersion: services.app.version,
      apiServices: apiCenter.config
    })
    const tokenized = tokenizePathValues(backup, backupRoots())
    const parent = getSearchWindow()
    const saveOpts = {
      title: '导出 GTools 备份',
      defaultPath: defaultBackupFileName(),
      filters: [{ name: 'GTools 备份', extensions: ['gtools', 'json'] }]
    }
    const r = parent ? await electronDialog.showSaveDialog(parent, saveOpts) : await electronDialog.showSaveDialog(saveOpts)
    if (r.canceled || !r.filePath) return { ok: true, data: { path: null } }
    await nodeFs.mkdir(dirname(r.filePath), { recursive: true })
    await nodeFs.writeFile(r.filePath, await stringifyBackupChunked(tokenized), { encoding: 'utf-8' })
    return { ok: true, data: { path: r.filePath } }
  }

  async function importBackup(): Promise<HostResult<BackupImportResult>> {
    const parent = getSearchWindow()
    const openOpts = {
      title: '导入 GTools 备份',
      filters: [{ name: 'GTools 备份', extensions: ['gtools', 'json'] }],
      properties: ['openFile' as const]
    }
    const r = parent ? await electronDialog.showOpenDialog(parent, openOpts) : await electronDialog.showOpenDialog(openOpts)
    if (r.canceled || r.filePaths.length === 0) {
      return { ok: true, data: { restored: false, warnings: [], restartRecommended: false, safetyBackupPath: null } }
    }

    const raw = await nodeFs.readFile(r.filePaths[0], { encoding: 'utf-8' })
    const known = new Set(loader.registry.all().map((e) => e.manifest.id))
    const parsed = parseBackup(raw, { knownPluginIds: known })
    if (!parsed.ok) return { ok: false, error: parsed.error }
    const backup = restorePathTokens(parsed.backup, backupRoots())

    const created = backup.createdAt === '' ? '未知' : backup.createdAt.replace('T', ' ').replace(/(\.\d+)?Z$/, ' UTC')
    const confirmOpts = {
      type: 'warning' as const,
      message: '确认导入备份？将覆盖当前设置和插件数据。',
      detail: [
        `备份创建：${created}`,
        `来源：${backup.sourcePlatform} · v${backup.appVersion}`,
        `将恢复 ${Object.keys(backup.pluginStorage).length} 个插件的数据`,
        `导入前会先把当前数据快照到 ${SAFETY_DIR}/ 目录，可据此回退`
      ].join('\n'),
      buttons: ['导入', '取消'],
      defaultId: 0,
      cancelId: 1
    }
    const confirmed = parent
      ? await electronDialog.showMessageBox(parent, confirmOpts)
      : await electronDialog.showMessageBox(confirmOpts)
    if (confirmed.response !== 0) {
      return { ok: true, data: { restored: false, warnings: [], restartRecommended: false, safetyBackupPath: null } }
    }

    let safetyBackupPath: string
    try {
      const pluginStorage = await services.storage.dumpAll()
      const snapshot = serializeBackup({
        settings: settings.settings,
        pluginStorage,
        platform: process.platform,
        appVersion: services.app.version,
        apiServices: apiCenter.config
      })
      const safetyDir = join(app.getPath('userData'), SAFETY_DIR)
      await nodeFs.mkdir(safetyDir, { recursive: true })
      safetyBackupPath = join(safetyDir, preImportFileName(new Date()))
      await nodeFs.writeFile(safetyBackupPath, await stringifyBackupChunked(tokenizePathValues(snapshot, backupRoots())), {
        encoding: 'utf-8'
      })
      await prunePreImportFiles(safetyDir)
    } catch (err) {
      return { ok: false, error: `导入前快照失败，已中止导入：${err instanceof Error ? err.message : String(err)}` }
    }

    // 先校验/换绑全局热键（失败则在改动任何磁盘数据前中止，避免半恢复状态）
    const prevDisabled = new Set(settings.settings.disabledPlugins)
    const nextDisabled = Array.isArray(backup.settings.disabledPlugins) ? backup.settings.disabledPlugins : []
    const platform = process.platform === 'darwin' ? 'darwin' : 'win32'
    const prevHotkey = settings.settings.hotkey[platform]
    const rawTargetHotkey = backup.settings.hotkey?.[platform]
    const targetHotkey = typeof rawTargetHotkey === 'string' && rawTargetHotkey !== '' ? rawTargetHotkey : prevHotkey
    let commandSkipped: string | null = null
    if (targetHotkey !== prevHotkey) {
      commandSkipped = describeCommandHotkeySync(
        syncCommandHotkeys(deps.currentBindings(), targetHotkey, deps.fireCommandHotkey, undefined, deps.hotkeySyncOpts())
      )
      const rr = rebindHotkey(targetHotkey, deps.onHotkeyToggle)
      if (!rr.ok) {
        syncCommandHotkeys(deps.currentBindings(), prevHotkey, deps.fireCommandHotkey, undefined, deps.hotkeySyncOpts())
        return { ok: false, error: rr.error ?? '导入的快捷键注册失败，导入已中止，当前数据未改动' }
      }
    }
    const nextSettings = await settings.update({
      theme: backup.settings.theme,
      transparency: backup.settings.transparency,
      outlineEnabled: backup.settings.outlineEnabled,
      outlineWidth: backup.settings.outlineWidth,
      outlineColor: backup.settings.outlineColor,
      outlineCustomColor: backup.settings.outlineCustomColor,
      outlineFlowSpeed: backup.settings.outlineFlowSpeed,
      appLogSkin: backup.settings.appLogSkin,
      appLogoSkin: backup.settings.appLogoSkin,
      hotkey: backup.settings.hotkey,
      disabledPlugins: nextDisabled
    })
    for (const id of known) {
      const shouldEnable = !nextDisabled.includes(id)
      const wasEnabled = !prevDisabled.has(id)
      if (shouldEnable && !wasEnabled) await loader.setEnabled(id, true)
      else if (!shouldEnable && wasEnabled) await deps.disablePlugin(id)
    }
    deps.syncClipboardPanel(nextSettings)

    const warnings = [...parsed.warnings]
    if (commandSkipped) warnings.push(commandSkipped)

    // 常驻 backend 重载信令：先 stop 再 replaceAll，完成后重新 init+start 读取导入态
    const reloadIds: string[] = []
    for (const e of loader.registry.all()) {
      if (!e.backendStarted || e.backend === null || backup.pluginStorage[e.manifest.id] === undefined) continue
      if (await loader.suspendBackend(e.manifest.id)) reloadIds.push(e.manifest.id)
    }
    try {
      for (const [pid, kv] of Object.entries(backup.pluginStorage)) {
        await services.storage.replaceAll(pid, kv)
      }
    } finally {
      for (const id of reloadIds) await loader.ensureBackendStarted(id).catch(() => {})
    }

    if (backup.apiServices !== undefined) {
      await apiCenter.replaceAll(backup.apiServices)
    }

    applyThemeToWindow(nextSettings.theme, nextSettings.transparency)
    deps.detached.applyThemeToAll(nextSettings.theme, nextSettings.transparency, {
      enabled: nextSettings.outlineEnabled,
      width: nextSettings.outlineWidth,
      color: nextSettings.outlineColor,
      customColor: nextSettings.outlineCustomColor,
      flowSpeed: nextSettings.outlineFlowSpeed
    })
    applyThemeToClipboardFlyout(nextSettings.theme, nextSettings.transparency)
    deps.broadcast('settings-changed', nextSettings)
    deps.broadcast('plugin-state-changed', { plugins: pluginsSnapshot(loader) })
    return { ok: true, data: { restored: true, warnings, restartRecommended: true, safetyBackupPath } }
  }

  return { exportBackup, importBackup }
}
