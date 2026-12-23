import { app } from 'electron'
import * as nodeFs from 'node:fs/promises'
import { join } from 'node:path'
import type { ServiceBag } from '../dispatch'
import { hideSearchWindow } from '../../window'
import { createPluginServer, scanUtoolsPlugins, type UtoolsPluginServer } from '../utools-compat'
import { isSearchWindowSender, type HostResult } from './helpers'

interface UtoolsOwnerRef {
  readonly id: number
  once(ev: string, cb: () => void): unknown
  removeListener(ev: string, cb: () => void): unknown
}

export function createUtoolsHandlers(services: ServiceBag): (
  api: string,
  e: { sender: UtoolsOwnerRef },
  payload: unknown
) => Promise<HostResult> | null {
  const utoolsPluginsDir = (): string => join(app.getPath('userData'), 'utools-plugins')
  let utoolsServerPromise: Promise<UtoolsPluginServer> | null = null
  let utoolsOwner: UtoolsOwnerRef | null = null

  const stopUtoolsServer = async (): Promise<void> => {
    const p = utoolsServerPromise
    utoolsServerPromise = null
    if (!p) return
    try {
      await (await p).close()
    } catch {
      // 创建半途失败：无资源可清理
    }
  }

  const utoolsOwnerDestroyed = (): void => {
    void stopUtoolsServer()
    utoolsOwner = null
  }

  const watchUtoolsOwner = (sender: UtoolsOwnerRef): void => {
    if (utoolsOwner === sender) return
    utoolsOwner?.removeListener('destroyed', utoolsOwnerDestroyed)
    utoolsOwner = sender
    sender.once('destroyed', utoolsOwnerDestroyed)
  }

  return (api, e, payload) => {
    switch (api) {
      case 'utools:list':
        return scanUtoolsPlugins(utoolsPluginsDir(), nodeFs).then((data) => ({ ok: true, data }))
      case 'utools:serve':
        return (async () => {
          if (!isSearchWindowSender(e)) return { ok: false, error: '仅主搜索窗口可调用' }
          const id = (payload as { id?: unknown } | null)?.id
          if (typeof id !== 'string' || id === '') return { ok: false, error: '缺少插件 id' }
          const entries = await scanUtoolsPlugins(utoolsPluginsDir(), nodeFs)
          const found = entries.find((e2) => e2.id === id && e2.manifest !== undefined)
          if (!found?.manifest) return { ok: false, error: 'uTools 插件不存在或清单无效' }
          utoolsServerPromise ??= createPluginServer({ rootDir: utoolsPluginsDir(), fsLike: nodeFs }).catch((err) => {
            utoolsServerPromise = null
            throw err
          })
          const server = await utoolsServerPromise
          server.setPlugins(Object.fromEntries(entries.filter((e2) => e2.manifest).map((e2) => [e2.id, e2.manifest!.main])))
          watchUtoolsOwner(e.sender)
          return { ok: true, data: { url: server.url(id) } }
        })()
      case 'utools:stop':
        return (async () => {
          if (!isSearchWindowSender(e)) return { ok: false, error: '仅主搜索窗口可调用' }
          await stopUtoolsServer()
          return { ok: true, data: null }
        })()
      case 'utools:api':
        return (async () => {
          if (!isSearchWindowSender(e)) return { ok: false, error: '仅主搜索窗口可调用' }
          const p = (payload ?? {}) as { action?: unknown; payload?: unknown }
          const inner = (p.payload ?? {}) as { text?: unknown; body?: unknown }
          switch (p.action) {
            case 'copyText':
              if (typeof inner.text !== 'string') return { ok: false, error: 'text 必须是字符串' }
              await services.clipboard.writeText(inner.text)
              return { ok: true, data: null }
            case 'notify':
              if (typeof inner.body !== 'string') return { ok: false, error: 'body 必须是字符串' }
              await services.notification.show('UTools 插件', inner.body)
              return { ok: true, data: null }
            case 'hideMainWindow':
              hideSearchWindow()
              return { ok: true, data: null }
            default:
              return { ok: false, error: `未知 utools api：${String(p.action)}` }
          }
        })()
      default:
        return null
    }
  }
}
