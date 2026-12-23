// Sync-Ready 备忘录纯逻辑：固定 schemaVersion + 实体 updatedAt + deletedAt 墓碑，便于后续跨端 LWW 合并

export const MEMX_STORAGE_KEY = 'memx:v1'
export const MEMX_PREFS_KEY = 'memx:prefs:v1'
export const MEMX_SCHEMA_VERSION = 1 as const
export const DEFAULT_FOLDER_ID = 'default'
export const DEFAULT_FOLDER_NAME = '默认备忘'
export const TITLE_MAX = 120
export const SUMMARY_TITLE_MAX = 22
export const CONTENT_MAX = 20_000
export const FOLDER_NAME_MAX = 40

export type MemxView = 'all' | 'pinned' | 'favorite' | 'folder'
export type MemxDisplayMode = 'grid' | 'list' | 'columns'
export type MemxBrowseMode = 'flat' | 'folder'

export interface MemxPrefs {
  displayMode: MemxDisplayMode
  browseMode: MemxBrowseMode
}

export function normalizeMemxPrefs(raw: unknown): MemxPrefs {
  let displayMode: MemxDisplayMode = 'list'
  let browseMode: MemxBrowseMode = 'flat'
  if (typeof raw === 'object' && raw !== null) {
    const obj = raw as Record<string, unknown>
    if (obj.displayMode === 'grid' || obj.displayMode === 'list' || obj.displayMode === 'columns') {
      displayMode = obj.displayMode
    }
    if (obj.browseMode === 'flat' || obj.browseMode === 'folder') {
      browseMode = obj.browseMode
    }
  }
  return { displayMode, browseMode }
}

export interface MemxFolder {
  id: string
  name: string
  createdAt: number
  updatedAt: number
  deletedAt?: number | null
}

export interface MemxMemo {
  id: string
  title: string
  content: string
  folderId: string
  pinned: boolean
  favorite: boolean
  createdAt: number
  updatedAt: number
  deletedAt?: number | null
}

export interface MemxState {
  schemaVersion: 1
  updatedAt: number
  folders: MemxFolder[]
  memos: MemxMemo[]
}

function genId(prefix: string, now: number): string {
  const uuid = globalThis.crypto?.randomUUID?.()
  if (uuid) return `${prefix}-${uuid}`
  return `${prefix}-${now.toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function validTs(v: unknown, fallback = 0): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : fallback
}

function validDeletedAt(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null
}

function defaultFolder(now = 0): MemxFolder {
  return { id: DEFAULT_FOLDER_ID, name: DEFAULT_FOLDER_NAME, createdAt: now, updatedAt: now, deletedAt: null }
}

export function emptyMemxState(now = 0): MemxState {
  return {
    schemaVersion: MEMX_SCHEMA_VERSION,
    updatedAt: now,
    folders: [defaultFolder(now)],
    memos: []
  }
}

export function activeFolders(state: MemxState): MemxFolder[] {
  return [...state.folders]
    .filter((f) => f.deletedAt == null)
    .sort((a, b) => {
      if (a.id === DEFAULT_FOLDER_ID) return -1
      if (b.id === DEFAULT_FOLDER_ID) return 1
      return a.createdAt - b.createdAt || a.name.localeCompare(b.name, 'zh-CN')
    })
}

export function sortMemos(memos: readonly MemxMemo[]): MemxMemo[] {
  return [...memos].sort(
    (a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  )
}

export function activeMemos(state: MemxState): MemxMemo[] {
  return sortMemos(state.memos.filter((m) => m.deletedAt == null))
}

/** 防御性归一化：坏记录丢弃、按 id 去重，确保保留 default 锚点分组 */
export function normalizeMemxState(raw: unknown): MemxState {
  if (typeof raw !== 'object' || raw === null) return emptyMemxState()
  const obj = raw as Record<string, unknown>
  const folders: MemxFolder[] = []
  const seenFolders = new Set<string>()
  if (Array.isArray(obj.folders)) {
    for (const item of obj.folders) {
      if (typeof item !== 'object' || item === null) continue
      const f = item as Record<string, unknown>
      if (typeof f.id !== 'string' || f.id === '' || seenFolders.has(f.id)) continue
      if (typeof f.name !== 'string') continue
      const name = f.name.trim().slice(0, FOLDER_NAME_MAX)
      if (name === '') continue
      seenFolders.add(f.id)
      const createdAt = validTs(f.createdAt)
      folders.push({
        id: f.id,
        name: f.id === DEFAULT_FOLDER_ID ? name : name,
        createdAt,
        updatedAt: validTs(f.updatedAt, createdAt),
        deletedAt: f.id === DEFAULT_FOLDER_ID ? null : validDeletedAt(f.deletedAt)
      })
    }
  }
  if (!seenFolders.has(DEFAULT_FOLDER_ID)) {
    folders.unshift(defaultFolder(0))
  }

  const activeFolderIds = new Set(folders.filter((f) => f.deletedAt == null).map((f) => f.id))
  const memos: MemxMemo[] = []
  const seenMemos = new Set<string>()
  if (Array.isArray(obj.memos)) {
    for (const item of obj.memos) {
      if (typeof item !== 'object' || item === null) continue
      const m = item as Record<string, unknown>
      if (typeof m.id !== 'string' || m.id === '' || seenMemos.has(m.id)) continue
      seenMemos.add(m.id)
      const createdAt = validTs(m.createdAt)
      const deletedAt = validDeletedAt(m.deletedAt)
      const rawFolderId = typeof m.folderId === 'string' && m.folderId !== '' ? m.folderId : DEFAULT_FOLDER_ID
      const folderId = deletedAt == null && !activeFolderIds.has(rawFolderId) ? DEFAULT_FOLDER_ID : rawFolderId
      memos.push({
        id: m.id,
        title: typeof m.title === 'string' ? m.title.slice(0, TITLE_MAX) : '',
        content: typeof m.content === 'string' ? m.content.slice(0, CONTENT_MAX) : '',
        folderId,
        pinned: m.pinned === true,
        favorite: m.favorite === true,
        createdAt,
        updatedAt: validTs(m.updatedAt, createdAt),
        deletedAt
      })
    }
  }

  return {
    schemaVersion: MEMX_SCHEMA_VERSION,
    updatedAt: validTs(obj.updatedAt),
    folders,
    memos: sortMemos(memos)
  }
}

export function folderNameOf(state: MemxState, folderId: string): string {
  return state.folders.find((f) => f.id === folderId && f.deletedAt == null)?.name ?? DEFAULT_FOLDER_NAME
}

const TRAILING_PUNCT_RE = /[。！？!?;；，,、：:]+$/
const BREAK_PUNCT_RE = /[。！？!?;；：:，,、—–\-|·]/
const DIVIDER_LINE_RE = /^\s*[-=*_]{3,}\s*$/

/** 轻量本地摘要：取首条有效行，清洗 Markdown 前缀/包裹符号后按标点或词边界精炼截断 */
export function summarizeMemoTitle(content: string, maxLen = SUMMARY_TITLE_MAX): string {
  const firstLine = content.split(/\r?\n/).find((l) => {
    const t = l.trim()
    return t !== '' && !DIVIDER_LINE_RE.test(t)
  })
  if (!firstLine) return '未命名备忘'

  const cleaned = firstLine
    .trim()
    .replace(/^#+\s*/, '')
    .replace(/^>+\s*/, '')
    .replace(/^(?:[-*+]\s+\[[ xX]\]\s+|[-*+]\s+|\d+[.)、]\s*)/, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/(\*\*|__|~~)(.*?)\1/g, '$2')
    .replace(/\s+/g, ' ')
    .trim()

  if (cleaned === '') return '未命名备忘'
  if (cleaned.length <= maxLen) {
    const stripped = cleaned.replace(TRAILING_PUNCT_RE, '').trim()
    return stripped !== '' ? stripped : cleaned
  }

  for (let i = Math.min(maxLen, cleaned.length - 1); i >= 6; i--) {
    if (BREAK_PUNCT_RE.test(cleaned[i])) {
      const part = cleaned.slice(0, i).replace(TRAILING_PUNCT_RE, '').trim()
      if (part !== '') return part
    }
  }

  let cut = maxLen
  if (/[A-Za-z0-9]/.test(cleaned[maxLen - 1] ?? '') && /[A-Za-z0-9]/.test(cleaned[maxLen] ?? '')) {
    const lastSpace = cleaned.slice(0, maxLen).lastIndexOf(' ')
    if (lastSpace >= Math.floor(maxLen * 0.6)) cut = lastSpace
  }
  const head = cleaned.slice(0, cut).replace(TRAILING_PUNCT_RE, '').trim()
  return `${head !== '' ? head : cleaned.slice(0, cut)}…`
}

export function hasCustomTitle(memo: Pick<MemxMemo, 'title'>): boolean {
  return memo.title.trim() !== ''
}

export function memoDisplayTitle(memo: Pick<MemxMemo, 'title' | 'content'>): string {
  const t = memo.title.trim()
  if (t !== '') return t
  return summarizeMemoTitle(memo.content)
}

export function filterMemos(
  state: MemxState,
  opts: { view: MemxView; folderId?: string; query?: string }
): MemxMemo[] {
  let list = activeMemos(state)
  if (opts.view === 'pinned') list = list.filter((m) => m.pinned)
  else if (opts.view === 'favorite') list = list.filter((m) => m.favorite)
  else if (opts.view === 'folder' && opts.folderId) list = list.filter((m) => m.folderId === opts.folderId)

  const q = (opts.query ?? '').trim().toLowerCase()
  if (q === '') return list
  const names = new Map(state.folders.filter((f) => f.deletedAt == null).map((f) => [f.id, f.name.toLowerCase()]))
  return list.filter(
    (m) =>
      m.title.toLowerCase().includes(q) ||
      summarizeMemoTitle(m.content).toLowerCase().includes(q) ||
      m.content.toLowerCase().includes(q) ||
      (names.get(m.folderId) ?? '').includes(q)
  )
}

export function folderCounts(state: MemxState): {
  all: number
  pinned: number
  favorite: number
  byFolder: Record<string, number>
} {
  const byFolder: Record<string, number> = {}
  let all = 0
  let pinned = 0
  let favorite = 0
  for (const m of state.memos) {
    if (m.deletedAt != null) continue
    all++
    if (m.pinned) pinned++
    if (m.favorite) favorite++
    byFolder[m.folderId] = (byFolder[m.folderId] ?? 0) + 1
  }
  return { all, pinned, favorite, byFolder }
}

export interface MemxFolderSummary {
  count: number
  pinnedCount: number
  latestAt: number
  preview: string
}

/** 汇总每个活跃分组的备忘数量、置顶数、最近更新时间与最新一条预览标题 */
export function folderSummaries(state: MemxState): Record<string, MemxFolderSummary> {
  const out: Record<string, MemxFolderSummary> = {}
  const latestMap = new Map<string, MemxMemo>()
  for (const f of state.folders) {
    if (f.deletedAt != null) continue
    out[f.id] = { count: 0, pinnedCount: 0, latestAt: f.updatedAt, preview: '' }
  }
  for (const m of activeMemos(state)) {
    const s = out[m.folderId]
    if (!s) continue
    s.count++
    if (m.pinned) s.pinnedCount++
    const prevLatest = latestMap.get(m.folderId)
    if (!prevLatest || m.updatedAt > prevLatest.updatedAt) {
      latestMap.set(m.folderId, m)
    }
  }
  for (const [fid, memo] of latestMap) {
    const s = out[fid]
    if (!s) continue
    s.latestAt = Math.max(s.latestAt, memo.updatedAt)
    s.preview = memoDisplayTitle(memo)
  }
  return out
}

export function createFolder(
  state: MemxState,
  rawName: string,
  now: number,
  id?: string
): { state: MemxState; folder: MemxFolder | null } {
  const name = rawName.trim().slice(0, FOLDER_NAME_MAX)
  if (name === '') return { state, folder: null }
  const existing = state.folders.find((f) => f.deletedAt == null && f.name === name)
  if (existing) return { state, folder: null }
  const folder: MemxFolder = {
    id: id ?? genId('fld', now),
    name,
    createdAt: now,
    updatedAt: now,
    deletedAt: null
  }
  return {
    state: { ...state, updatedAt: Math.max(state.updatedAt, now), folders: [...state.folders, folder] },
    folder
  }
}

export function renameFolder(state: MemxState, folderId: string, rawName: string, now: number): MemxState {
  const name = rawName.trim().slice(0, FOLDER_NAME_MAX)
  if (name === '') return state
  const target = state.folders.find((f) => f.id === folderId && f.deletedAt == null)
  if (!target || target.name === name) return state
  if (state.folders.some((f) => f.id !== folderId && f.deletedAt == null && f.name === name)) return state
  return {
    ...state,
    updatedAt: Math.max(state.updatedAt, now),
    folders: state.folders.map((f) => (f.id === folderId ? { ...f, name, updatedAt: now } : f))
  }
}

/** 软删分组并把其下活跃备忘录迁回默认分组（禁止删除 default） */
export function deleteFolder(state: MemxState, folderId: string, now: number): MemxState {
  if (folderId === DEFAULT_FOLDER_ID) return state
  const target = state.folders.find((f) => f.id === folderId && f.deletedAt == null)
  if (!target) return state
  return {
    ...state,
    updatedAt: Math.max(state.updatedAt, now),
    folders: state.folders.map((f) => (f.id === folderId ? { ...f, updatedAt: now, deletedAt: now } : f)),
    memos: sortMemos(
      state.memos.map((m) =>
        m.deletedAt == null && m.folderId === folderId ? { ...m, folderId: DEFAULT_FOLDER_ID, updatedAt: now } : m
      )
    )
  }
}

export function createMemo(
  state: MemxState,
  opts: { title?: string; content?: string; folderId?: string },
  now: number,
  id?: string
): { state: MemxState; memo: MemxMemo } {
  const targetFolder =
    opts.folderId && state.folders.some((f) => f.id === opts.folderId && f.deletedAt == null)
      ? opts.folderId
      : DEFAULT_FOLDER_ID
  const memo: MemxMemo = {
    id: id ?? genId('mx', now),
    title: (opts.title ?? '').slice(0, TITLE_MAX),
    content: (opts.content ?? '').slice(0, CONTENT_MAX),
    folderId: targetFolder,
    pinned: false,
    favorite: false,
    createdAt: now,
    updatedAt: now,
    deletedAt: null
  }
  return {
    state: { ...state, updatedAt: Math.max(state.updatedAt, now), memos: sortMemos([memo, ...state.memos]) },
    memo
  }
}

export function updateMemo(
  state: MemxState,
  id: string,
  patch: { title?: string; content?: string; folderId?: string },
  now: number
): MemxState {
  let changed = false
  const validFolder = (fid: string): boolean => state.folders.some((f) => f.id === fid && f.deletedAt == null)
  const memos = state.memos.map((m) => {
    if (m.id !== id || m.deletedAt != null) return m
    const title = patch.title !== undefined ? patch.title.slice(0, TITLE_MAX) : m.title
    const content = patch.content !== undefined ? patch.content.slice(0, CONTENT_MAX) : m.content
    const folderId = patch.folderId !== undefined && validFolder(patch.folderId) ? patch.folderId : m.folderId
    if (title === m.title && content === m.content && folderId === m.folderId) return m
    changed = true
    return { ...m, title, content, folderId, updatedAt: now }
  })
  if (!changed) return state
  return { ...state, updatedAt: Math.max(state.updatedAt, now), memos: sortMemos(memos) }
}

export function toggleMemoPin(state: MemxState, id: string, now: number): MemxState {
  let changed = false
  const memos = state.memos.map((m) => {
    if (m.id !== id || m.deletedAt != null) return m
    changed = true
    return { ...m, pinned: !m.pinned, updatedAt: now }
  })
  if (!changed) return state
  return { ...state, updatedAt: Math.max(state.updatedAt, now), memos: sortMemos(memos) }
}

export function toggleMemoFavorite(state: MemxState, id: string, now: number): MemxState {
  let changed = false
  const memos = state.memos.map((m) => {
    if (m.id !== id || m.deletedAt != null) return m
    changed = true
    return { ...m, favorite: !m.favorite, updatedAt: now }
  })
  if (!changed) return state
  return { ...state, updatedAt: Math.max(state.updatedAt, now), memos: sortMemos(memos) }
}

export function deleteMemo(state: MemxState, id: string, now: number): MemxState {
  let changed = false
  const memos = state.memos.map((m) => {
    if (m.id !== id || m.deletedAt != null) return m
    changed = true
    return { ...m, deletedAt: now, updatedAt: now }
  })
  if (!changed) return state
  return { ...state, updatedAt: Math.max(state.updatedAt, now), memos: sortMemos(memos) }
}

function mergeEntities<T extends { id: string; updatedAt: number }>(local: readonly T[], remote: readonly T[]): T[] {
  const map = new Map<string, T>()
  for (const item of local) map.set(item.id, item)
  for (const item of remote) {
    const cur = map.get(item.id)
    if (!cur || item.updatedAt > cur.updatedAt) map.set(item.id, item)
  }
  return Array.from(map.values())
}

/** 面向跨端同步的实体级 LWW 合并：同 id 取 updatedAt 更大者，支持 deletedAt 墓碑传播 */
export function mergeMemxStates(local: MemxState, remote: MemxState): MemxState {
  const folders = mergeEntities(local.folders, remote.folders)
  if (!folders.some((f) => f.id === DEFAULT_FOLDER_ID)) {
    folders.unshift(defaultFolder(0))
  }
  const activeFolderIds = new Set(folders.filter((f) => f.deletedAt == null).map((f) => f.id))
  const memos = mergeEntities(local.memos, remote.memos).map((m) =>
    m.deletedAt == null && !activeFolderIds.has(m.folderId) ? { ...m, folderId: DEFAULT_FOLDER_ID } : m
  )
  return {
    schemaVersion: MEMX_SCHEMA_VERSION,
    updatedAt: Math.max(local.updatedAt, remote.updatedAt),
    folders,
    memos: sortMemos(memos)
  }
}

export function demoMemxState(): MemxState {
  const base = 1790000000000
  return {
    schemaVersion: MEMX_SCHEMA_VERSION,
    updatedAt: base + 3600_000,
    folders: [
      { id: DEFAULT_FOLDER_ID, name: DEFAULT_FOLDER_NAME, createdAt: base, updatedAt: base, deletedAt: null },
      { id: 'fld-work', name: '工作记录', createdAt: base + 1000, updatedAt: base + 1000, deletedAt: null },
      { id: 'fld-idea', name: '灵感速记', createdAt: base + 2000, updatedAt: base + 2000, deletedAt: null }
    ],
    memos: sortMemos([
      {
        id: 'demo-1',
        title: '本周待办与重点',
        content: '1. 完成 memx 手绘风备忘录插件\n2. 整理多插件同步数据结构规范\n3. 周五前提交周报',
        folderId: 'fld-work',
        pinned: true,
        favorite: true,
        createdAt: base + 10_000,
        updatedAt: base + 3600_000,
        deletedAt: null
      },
      {
        id: 'demo-2',
        title: '同步设计原则',
        content: '每条记录带 UUID、updatedAt 与 deletedAt 墓碑，后续接入云端或 GitLite 时可直接做实体级 LWW 合并。',
        folderId: 'fld-idea',
        pinned: false,
        favorite: true,
        createdAt: base + 20_000,
        updatedAt: base + 2400_000,
        deletedAt: null
      },
      {
        id: 'demo-3',
        title: '周末采购清单',
        content: '- 咖啡豆\n- 牛奶\n- 燕麦片\n- 便签纸',
        folderId: DEFAULT_FOLDER_ID,
        pinned: false,
        favorite: false,
        createdAt: base + 30_000,
        updatedAt: base + 1200_000,
        deletedAt: null
      }
    ])
  }
}
