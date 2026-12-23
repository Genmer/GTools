import { app } from 'electron'
import { homedir } from 'node:os'
import { sep as pathSep } from 'node:path'
import type { ApiServiceId } from '@sdk/api'
import type { PluginManifest } from '@sdk/manifest'
import type { PluginLoader } from '../../plugin-loader'
import { getSearchWindow } from '../../window'
import { isClipboardFlyoutSender } from '../../clipboard-flyout-window'
import type { CommandHotkeySyncResult } from '../../shortcut'

export interface HostInitResult {
  version: string
  platform: string
  settings: import('../../settings-store').AppSettings
  plugins: { manifest: PluginManifest; enabled: boolean }[]
  loadIssues: { pluginId: string; message: string }[]
  externalDetected: { id: string; name: string }[]
}

// warnings 只在非空时附带：旧消费方按字段存在性判断，空数组也会被误判为「有警告」
export type HostResult<T = unknown> = { ok: true; data: T; warnings?: string[] } | { ok: false; error: string }

export function pluginsSnapshot(loader: PluginLoader): { manifest: PluginManifest; enabled: boolean }[] {
  return loader.registry.all().map((e) => ({ manifest: e.manifest, enabled: e.enabled }))
}

/** 热键设置按平台各存一份，注册只认当前系统那一份 */
export function hotkeyPlatform(): 'darwin' | 'win32' {
  return process.platform === 'darwin' ? 'darwin' : 'win32'
}

/** sync 结果拼用户可读提示；skipped/failed 的 reason 自带语义（让位/禁用/占用），全绿返回 null */
export function describeCommandHotkeySync(r: CommandHotkeySyncResult): string | null {
  const parts = [
    ...r.failed.map((f) => `${f.accel}（${f.pluginId}/${f.commandId}）${f.reason}`),
    ...r.skipped.map((s) => `${s.accel}（${s.pluginId}/${s.commandId}）${s.reason}`)
  ]
  return parts.length > 0 ? `部分指令热键未生效：${parts.join('；')}` : null
}

/** 仅主搜索窗口可调用的宿主通道守卫（防其它子窗口/插件页反向操控主窗）；主窗不存在时一律拒绝 */
export function isSearchWindowSender(e: { sender: { id: number } }): boolean {
  return getSearchWindow()?.webContents.id === e.sender.id
}

/** 剪贴板四通道复合守卫：主窗或剪贴板飞窗（data-wintx 同源、无键盘能力）放行，陌生 id 仍拒 */
export function isClipboardPanelSender(e: { sender: { id: number } }): boolean {
  return isSearchWindowSender(e) || isClipboardFlyoutSender(e)
}

/** api-services 通道的品类载荷：缺省/坏值回 'translate'（既有渲染层零改动兼容） */
export function serviceOf(v: unknown): ApiServiceId {
  return v === 'ai' ? 'ai' : 'translate'
}

export function backupRoots(): { userData: string; home: string; caseInsensitive: boolean; sep: string } {
  return {
    userData: app.getPath('userData'),
    home: homedir(),
    caseInsensitive: process.platform !== 'linux',
    sep: pathSep
  }
}
