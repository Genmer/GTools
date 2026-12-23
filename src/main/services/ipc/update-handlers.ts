import { app, dialog as electronDialog, shell } from 'electron'
import { spawn } from 'node:child_process'
import * as nodeFs from 'node:fs/promises'
import { join } from 'node:path'
import type { ServiceBag } from '../dispatch'
import { getSearchWindow, showSearchWindow, suspendBlurHide } from '../../window'
import { createUpdater, RELEASE_PREFIX } from '../updater'
import { createUpdateDownloader, type UpdateDownloaderFs } from '../update-downloader'
import { isSearchWindowSender, type HostResult } from './helpers'

export interface UpdateHandlerDeps {
  services: ServiceBag
  broadcast: (channel: string, payload: unknown) => void
  runQuitCleanup: () => Promise<void>
}

export function createUpdateHandlers(deps: UpdateHandlerDeps): (
  api: string,
  e: { sender: { id: number } },
  payload: unknown
) => Promise<HostResult> | null {
  const { services } = deps

  const updater = createUpdater({
    fetch: services.net.fetch,
    version: services.app.version,
    platform: services.app.platform,
    arch: services.app.arch
  })

  const updateCacheDir = join(app.getPath('userData'), 'update-cache')
  let lastCheckDownloadUrl: string | null = null
  let installInFlight = false
  const downloaderFs: UpdateDownloaderFs = {
    mkdir: async (dir, opts) => {
      await nodeFs.mkdir(dir, opts)
    },
    readdir: (dir) => nodeFs.readdir(dir),
    rm: (path, opts) => nodeFs.rm(path, opts),
    rename: (from, to) => nodeFs.rename(from, to),
    stat: (path) => nodeFs.stat(path).then((s) => ({ mtimeMs: s.mtimeMs })),
    createSink: async (path) => {
      const fh = await nodeFs.open(path, 'w')
      let position = 0
      return {
        write: async (chunk) => {
          await fh.write(chunk, 0, chunk.byteLength, position)
          position += chunk.byteLength
        },
        close: () => fh.close()
      }
    }
  }
  const downloader = createUpdateDownloader({
    fetchStream: services.net.fetchStream,
    fs: downloaderFs,
    dir: updateCacheDir,
    platform: services.app.platform,
    onProgress: (snap) => {
      deps.broadcast('update-download-progress', snap)
      if (snap.state === 'downloaded') {
        void promptUpdateWhenDownloaded().catch((err) => console.error('GTools 更新提示失败：', err))
      }
    }
  })

  async function openInstallerAndQuit(installerPath: string): Promise<{ ok: true } | { ok: false; error: string }> {
    if (installInFlight) return { ok: false, error: '安装正在进行' }
    installInFlight = true
    try {
      const openError = await shell.openPath(installerPath)
      if (openError !== '') return { ok: false, error: `安装包打开失败：${openError}` }
      await deps.runQuitCleanup()
      app.exit(0)
      return { ok: true }
    } finally {
      installInFlight = false
    }
  }

  async function promptUpdateWhenDownloaded(): Promise<void> {
    if (services.app.platform !== 'darwin') return
    const snap = downloader.status()
    if (snap.state !== 'downloaded' || snap.installerPath === null) return
    const version = /^GTools-(\d+(?:\.\d+)*)\.dmg$/i.exec(snap.fileName ?? '')?.[1]
    const options = {
      type: 'info' as const,
      message: version ? `GTools v${version} 已下载完成` : '新版本安装包已下载完成',
      detail: '立即更新会退出 GTools 并打开安装包，请把 GTools 拖进「应用程序」完成替换。',
      buttons: ['立即更新', '稍后'],
      defaultId: 0,
      cancelId: 1
    }
    const parent = getSearchWindow()
    if (parent !== null && !parent.isVisible()) showSearchWindow()
    const { response } = await (parent
      ? suspendBlurHide(() => electronDialog.showMessageBox(parent, options))
      : electronDialog.showMessageBox(options))
    if (response !== 0) return
    const r = await openInstallerAndQuit(snap.installerPath)
    if (!r.ok) await electronDialog.showMessageBox({ type: 'error', message: r.error, buttons: ['好'] })
  }

  return (api, e, payload) => {
    switch (api) {
      case 'update:check':
        return updater.check().then((r) => {
          if (r.ok) lastCheckDownloadUrl = r.data.downloadUrl
          return r
        })
      case 'update:download':
        if (!isSearchWindowSender(e)) return Promise.resolve({ ok: false, error: '仅主搜索窗口可调用' })
        if (lastCheckDownloadUrl === null) return Promise.resolve({ ok: false, error: '请先检查更新' })
        if (!lastCheckDownloadUrl.startsWith(RELEASE_PREFIX)) {
          return Promise.resolve({ ok: false, error: '更新链接不在本仓库白名单内' })
        }
        return downloader.start(lastCheckDownloadUrl)
      case 'update:cancel':
        if (!isSearchWindowSender(e)) return Promise.resolve({ ok: false, error: '仅主搜索窗口可调用' })
        return Promise.resolve({ ok: true, data: downloader.cancel() })
      case 'update:download-status':
        return Promise.resolve({ ok: true, data: downloader.status() })
      case 'update:install':
        return (async () => {
          if (!isSearchWindowSender(e)) return { ok: false, error: '仅主搜索窗口可调用' }
          if (installInFlight) return { ok: false, error: '安装正在进行' }
          const snap = downloader.status()
          if (snap.state !== 'downloaded' || snap.installerPath === null) {
            return { ok: false, error: '安装包尚未下载完成' }
          }
          if (services.app.platform === 'win32') {
            installInFlight = true
            try {
              let child: ReturnType<typeof spawn>
              try {
                child = spawn(snap.installerPath, [], { detached: true, stdio: 'ignore', windowsHide: true })
              } catch (err) {
                return { ok: false, error: `安装器拉起失败：${err instanceof Error ? err.message : String(err)}` }
              }
              child.unref()
              const spawned = await new Promise<boolean>((res) => {
                child.once('spawn', () => res(true))
                child.once('error', () => res(false))
              })
              if (!spawned) return { ok: false, error: '安装器拉起失败' }
              await deps.runQuitCleanup()
              app.exit(0)
              return { ok: true, data: null }
            } finally {
              installInFlight = false
            }
          }
          const opened = await openInstallerAndQuit(snap.installerPath)
          return opened.ok ? { ok: true, data: null } : opened
        })()
      case 'update:open':
        return (async () => {
          if (!isSearchWindowSender(e)) return { ok: false, error: '仅主搜索窗口可调用' }
          const target = (payload as { target?: unknown } | null)?.target
          if (target !== 'repo' && target !== 'release' && target !== 'download') {
            return { ok: false, error: 'target 必须是 repo/release/download' }
          }
          const r = updater.open(target)
          if (!r.ok) return { ok: false, error: r.error }
          await services.shell.openExternal(r.url)
          return { ok: true, data: null }
        })()
      default:
        return null
    }
  }
}
