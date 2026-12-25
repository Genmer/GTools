// 最近打开记录的纯逻辑（从 App.vue 抽出供单测）：旧数据归一、同键去重顶置、截断与最近行装配
import { DEMO_APPS, DEMO_RECENT_COUNT, type RecentTile } from './app-grid'
import type { PluginManifest } from '@sdk/manifest'

export type RecentRecord =
  | { kind: 'plugin'; pluginId: string; commandId?: string; at: number }
  | { kind: 'app'; appId: string; at: number }

export const RECENT_MAX = 9

/** 去重键：插件按 pluginId+commandId（缺省 _main），应用按 appId */
export function recentKey(r: RecentRecord): string {
  return r.kind === 'app' ? `a:${r.appId}` : `p:${r.pluginId}:${r.commandId ?? '_main'}`
}

/** localStorage 原文 → 记录列表：坏 JSON/非数组返回 []，单条脏数据跳过；旧数据无 kind 按插件解读 */
export function parseRecentRecords(raw: string | null): RecentRecord[] {
  let arr: unknown
  try {
    arr = JSON.parse(raw ?? '[]')
  } catch {
    return []
  }
  if (!Array.isArray(arr)) return []
  const atOf = (e: Record<string, unknown>): number => (typeof e.at === 'number' ? e.at : 0)
  return arr
    .map((x): RecentRecord | null => {
      if (typeof x !== 'object' || x === null) return null
      const e = x as Record<string, unknown>
      if (e.kind === 'app') {
        return typeof e.appId === 'string' && e.appId !== '' ? { kind: 'app', appId: e.appId, at: atOf(e) } : null
      }
      return typeof e.pluginId === 'string' && e.pluginId !== ''
        ? {
            kind: 'plugin',
            pluginId: e.pluginId,
            commandId: typeof e.commandId === 'string' ? e.commandId : undefined,
            at: atOf(e)
          }
        : null
    })
    .filter((x): x is RecentRecord => x !== null)
}

/** 打开一次：同键旧记录移除、新记录顶到最前（时间由调用方注入保持纯函数），截断 RECENT_MAX */
export function pushRecent(records: readonly RecentRecord[], next: RecentRecord): RecentRecord[] {
  const key = recentKey(next)
  return [next, ...records.filter((r) => recentKey(r) !== key)].slice(0, RECENT_MAX)
}

/** 置顶列表解析：基于记录解析并按 recentKey 保序去重 */
export function parsePinnedRecents(raw: string | null): RecentRecord[] {
  const parsed = parseRecentRecords(raw)
  const seen = new Set<string>()
  const out: RecentRecord[] = []
  for (const r of parsed) {
    const key = recentKey(r)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(r)
  }
  return out
}

/** 切换最近打开置顶：已置顶则移除，未置顶则追加到末尾 */
export function togglePinnedRecent(pinned: readonly RecentRecord[], target: RecentRecord): RecentRecord[] {
  const key = recentKey(target)
  if (pinned.some((r) => recentKey(r) === key)) {
    return pinned.filter((r) => recentKey(r) !== key)
  }
  return [...pinned, target]
}

/** 置顶最近打开拖拽重排：按 recentKey 把 fromKey 移到 toKey 原位置，返回新数组 */
export function reorderPinnedRecents(
  pinned: readonly RecentRecord[],
  fromKey: string,
  toKey: string
): RecentRecord[] {
  if (fromKey === toKey) return [...pinned]
  const fromIdx = pinned.findIndex((r) => recentKey(r) === fromKey)
  const toIdx = pinned.findIndex((r) => recentKey(r) === toKey)
  if (fromIdx === -1 || toIdx === -1) return [...pinned]
  const next = [...pinned]
  const [moved] = next.splice(fromIdx, 1)
  next.splice(toIdx, 0, moved)
  return next
}

/** appsMode 最近行装配：已置顶项按置顶序前置，再按时间追加近期记录；应用须仍在列表、插件须启用；demo 态补示例行 */
export function buildRecentTiles(
  records: readonly RecentRecord[],
  opts: {
    manifests: PluginManifest[]
    apps: { id: string; name: string; icon?: string }[]
    pinned?: readonly RecentRecord[]
    demo?: boolean
  }
): RecentTile[] {
  const out: RecentTile[] = []
  const seen = new Set<string>()
  const pushApp = (appId: string, pinned = false): void => {
    const a = opts.apps.find((x) => x.id === appId)
    if (!a) return // 已卸载的应用不再出现
    const key = `a:${a.id}`
    if (seen.has(key)) return
    out.push({ key, kind: 'app', title: a.name, icon: a.icon, appId: a.id, pinned })
    seen.add(key)
  }
  const pushPlugin = (pluginId: string, commandId: string | undefined, pinned = false): void => {
    const m = opts.manifests.find((x) => x.id === pluginId)
    if (!m) return
    const key = `p:${pluginId}:${commandId ?? '_main'}`
    if (seen.has(key)) return
    const cmd = (m.commands ?? []).find((c) => c.id === commandId)
    out.push({
      key,
      kind: 'plugin',
      title: cmd ? cmd.title : m.name,
      icon: m.icon,
      pluginId,
      commandId,
      pinned
    })
    seen.add(key)
  }
  for (const r of opts.pinned ?? []) {
    if (r.kind === 'app') pushApp(r.appId, true)
    else pushPlugin(r.pluginId, r.commandId, true)
  }
  const pinnedCount = out.length
  for (const r of records) {
    if (r.kind === 'app') pushApp(r.appId, false)
    else pushPlugin(r.pluginId, r.commandId, false)
  }
  // demo 态补示例最近行（真实记录排在其前）
  if (opts.demo) for (let i = 0; i < Math.min(DEMO_RECENT_COUNT, DEMO_APPS.length); i++) pushApp(DEMO_APPS[i].id, false)
  return out.slice(0, Math.max(RECENT_MAX, pinnedCount))
}

/** 近期使用加权：返回 entry 关联键（pluginId:commandId / app:appId）到分值偏移（-50..-10，不越过 matcher 500 档差） */
export function recentBoostMap(records: readonly RecentRecord[]): Map<string, number> {
  const map = new Map<string, number>()
  for (let i = 0; i < records.length; i++) {
    const r = records[i]
    const key = r.kind === 'app' ? `app:${r.appId}` : `plugin:${r.pluginId}:${r.commandId ?? '_main'}`
    if (!map.has(key)) map.set(key, -Math.max(10, 50 - i * 5))
  }
  return map
}
