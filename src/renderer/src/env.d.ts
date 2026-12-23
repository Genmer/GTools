import type { PluginManifest } from '@sdk/manifest'
import type { AppSettings } from '@sdk/settings'
import type { ApiCallError } from '@sdk/api'

export interface HostInitResult {
  version: string
  platform: string
  settings: AppSettings
  plugins: { manifest: PluginManifest; enabled: boolean }[]
  loadIssues: { pluginId: string; message: string }[]
  externalDetected: { id: string; name: string }[]
}

/** 应用内更新下载会话快照（宿主 UI 专用类型，形状对齐主进程 update-downloader） */
export interface UpdateDownloadSnapshot {
  state: 'idle' | 'downloading' | 'downloaded' | 'failed'
  receivedBytes: number
  totalBytes: number | null
  speedBps: number | null
  fileName: string | null
  installerPath: string | null
  error: string | null
  assetNotReady?: boolean
}

export interface GtoolsBridge {
  invoke(
    pluginId: string,
    api: string,
    payload: unknown[]
  ): Promise<{ ok: boolean; data?: unknown; error?: ApiCallError; message?: string }>
  /** warnings 为信封顶层附带的部分生效警告（settings:set 热键注册失败时），仅在非空时存在 */
  host(api: string, payload?: unknown): Promise<{ ok: boolean; data?: unknown; error?: string; warnings?: string[] }>
  on(channel: string, listener: (payload: unknown) => void): (() => void) | undefined
  /** 拖拽取路径：drop 事件里对 File 对象调用（Electron 44 无 File.path） */
  pathForFile(file: File): string
}

declare global {
  interface Window {
    gtools: GtoolsBridge
  }
}

export {}
