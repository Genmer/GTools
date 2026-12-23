<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { PluginContext } from '@sdk/api'
import {
  DEFAULT_FOLDER_ID,
  MEMX_PREFS_KEY,
  MEMX_STORAGE_KEY,
  activeFolders,
  createFolder,
  createMemo,
  deleteFolder,
  deleteMemo,
  demoMemxState,
  emptyMemxState,
  filterMemos,
  folderCounts,
  folderNameOf,
  folderSummaries,
  hasCustomTitle,
  memoDisplayTitle,
  normalizeMemxPrefs,
  normalizeMemxState,
  renameFolder,
  summarizeMemoTitle,
  toggleMemoFavorite,
  toggleMemoPin,
  updateMemo,
  type MemxBrowseMode,
  type MemxDisplayMode,
  type MemxMemo,
  type MemxState,
  type MemxView
} from './logic/store'

const props = defineProps<{
  ctx: PluginContext
  query: string
  initialCommand?: string | null
  initialText?: string
}>()

const state = ref<MemxState>(emptyMemxState())
const demoMode = ref(false)
const loaded = ref(false)
const activeView = ref<MemxView>('all')
const activeFolderId = ref<string>(DEFAULT_FOLDER_ID)
const displayMode = ref<MemxDisplayMode>('list')
const browseMode = ref<MemxBrowseMode>('flat')
const insideFolderId = ref<string | null>(null)
const folderSubFilter = ref<'all' | 'pinned' | 'favorite'>('all')

// 顶部快速录入（紧贴启动器输入框）
const quickTitle = ref('')
const quickText = ref('')
const quickInputRef = ref<HTMLTextAreaElement | null>(null)
const colBodyRef = ref<HTMLTextAreaElement | null>(null)
const statusTip = ref('')

// 分组新建 / 重命名行内态
const addingFolder = ref(false)
const newFolderName = ref('')
let newFolderInputEl: HTMLInputElement | null = null
const renamingFolderId = ref<string | null>(null)
const renameText = ref('')
let renameInputEl: HTMLInputElement | null = null

// 卡片行内改标题
const editingTitleId = ref<string | null>(null)
const inlineTitleText = ref('')
let inlineTitleInputEl: HTMLInputElement | null = null

// 卡片原地展开编辑
const expandedId = ref<string | null>(null)
const draftTitle = ref('')
const draftContent = ref('')
const confirmDeleteId = ref<string | null>(null)

let saveTimer: number | null = null
let tipTimer: number | null = null
let confirmTimer: number | null = null
let dirty = false

const folders = computed(() => activeFolders(state.value))
const counts = computed(() => folderCounts(state.value))
const summaries = computed(() => folderSummaries(state.value))
const showFolderRoot = computed(
  () =>
    browseMode.value === 'folder' &&
    displayMode.value !== 'columns' &&
    insideFolderId.value === null &&
    folderSubFilter.value === 'all' &&
    props.query.trim() === ''
)
const currentFolder = computed(() =>
  insideFolderId.value ? folders.value.find((f) => f.id === insideFolderId.value) ?? null : null
)
const currentFolderCounts = computed(() => {
  const fid = insideFolderId.value
  if (!fid) return { all: 0, pinned: 0, favorite: 0 }
  let all = 0
  let pinned = 0
  let favorite = 0
  for (const m of state.value.memos) {
    if (m.deletedAt != null || m.folderId !== fid) continue
    all++
    if (m.pinned) pinned++
    if (m.favorite) favorite++
  }
  return { all, pinned, favorite }
})
const list = computed(() => {
  if (browseMode.value === 'folder' && displayMode.value !== 'columns') {
    if (insideFolderId.value !== null) {
      const base = filterMemos(state.value, {
        view: 'folder',
        folderId: insideFolderId.value,
        query: props.query
      })
      if (folderSubFilter.value === 'pinned') return base.filter((m) => m.pinned)
      if (folderSubFilter.value === 'favorite') return base.filter((m) => m.favorite)
      return base
    }
    return filterMemos(state.value, { view: folderSubFilter.value, query: props.query })
  }
  return filterMemos(state.value, {
    view: activeView.value,
    folderId: activeView.value === 'folder' ? activeFolderId.value : undefined,
    query: props.query
  })
})
const expandedMemo = computed(() =>
  expandedId.value ? state.value.memos.find((m) => m.id === expandedId.value && m.deletedAt == null) ?? null : null
)
const activeViewLabel = computed(() => {
  if (activeView.value === 'all') return '全部备忘'
  if (activeView.value === 'pinned') return '置顶'
  if (activeView.value === 'favorite') return '收藏'
  return folderNameOf(state.value, activeFolderId.value)
})

function setNewFolderRef(el: unknown): void {
  newFolderInputEl = el instanceof HTMLInputElement ? el : null
}

function setRenameFolderRef(el: unknown): void {
  renameInputEl = el instanceof HTMLInputElement ? el : null
}

function syncColumnSelection(items: MemxMemo[]): void {
  if (expandedId.value && items.some((m) => m.id === expandedId.value)) return
  const first = items[0] ?? null
  if (first) {
    expandedId.value = first.id
    draftTitle.value = first.title
    draftContent.value = first.content
  } else {
    expandedId.value = null
    draftTitle.value = ''
    draftContent.value = ''
  }
}

function savePrefs(): void {
  if (demoMode.value) return
  void props.ctx.host.storage
    .set(MEMX_PREFS_KEY, { displayMode: displayMode.value, browseMode: browseMode.value })
    .catch(() => {})
}

function setDisplayMode(mode: MemxDisplayMode): void {
  if (displayMode.value === mode) return
  if (dirty) void persistNow()
  displayMode.value = mode
  confirmDeleteId.value = null
  editingTitleId.value = null
  if (mode === 'columns') syncColumnSelection(list.value)
  else expandedId.value = null
  savePrefs()
}

function setBrowseMode(mode: MemxBrowseMode): void {
  if (browseMode.value === mode) return
  if (dirty) void persistNow()
  browseMode.value = mode
  confirmDeleteId.value = null
  editingTitleId.value = null
  insideFolderId.value = null
  folderSubFilter.value = 'all'
  if (mode === 'folder') {
    if (displayMode.value === 'columns') {
      if (activeView.value !== 'folder') {
        activeView.value = 'folder'
        activeFolderId.value = DEFAULT_FOLDER_ID
      }
    } else {
      expandedId.value = null
    }
  } else {
    activeView.value = 'all'
    if (displayMode.value !== 'columns') expandedId.value = null
  }
  savePrefs()
}

function enterFolder(folderId: string): void {
  if (dirty) void persistNow()
  insideFolderId.value = folderId
  folderSubFilter.value = 'all'
  expandedId.value = null
  confirmDeleteId.value = null
  editingTitleId.value = null
  void nextTick(() => quickInputRef.value?.focus())
}

function leaveFolder(): void {
  if (dirty) void persistNow()
  insideFolderId.value = null
  folderSubFilter.value = 'all'
  expandedId.value = null
  confirmDeleteId.value = null
  editingTitleId.value = null
}

function selectColumnMemo(m: MemxMemo): void {
  if (expandedId.value === m.id) return
  if (dirty) void persistNow()
  expandedId.value = m.id
  draftTitle.value = m.title
  draftContent.value = m.content
  confirmDeleteId.value = null
}

function createBlankMemoInColumns(): void {
  if (dirty) void persistNow()
  const folderId = activeView.value === 'folder' ? activeFolderId.value : DEFAULT_FOLDER_ID
  const { state: next, memo } = createMemo(state.value, { title: '', content: '', folderId }, Date.now())
  state.value = next
  if (activeView.value === 'pinned' || activeView.value === 'favorite') {
    activeView.value = 'all'
  }
  expandedId.value = memo.id
  draftTitle.value = ''
  draftContent.value = ''
  confirmDeleteId.value = null
  void persistNow()
  void nextTick(() => colBodyRef.value?.focus())
}

function flashTip(msg: string): void {
  statusTip.value = msg
  if (tipTimer !== null) clearTimeout(tipTimer)
  tipTimer = window.setTimeout(() => {
    statusTip.value = ''
  }, 1600)
}

function previewOf(m: MemxMemo): string {
  const body = m.content.trim()
  if (body !== '') return body
  return '（无正文，点击补充）'
}

function shouldShowPreview(m: MemxMemo): boolean {
  const body = m.content.trim()
  if (body === '') return !hasCustomTitle(m)
  if (!hasCustomTitle(m) && body.replace(/[。！？!?;；，,、：:]+$/, '').trim() === memoDisplayTitle(m)) {
    return false
  }
  return true
}

function setInlineTitleRef(el: unknown): void {
  inlineTitleInputEl = el instanceof HTMLInputElement ? el : null
}

function fmtTime(ts: number): string {
  if (!ts) return ''
  const d = new Date(ts)
  const now = new Date()
  const p = (n: number): string => String(n).padStart(2, '0')
  const sameDay =
    d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()
  if (sameDay) return `${p(d.getHours())}:${p(d.getMinutes())}`
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

async function persistNow(): Promise<void> {
  if (saveTimer !== null) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
  if (!loaded.value || demoMode.value) return
  if (expandedMemo.value && dirty) {
    state.value = updateMemo(
      state.value,
      expandedMemo.value.id,
      { title: draftTitle.value, content: draftContent.value },
      Date.now()
    )
    dirty = false
  }
  try {
    await props.ctx.host.storage.set(MEMX_STORAGE_KEY, state.value)
  } catch {
    flashTip('保存失败')
  }
}

function scheduleSave(): void {
  dirty = true
  if (expandedMemo.value) {
    state.value = updateMemo(
      state.value,
      expandedMemo.value.id,
      { title: draftTitle.value, content: draftContent.value },
      Date.now()
    )
  }
  if (demoMode.value) return
  if (saveTimer !== null) clearTimeout(saveTimer)
  saveTimer = window.setTimeout(() => {
    saveTimer = null
    void persistNow()
  }, 300)
}

function selectView(view: MemxView, folderId?: string): void {
  if (dirty) void persistNow()
  activeView.value = view
  if (folderId) activeFolderId.value = folderId
  if (expandedId.value && !list.value.some((m) => m.id === expandedId.value)) {
    expandedId.value = null
  }
  confirmDeleteId.value = null
}

function toggleExpand(m: MemxMemo): void {
  if (dirty) void persistNow()
  if (expandedId.value === m.id) {
    expandedId.value = null
    return
  }
  expandedId.value = m.id
  draftTitle.value = m.title
  draftContent.value = m.content
  confirmDeleteId.value = null
}

function saveQuickMemo(): void {
  const title = quickTitle.value.trim()
  const content = quickText.value.trim()
  if (title === '' && content === '') return
  const folderId =
    browseMode.value === 'folder' && displayMode.value !== 'columns'
      ? (insideFolderId.value ?? DEFAULT_FOLDER_ID)
      : activeView.value === 'folder'
        ? activeFolderId.value
        : DEFAULT_FOLDER_ID
  const { state: next } = createMemo(state.value, { title, content, folderId }, Date.now())
  state.value = next
  quickTitle.value = ''
  quickText.value = ''
  if (browseMode.value === 'folder' && displayMode.value !== 'columns') {
    if (folderSubFilter.value === 'pinned' || folderSubFilter.value === 'favorite') {
      folderSubFilter.value = 'all'
    }
  } else if (activeView.value === 'pinned' || activeView.value === 'favorite') {
    activeView.value = 'all'
  }
  void persistNow()
  flashTip('已记下')
  void nextTick(() => quickInputRef.value?.focus())
}

function onQuickTitleKeydown(e: KeyboardEvent): void {
  if (e.isComposing) return
  if (e.key === 'Enter') {
    e.preventDefault()
    if (quickText.value.trim() !== '') saveQuickMemo()
    else quickInputRef.value?.focus()
  }
}

function startInlineTitle(m: MemxMemo): void {
  editingTitleId.value = m.id
  inlineTitleText.value = m.title
  void nextTick(() => {
    inlineTitleInputEl?.focus()
    inlineTitleInputEl?.select()
  })
}

function commitInlineTitle(id: string): void {
  if (editingTitleId.value !== id) return
  const nextTitle = inlineTitleText.value.trim()
  editingTitleId.value = null
  inlineTitleText.value = ''
  state.value = updateMemo(state.value, id, { title: nextTitle }, Date.now())
  void persistNow()
}

function cancelInlineTitle(): void {
  editingTitleId.value = null
  inlineTitleText.value = ''
}

function resetDraftTitleToAuto(): void {
  draftTitle.value = ''
  scheduleSave()
  void persistNow()
}

function onQuickKeydown(e: KeyboardEvent): void {
  if (e.isComposing) return
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault()
    saveQuickMemo()
  }
}

function onChangeFolder(id: string, folderId: string): void {
  state.value = updateMemo(state.value, id, { folderId }, Date.now())
  void persistNow()
}

function onTogglePin(id: string): void {
  state.value = toggleMemoPin(state.value, id, Date.now())
  void persistNow()
}

function onToggleFavorite(id: string): void {
  state.value = toggleMemoFavorite(state.value, id, Date.now())
  void persistNow()
}

async function onCopy(m: MemxMemo): Promise<void> {
  const text = m.title.trim() ? `${m.title.trim()}\n${m.content}` : m.content
  try {
    await props.ctx.host.clipboard.writeText(text)
    flashTip('已复制')
  } catch {
    flashTip('复制失败')
  }
}

function onDeleteMemo(id: string): void {
  if (confirmDeleteId.value !== id) {
    confirmDeleteId.value = id
    if (confirmTimer !== null) clearTimeout(confirmTimer)
    confirmTimer = window.setTimeout(() => {
      confirmDeleteId.value = null
    }, 2400)
    return
  }
  confirmDeleteId.value = null
  state.value = deleteMemo(state.value, id, Date.now())
  if (expandedId.value === id) expandedId.value = null
  void persistNow()
}

function openAddFolder(): void {
  addingFolder.value = true
  newFolderName.value = ''
  void nextTick(() => newFolderInputEl?.focus())
}

function commitAddFolder(): void {
  const name = newFolderName.value.trim()
  addingFolder.value = false
  newFolderName.value = ''
  if (!name) return
  const { state: next, folder } = createFolder(state.value, name, Date.now())
  if (!folder) {
    flashTip('分组已存在')
    return
  }
  state.value = next
  if (!(browseMode.value === 'folder' && displayMode.value !== 'columns')) {
    activeView.value = 'folder'
    activeFolderId.value = folder.id
  }
  void persistNow()
}

function startRenameFolder(id: string, name: string): void {
  if (id === DEFAULT_FOLDER_ID) return
  renamingFolderId.value = id
  renameText.value = name
  void nextTick(() => renameInputEl?.focus())
}

function commitRenameFolder(): void {
  const id = renamingFolderId.value
  const name = renameText.value.trim()
  renamingFolderId.value = null
  renameText.value = ''
  if (!id || !name) return
  state.value = renameFolder(state.value, id, name, Date.now())
  void persistNow()
}

function onDeleteFolder(id: string): void {
  state.value = deleteFolder(state.value, id, Date.now())
  if (insideFolderId.value === id) {
    insideFolderId.value = null
    folderSubFilter.value = 'all'
  }
  if (activeView.value === 'folder' && activeFolderId.value === id) {
    activeView.value = 'all'
    activeFolderId.value = DEFAULT_FOLDER_ID
  }
  void persistNow()
  flashTip('分组已删，内容移回默认')
}

function onFlushDrafts(ev: Event): void {
  const detail = (ev as CustomEvent<{ track?: (p: Promise<unknown>) => void }>).detail
  detail?.track?.(persistNow())
}

watch(
  () => list.value,
  (items) => {
    if (displayMode.value === 'columns') {
      syncColumnSelection(items)
    } else if (expandedId.value && !items.some((m) => m.id === expandedId.value)) {
      expandedId.value = null
    }
  }
)

onMounted(async () => {
  window.addEventListener('gtools:flush-drafts', onFlushDrafts)
  const hash = globalThis.location?.hash ?? ''
  if (hash.includes('demo=1')) {
    demoMode.value = true
    state.value = demoMemxState()
  } else {
    try {
      const [rawState, rawPrefs] = await Promise.all([
        props.ctx.host.storage.get(MEMX_STORAGE_KEY),
        props.ctx.host.storage.get(MEMX_PREFS_KEY)
      ])
      state.value = normalizeMemxState(rawState)
      const prefs = normalizeMemxPrefs(rawPrefs)
      displayMode.value = prefs.displayMode
      browseMode.value = prefs.browseMode
    } catch {
      state.value = emptyMemxState()
    }
  }
  loaded.value = true

  if (displayMode.value === 'columns') {
    syncColumnSelection(list.value)
  }
  if (props.initialText && props.initialText.trim() !== '') {
    quickText.value = props.initialText.trim()
  }
  void nextTick(() => {
    if (displayMode.value === 'columns') colBodyRef.value?.focus()
    else quickInputRef.value?.focus()
  })
})

onBeforeUnmount(() => {
  window.removeEventListener('gtools:flush-drafts', onFlushDrafts)
  if (tipTimer !== null) clearTimeout(tipTimer)
  if (confirmTimer !== null) clearTimeout(confirmTimer)
  if (dirty || saveTimer !== null) void persistNow()
})
</script>

<template>
  <div class="memx" data-hold-focus>
    <div class="chip-bar">
      <template v-if="displayMode !== 'columns' && browseMode === 'folder'">
        <template v-if="currentFolder">
          <button class="chip crumb-back" @click="leaveFolder">
            <span>← 所有分组</span>
          </button>
          <span class="crumb-sep" aria-hidden="true">/</span>
          <input
            v-if="renamingFolderId === currentFolder.id"
            :ref="setRenameFolderRef"
            v-model="renameText"
            class="folder-inline-input"
            maxlength="40"
            @keydown.enter="commitRenameFolder"
            @keydown.esc.stop="renamingFolderId = null"
            @blur="commitRenameFolder"
          />
          <span
            v-else
            class="crumb-current"
            :title="currentFolder.id === DEFAULT_FOLDER_ID ? currentFolder.name : `${currentFolder.name}（双击重命名）`"
            @dblclick.stop="startRenameFolder(currentFolder.id, currentFolder.name)"
          >
            {{ currentFolder.name }}
          </span>
          <span class="sep" aria-hidden="true"></span>
          <button class="chip" :class="{ active: folderSubFilter === 'all' }" @click="folderSubFilter = 'all'">
            <span>全部</span>
            <span class="cnt">{{ currentFolderCounts.all }}</span>
          </button>
          <button class="chip" :class="{ active: folderSubFilter === 'pinned' }" @click="folderSubFilter = 'pinned'">
            <span>置顶</span>
            <span class="cnt">{{ currentFolderCounts.pinned }}</span>
          </button>
          <button class="chip fav" :class="{ active: folderSubFilter === 'favorite' }" @click="folderSubFilter = 'favorite'">
            <span>收藏</span>
            <span class="cnt">{{ currentFolderCounts.favorite }}</span>
          </button>
        </template>
        <template v-else>
          <button class="chip" :class="{ active: folderSubFilter === 'all' }" @click="folderSubFilter = 'all'">
            <span>所有分组</span>
            <span class="cnt">{{ folders.length }}</span>
          </button>
          <button class="chip" :class="{ active: folderSubFilter === 'pinned' }" @click="folderSubFilter = 'pinned'">
            <svg class="ico" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M9 4h6l-1 6 3 3H7l3-3-1-6zM12 13v7" />
            </svg>
            <span>置顶</span>
            <span class="cnt">{{ counts.pinned }}</span>
          </button>
          <button class="chip fav" :class="{ active: folderSubFilter === 'favorite' }" @click="folderSubFilter = 'favorite'">
            <svg class="ico" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M12 3.5l2.6 5.3 5.9.8-4.2 4.1 1 5.8L12 16.7l-5.3 2.8 1-5.8-4.2-4.1 5.9-.8z" />
            </svg>
            <span>收藏</span>
            <span class="cnt">{{ counts.favorite }}</span>
          </button>
          <input
            v-if="addingFolder"
            :ref="setNewFolderRef"
            v-model="newFolderName"
            class="folder-inline-input"
            placeholder="新分组…"
            maxlength="40"
            @keydown.enter="commitAddFolder"
            @keydown.esc.stop="addingFolder = false"
            @blur="commitAddFolder"
          />
          <button v-else class="chip add-chip" title="新建分组" @click="openAddFolder">+ 分组</button>
        </template>
      </template>

      <template v-else-if="displayMode !== 'columns'">
        <button class="chip" :class="{ active: activeView === 'all' }" @click="selectView('all')">
          <span>全部</span>
          <span class="cnt">{{ counts.all }}</span>
        </button>
        <button class="chip" :class="{ active: activeView === 'pinned' }" @click="selectView('pinned')">
          <svg class="ico" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M9 4h6l-1 6 3 3H7l3-3-1-6zM12 13v7" />
          </svg>
          <span>置顶</span>
          <span class="cnt">{{ counts.pinned }}</span>
        </button>
        <button class="chip fav" :class="{ active: activeView === 'favorite' }" @click="selectView('favorite')">
          <svg class="ico" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M12 3.5l2.6 5.3 5.9.8-4.2 4.1 1 5.8L12 16.7l-5.3 2.8 1-5.8-4.2-4.1 5.9-.8z" />
          </svg>
          <span>收藏</span>
          <span class="cnt">{{ counts.favorite }}</span>
        </button>

        <span class="sep" aria-hidden="true"></span>

        <template v-for="f in folders" :key="f.id">
          <input
            v-if="renamingFolderId === f.id"
            :ref="setRenameFolderRef"
            v-model="renameText"
            class="folder-inline-input"
            maxlength="40"
            @keydown.enter="commitRenameFolder"
            @keydown.esc.stop="renamingFolderId = null"
            @blur="commitRenameFolder"
          />
          <span
            v-else
            class="chip folder-chip"
            :class="{ active: activeView === 'folder' && activeFolderId === f.id }"
            :title="f.id === DEFAULT_FOLDER_ID ? f.name : `${f.name}（双击重命名）`"
            @click="selectView('folder', f.id)"
            @dblclick.stop="startRenameFolder(f.id, f.name)"
          >
            <span>{{ f.name }}</span>
            <span class="cnt">{{ counts.byFolder[f.id] ?? 0 }}</span>
            <button
              v-if="f.id !== DEFAULT_FOLDER_ID"
              class="chip-x"
              title="删除分组（内容移回默认）"
              @click.stop="onDeleteFolder(f.id)"
            >
              ×
            </button>
          </span>
        </template>

        <input
          v-if="addingFolder"
          :ref="setNewFolderRef"
          v-model="newFolderName"
          class="folder-inline-input"
          placeholder="新分组…"
          maxlength="40"
          @keydown.enter="commitAddFolder"
          @keydown.esc.stop="addingFolder = false"
          @blur="commitAddFolder"
        />
        <button v-else class="chip add-chip" title="新建分组" @click="openAddFolder">+ 分组</button>
      </template>

      <div v-else class="col-bar-summary">
        <span class="col-bar-title">{{ activeViewLabel }}</span>
        <span class="col-bar-cnt">{{ list.length }} 条</span>
      </div>

      <div class="bar-right">
        <span v-if="statusTip || demoMode" class="tip">{{ statusTip || '示例' }}</span>
        <div class="browse-switch" role="group" aria-label="组织方式">
          <button
            class="browse-btn"
            :class="{ active: browseMode === 'flat' }"
            :aria-pressed="browseMode === 'flat'"
            title="平摊展示（分组作为顶部筛选）"
            @click="setBrowseMode('flat')"
          >
            平摊
          </button>
          <button
            class="browse-btn"
            :class="{ active: browseMode === 'folder' }"
            :aria-pressed="browseMode === 'folder'"
            title="先展示文件夹，点击进入查看"
            @click="setBrowseMode('folder')"
          >
            文件夹
          </button>
        </div>
        <div class="view-switch" role="group" aria-label="展示方式">
          <button
            class="view-btn"
            :class="{ active: displayMode === 'grid' }"
            :aria-pressed="displayMode === 'grid'"
            title="网格视图"
            @click="setDisplayMode('grid')"
          >
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <rect x="2.5" y="2.5" width="6" height="6" rx="1.2" />
              <rect x="11.5" y="2.5" width="6" height="6" rx="1.2" />
              <rect x="2.5" y="11.5" width="6" height="6" rx="1.2" />
              <rect x="11.5" y="11.5" width="6" height="6" rx="1.2" />
            </svg>
          </button>
          <span class="view-div" :class="{ hidden: displayMode === 'grid' || displayMode === 'list' }" aria-hidden="true" />
          <button
            class="view-btn"
            :class="{ active: displayMode === 'list' }"
            :aria-pressed="displayMode === 'list'"
            title="列表视图"
            @click="setDisplayMode('list')"
          >
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <circle cx="3.5" cy="5" r="1" class="fill" />
              <line x1="7" y1="5" x2="17" y2="5" />
              <circle cx="3.5" cy="10" r="1" class="fill" />
              <line x1="7" y1="10" x2="17" y2="10" />
              <circle cx="3.5" cy="15" r="1" class="fill" />
              <line x1="7" y1="15" x2="17" y2="15" />
            </svg>
          </button>
          <span class="view-div" :class="{ hidden: displayMode === 'list' || displayMode === 'columns' }" aria-hidden="true" />
          <button
            class="view-btn"
            :class="{ active: displayMode === 'columns' }"
            :aria-pressed="displayMode === 'columns'"
            title="分栏视图"
            @click="setDisplayMode('columns')"
          >
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <rect x="2.5" y="3.5" width="15" height="13" rx="2" />
              <line x1="7.5" y1="3.5" x2="7.5" y2="16.5" />
              <line x1="12.5" y1="3.5" x2="12.5" y2="16.5" />
            </svg>
          </button>
        </div>
      </div>
    </div>

    <template v-if="displayMode === 'columns'">
      <div class="columns-layout">
        <aside class="col-folders" :class="{ 'folders-first': browseMode === 'folder' }">
          <div class="col-group">
            <button class="col-nav-item" :class="{ active: activeView === 'all' }" @click="selectView('all')">
              <span>全部</span>
              <span class="cnt">{{ counts.all }}</span>
            </button>
            <button class="col-nav-item" :class="{ active: activeView === 'pinned' }" @click="selectView('pinned')">
              <svg class="ico" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M9 4h6l-1 6 3 3H7l3-3-1-6zM12 13v7" />
              </svg>
              <span>置顶</span>
              <span class="cnt">{{ counts.pinned }}</span>
            </button>
            <button class="col-nav-item fav" :class="{ active: activeView === 'favorite' }" @click="selectView('favorite')">
              <svg class="ico" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M12 3.5l2.6 5.3 5.9.8-4.2 4.1 1 5.8L12 16.7l-5.3 2.8 1-5.8-4.2-4.1 5.9-.8z" />
              </svg>
              <span>收藏</span>
              <span class="cnt">{{ counts.favorite }}</span>
            </button>
          </div>

          <div class="col-sep" aria-hidden="true"></div>

          <div class="col-folder-list">
            <template v-for="f in folders" :key="f.id">
              <input
                v-if="renamingFolderId === f.id"
                :ref="setRenameFolderRef"
                v-model="renameText"
                class="col-folder-input"
                maxlength="40"
                @keydown.enter="commitRenameFolder"
                @keydown.esc.stop="renamingFolderId = null"
                @blur="commitRenameFolder"
              />
              <div
                v-else
                class="col-nav-item folder-item"
                :class="{ active: activeView === 'folder' && activeFolderId === f.id }"
                :title="f.id === DEFAULT_FOLDER_ID ? f.name : `${f.name}（双击重命名）`"
                @click="selectView('folder', f.id)"
                @dblclick.stop="startRenameFolder(f.id, f.name)"
              >
                <span class="folder-name">{{ f.name }}</span>
                <span class="cnt">{{ counts.byFolder[f.id] ?? 0 }}</span>
                <button
                  v-if="f.id !== DEFAULT_FOLDER_ID"
                  class="chip-x"
                  title="删除分组（内容移回默认）"
                  @click.stop="onDeleteFolder(f.id)"
                >
                  ×
                </button>
              </div>
            </template>

            <input
              v-if="addingFolder"
              :ref="setNewFolderRef"
              v-model="newFolderName"
              class="col-folder-input"
              placeholder="新分组…"
              maxlength="40"
              @keydown.enter="commitAddFolder"
              @keydown.esc.stop="addingFolder = false"
              @blur="commitAddFolder"
            />
            <button v-else class="col-add-folder" @click="openAddFolder">+ 新建分组</button>
          </div>
        </aside>

        <div class="col-list">
          <div class="col-list-head">
            <span class="col-list-name">{{ activeViewLabel }}</span>
            <span class="cnt">{{ list.length }}</span>
            <button class="col-new-btn" title="新建备忘" @click="createBlankMemoInColumns">+</button>
          </div>
          <div v-if="list.length === 0" class="col-empty">
            <p>{{ props.query.trim() ? '无匹配结果' : '暂无备忘' }}</p>
            <button class="op-btn" @click="createBlankMemoInColumns">新建一条</button>
          </div>
          <div v-else class="col-items">
            <div
              v-for="m in list"
              :key="m.id"
              class="col-item"
              :class="{ active: expandedId === m.id }"
              @click="selectColumnMemo(m)"
            >
              <div class="col-item-top">
                <span class="col-item-title">{{ memoDisplayTitle(m) }}</span>
                <span v-if="!hasCustomTitle(m)" class="title-auto-badge" title="自动摘要">自动</span>
                <span class="col-item-marks">
                  <svg v-if="m.pinned" class="ico mark on" viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M9 4h6l-1 6 3 3H7l3-3-1-6zM12 13v7" />
                  </svg>
                  <svg v-if="m.favorite" class="ico mark fav on" viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M12 3.5l2.6 5.3 5.9.8-4.2 4.1 1 5.8L12 16.7l-5.3 2.8 1-5.8-4.2-4.1 5.9-.8z" />
                  </svg>
                </span>
              </div>
              <div class="col-item-sub">
                <span class="col-item-preview">{{ m.content.trim() || '无正文' }}</span>
                <span class="col-item-time">{{ fmtTime(m.updatedAt) }}</span>
              </div>
            </div>
          </div>
        </div>

        <section class="col-detail">
          <template v-if="expandedMemo">
            <div class="col-detail-bar">
              <select
                class="mini-select"
                :value="expandedMemo.folderId"
                @change="onChangeFolder(expandedMemo.id, ($event.target as HTMLSelectElement).value)"
              >
                <option v-for="f in folders" :key="f.id" :value="f.id">{{ f.name }}</option>
              </select>
              <span class="ops">
                <button
                  class="op-ico"
                  :class="{ on: expandedMemo.pinned }"
                  :title="expandedMemo.pinned ? '取消置顶' : '置顶'"
                  @click="onTogglePin(expandedMemo.id)"
                >
                  <svg class="ico" viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M9 4h6l-1 6 3 3H7l3-3-1-6zM12 13v7" />
                  </svg>
                </button>
                <button
                  class="op-ico fav"
                  :class="{ on: expandedMemo.favorite }"
                  :title="expandedMemo.favorite ? '取消收藏' : '收藏'"
                  @click="onToggleFavorite(expandedMemo.id)"
                >
                  <svg class="ico" viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M12 3.5l2.6 5.3 5.9.8-4.2 4.1 1 5.8L12 16.7l-5.3 2.8 1-5.8-4.2-4.1 5.9-.8z" />
                  </svg>
                </button>
                <button class="op-btn" @click="onCopy(expandedMemo)">复制</button>
                <button
                  class="op-btn danger"
                  :class="{ armed: confirmDeleteId === expandedMemo.id }"
                  @click="onDeleteMemo(expandedMemo.id)"
                >
                  {{ confirmDeleteId === expandedMemo.id ? '确认删' : '删除' }}
                </button>
              </span>
            </div>

            <div class="col-title-wrap">
              <input
                v-model="draftTitle"
                class="edit-title"
                :placeholder="`自动摘要：${summarizeMemoTitle(draftContent)}`"
                maxlength="120"
                @input="scheduleSave"
                @blur="persistNow"
              />
              <button
                v-if="draftTitle.trim() !== ''"
                class="auto-btn"
                title="清空自定义标题，恢复自动摘要"
                @click="resetDraftTitleToAuto"
              >
                自动
              </button>
            </div>

            <textarea
              ref="colBodyRef"
              v-model="draftContent"
              class="col-body"
              placeholder="写点内容…"
              @input="scheduleSave"
              @blur="persistNow"
            />

            <div class="col-detail-foot">
              <span>{{ draftContent.length }} 字</span>
              <span>更新于 {{ fmtTime(expandedMemo.updatedAt) }}</span>
            </div>
          </template>
          <div v-else class="col-detail-empty">
            <svg class="empty-ico" viewBox="0 0 64 64" aria-hidden="true">
              <rect x="12" y="10" width="40" height="44" rx="5" />
              <path d="M20 22h24M20 32h20M20 42h14" />
            </svg>
            <p>选择一条备忘查看或编辑</p>
            <button class="composer-btn" @click="createBlankMemoInColumns">新建一条备忘</button>
          </div>
        </section>
      </div>
    </template>

    <template v-else-if="showFolderRoot">
      <section class="folder-view" :class="{ 'is-grid': displayMode === 'grid' }">
        <article
          v-for="f in folders"
          :key="f.id"
          class="folder-card"
          @click="enterFolder(f.id)"
        >
          <span v-if="displayMode === 'grid'" class="folder-tab" aria-hidden="true"></span>
          <div class="folder-card-head">
            <svg class="folder-ico" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M3 6.5a2 2 0 0 1 2-2h4.2l1.8 2H19a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-11z" />
            </svg>
            <input
              v-if="renamingFolderId === f.id"
              :ref="setRenameFolderRef"
              v-model="renameText"
              class="folder-card-input"
              maxlength="40"
              @click.stop
              @keydown.enter="commitRenameFolder"
              @keydown.esc.stop="renamingFolderId = null"
              @blur="commitRenameFolder"
            />
            <span
              v-else
              class="folder-card-name"
              :title="f.id === DEFAULT_FOLDER_ID ? f.name : `${f.name}（双击重命名）`"
              @dblclick.stop="startRenameFolder(f.id, f.name)"
            >
              {{ f.name }}
            </span>
            <span class="cnt">{{ summaries[f.id]?.count ?? 0 }}</span>
            <button
              v-if="f.id !== DEFAULT_FOLDER_ID"
              class="folder-card-x"
              title="删除分组（内容移回默认）"
              @click.stop="onDeleteFolder(f.id)"
            >
              ×
            </button>
          </div>
          <p class="folder-card-preview">
            {{ summaries[f.id]?.preview || '空分组，点击进入' }}
          </p>
          <div class="folder-card-foot">
            <span>{{ fmtTime(summaries[f.id]?.latestAt ?? f.updatedAt) }}</span>
            <span v-if="displayMode === 'list'" class="folder-arrow" aria-hidden="true">›</span>
          </div>
        </article>

        <div v-if="addingFolder" class="folder-card folder-add-card editing" @click.stop>
          <input
            :ref="setNewFolderRef"
            v-model="newFolderName"
            class="folder-card-input"
            placeholder="输入分组名，Enter 创建"
            maxlength="40"
            @keydown.enter="commitAddFolder"
            @keydown.esc.stop="addingFolder = false"
            @blur="commitAddFolder"
          />
        </div>
        <button v-else class="folder-card folder-add-card" @click="openAddFolder">
          <span>+ 新建分组</span>
        </button>
      </section>
    </template>

    <template v-else>
      <div class="composer">
        <input
          v-model="quickTitle"
          class="composer-title"
          maxlength="120"
          placeholder="标题（可选，留空自动摘要）"
          @keydown="onQuickTitleKeydown"
        />
        <div class="composer-row">
          <textarea
            ref="quickInputRef"
            v-model="quickText"
            class="composer-input"
            rows="1"
            :placeholder="currentFolder ? `在「${currentFolder.name}」中写下内容，Enter 保存…` : '写下内容，Enter 保存（Shift+Enter 换行）…'"
            @keydown="onQuickKeydown"
          />
          <button class="composer-btn" :disabled="quickTitle.trim() === '' && quickText.trim() === ''" @click="saveQuickMemo">
            记下
          </button>
        </div>
      </div>

      <div v-if="list.length === 0" class="empty" @click="quickInputRef?.focus()">
        <svg class="empty-ico" viewBox="0 0 64 64" aria-hidden="true">
          <rect x="12" y="10" width="40" height="44" rx="5" />
          <path d="M20 22h24M20 32h20M20 42h14" />
        </svg>
        <p>{{ props.query.trim() ? '没有找到匹配的备忘' : '记下你的第一条手绘便签吧' }}</p>
      </div>

      <section v-else class="stream" :class="{ 'is-grid': displayMode === 'grid' }">
        <article
          v-for="m in list"
          :key="m.id"
          class="card"
          :class="{ pinned: m.pinned, expanded: expandedId === m.id }"
        >
          <span v-if="m.pinned" class="tape" aria-hidden="true"></span>

          <template v-if="expandedId === m.id">
            <div class="edit-head">
              <input
                v-model="draftTitle"
                class="edit-title"
                :placeholder="`自动摘要：${summarizeMemoTitle(draftContent)}`"
                maxlength="120"
                @input="scheduleSave"
                @blur="persistNow"
              />
              <button
                v-if="draftTitle.trim() !== ''"
                class="auto-btn"
                title="清空自定义标题，恢复自动摘要"
                @click="resetDraftTitleToAuto"
              >
                自动
              </button>
              <select
                class="mini-select"
                :value="m.folderId"
                @change="onChangeFolder(m.id, ($event.target as HTMLSelectElement).value)"
              >
                <option v-for="f in folders" :key="f.id" :value="f.id">{{ f.name }}</option>
              </select>
              <button class="op-btn" @click="toggleExpand(m)">收起</button>
            </div>
            <textarea
              v-model="draftContent"
              class="edit-body"
              rows="4"
              placeholder="写点内容…"
              @input="scheduleSave"
              @blur="persistNow"
            />
          </template>

          <template v-else>
            <div class="card-main" @click="toggleExpand(m)">
              <div class="card-title-row">
                <input
                  v-if="editingTitleId === m.id"
                  :ref="setInlineTitleRef"
                  v-model="inlineTitleText"
                  class="inline-title-input"
                  maxlength="120"
                  placeholder="留空自动生成摘要"
                  @click.stop
                  @keydown.enter.prevent="commitInlineTitle(m.id)"
                  @keydown.esc.stop="cancelInlineTitle"
                  @blur="commitInlineTitle(m.id)"
                />
                <template v-else>
                  <span class="card-title" @dblclick.stop="startInlineTitle(m)">{{ memoDisplayTitle(m) }}</span>
                  <span v-if="!hasCustomTitle(m)" class="title-auto-badge" title="由本地摘要算法自动生成">自动</span>
                  <button
                    class="title-edit-btn"
                    title="自定义标题（也可双击标题）"
                    @click.stop="startInlineTitle(m)"
                  >
                    <svg class="ico" viewBox="0 0 24 24" aria-hidden="true">
                      <path d="M4 20h4l10.5-10.5-4-4L4 16v4zM13.5 6.5l4 4" />
                    </svg>
                  </button>
                </template>
              </div>
              <p v-if="shouldShowPreview(m)" class="card-body">{{ previewOf(m) }}</p>
            </div>
          </template>

          <div class="card-foot">
            <span class="folder-tag">{{ folderNameOf(state, m.folderId) }}</span>
            <span class="time">{{ fmtTime(m.updatedAt) }}</span>
            <span class="ops" @click.stop>
              <button class="op-ico" :class="{ on: m.pinned }" :title="m.pinned ? '取消置顶' : '置顶'" @click="onTogglePin(m.id)">
                <svg class="ico" viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M9 4h6l-1 6 3 3H7l3-3-1-6zM12 13v7" />
                </svg>
              </button>
              <button
                class="op-ico fav"
                :class="{ on: m.favorite }"
                :title="m.favorite ? '取消收藏' : '收藏'"
                @click="onToggleFavorite(m.id)"
              >
                <svg class="ico" viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M12 3.5l2.6 5.3 5.9.8-4.2 4.1 1 5.8L12 16.7l-5.3 2.8 1-5.8-4.2-4.1 5.9-.8z" />
                </svg>
              </button>
              <button class="op-btn" @click="onCopy(m)">复制</button>
              <button
                class="op-btn danger"
                :class="{ armed: confirmDeleteId === m.id }"
                @click="onDeleteMemo(m.id)"
              >
                {{ confirmDeleteId === m.id ? '确认删' : '删除' }}
              </button>
            </span>
          </div>
        </article>
      </section>
    </template>
  </div>
</template>

<style scoped>
.memx {
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: var(--sp-2);
  color: var(--fg);
  font-size: var(--fs-sub);
}

.ico {
  width: 13px;
  height: 13px;
  flex: none;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.9;
  stroke-linecap: round;
  stroke-linejoin: round;
}

/* 顶部紧凑分组条：紧贴启动器输入框 */
.chip-bar {
  flex: none;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 26px;
  padding: 0 9px;
  border: 1.5px solid var(--border);
  border-radius: 9px 11px 8px 10px / 10px 8px 11px 9px;
  background: var(--bg-raised);
  color: var(--fg-dim);
  font-size: var(--fs-foot);
  font-family: inherit;
  cursor: pointer;
  user-select: none;
}
.chip:hover {
  color: var(--fg);
  border-color: var(--fg-dim);
}
.chip.active {
  background: var(--accent-dim);
  border-color: var(--accent);
  color: var(--accent);
  font-weight: 600;
}
.chip.fav.active {
  border-color: var(--warn);
  color: var(--warn);
  background: color-mix(in srgb, var(--warn) 14%, transparent);
}
.cnt {
  font-size: 10px;
  opacity: 0.75;
}
.sep {
  width: 0;
  height: 14px;
  border-left: 1.5px dashed var(--border);
  margin: 0 2px;
}
.folder-chip {
  position: relative;
}
.chip-x {
  display: none;
  padding: 0 0 0 2px;
  border: none;
  background: transparent;
  color: var(--fg-dim);
  font-size: 13px;
  line-height: 1;
  cursor: pointer;
}
.folder-chip:hover .chip-x {
  display: inline-flex;
}
.chip-x:hover {
  color: var(--danger);
}
.add-chip {
  border-style: dashed;
  background: transparent;
}
.folder-inline-input {
  width: 92px;
  height: 26px;
  padding: 0 8px;
  border: 1.5px solid var(--accent);
  border-radius: 8px 10px 7px 9px;
  background: var(--bg);
  color: var(--fg);
  font-size: var(--fs-foot);
  outline: none;
}
.bar-right {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 8px;
}
.tip {
  font-size: var(--fs-foot);
  color: var(--accent);
}
.col-bar-summary {
  display: inline-flex;
  align-items: baseline;
  gap: 6px;
}
.col-bar-title {
  color: var(--fg);
  font-size: var(--fs-sub);
  font-weight: 600;
}
.col-bar-cnt {
  color: var(--fg-dim);
  font-size: var(--fs-foot);
}

/* 平摊 / 文件夹 组织方式双态切换器 */
.browse-switch {
  flex: none;
  display: inline-flex;
  align-items: center;
  height: 26px;
  padding: 2px;
  border-radius: 999px;
  background: var(--bg-raised);
  border: 1px solid var(--border);
}
.browse-btn {
  height: 20px;
  padding: 0 8px;
  border: none;
  border-radius: 999px;
  background: transparent;
  color: var(--fg-dim);
  font-size: var(--fs-foot);
  font-family: inherit;
  cursor: pointer;
  white-space: nowrap;
}
.browse-btn:hover {
  color: var(--fg);
}
.browse-btn.active {
  background: var(--bg);
  color: var(--fg);
  font-weight: 600;
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--border) 90%, transparent);
}
.crumb-back {
  color: var(--fg);
}
.crumb-sep {
  color: var(--fg-dim);
  font-size: var(--fs-foot);
}
.crumb-current {
  color: var(--fg);
  font-size: var(--fs-sub);
  font-weight: 600;
  cursor: text;
}

/* 文件夹顶层视图（列表 / 网格） */
.folder-view {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 8px 4px 6px 2px;
}
.folder-view.is-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(168px, 1fr));
  align-content: start;
  gap: 14px 10px;
  padding-top: 12px;
}
.folder-card {
  position: relative;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  background: var(--bg-raised);
  border: 1.5px solid var(--border);
  border-radius: 10px 12px 9px 11px / 11px 9px 12px 10px;
  box-shadow: 2px 2px 0 color-mix(in srgb, var(--border) 55%, transparent);
  cursor: pointer;
  user-select: none;
  text-align: left;
}
.folder-card:hover {
  border-color: var(--accent);
  background: var(--bg);
}
.folder-view.is-grid .folder-card {
  flex-direction: column;
  align-items: stretch;
  gap: 6px;
  min-height: 104px;
  padding: 12px 12px 10px;
}
.folder-tab {
  position: absolute;
  top: -7px;
  left: 12px;
  width: 40px;
  height: 7px;
  border: 1.5px solid var(--border);
  border-bottom: none;
  border-radius: 5px 5px 0 0;
  background: var(--bg-raised);
  pointer-events: none;
}
.folder-card:hover .folder-tab {
  border-color: var(--accent);
  background: var(--bg);
}
.folder-card-head {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: none;
}
.folder-ico {
  width: 17px;
  height: 17px;
  flex: none;
  fill: color-mix(in srgb, var(--accent) 18%, transparent);
  stroke: var(--accent);
  stroke-width: 1.6;
  stroke-linejoin: round;
}
.folder-card-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--fg);
  font-size: var(--fs-title);
  font-weight: 600;
}
.folder-card-input {
  flex: 1;
  min-width: 0;
  height: 24px;
  padding: 0 6px;
  border: 1.5px dashed var(--accent);
  border-radius: 6px;
  background: var(--bg);
  color: var(--fg);
  font-size: var(--fs-sub);
  font-family: inherit;
  outline: none;
}
.folder-card-x {
  display: none;
  margin-left: auto;
  width: 18px;
  height: 18px;
  padding: 0;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--fg-dim);
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
  flex: none;
}
.folder-card:hover .folder-card-x {
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.folder-card-x:hover {
  color: var(--danger);
  background: var(--danger-dim);
}
.folder-card-preview {
  margin: 0;
  flex: 1;
  min-width: 0;
  color: var(--fg-dim);
  font-size: var(--fs-sub);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.folder-view.is-grid .folder-card-preview {
  white-space: normal;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  line-height: 1.4;
}
.folder-card-foot {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  color: var(--fg-dim);
  font-size: 10px;
}
.folder-arrow {
  font-size: 15px;
  line-height: 1;
}
.folder-add-card {
  border-style: dashed;
  background: transparent;
  box-shadow: none;
  color: var(--fg-dim);
  font-size: var(--fs-sub);
  font-family: inherit;
  justify-content: center;
}
.folder-view.is-grid .folder-add-card {
  align-items: center;
}
.folder-add-card:hover {
  color: var(--accent);
}
.folder-add-card.editing {
  cursor: default;
}

.col-folders.folders-first .col-folder-list {
  order: -2;
}
.col-folders.folders-first .col-sep {
  order: -1;
}

/* Finder 风格三态分段切换器 */
.view-switch {
  flex: none;
  display: inline-flex;
  align-items: center;
  height: 26px;
  padding: 2px;
  border-radius: 999px;
  background: var(--bg-raised);
  border: 1px solid var(--border);
}
.view-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 20px;
  padding: 0;
  border: none;
  border-radius: 999px;
  background: transparent;
  color: var(--fg-dim);
  cursor: pointer;
}
.view-btn:hover {
  color: var(--fg);
}
.view-btn.active {
  background: var(--bg);
  color: var(--fg);
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--border) 90%, transparent);
}
.view-btn svg {
  width: 14px;
  height: 14px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.5;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.view-btn svg .fill {
  fill: currentColor;
  stroke: none;
}
.view-div {
  width: 1px;
  height: 12px;
  background: var(--border);
  flex: none;
}
.view-div.hidden {
  opacity: 0;
}

/* 快速录入区：上行可选标题，下行正文 + 保存按钮 */
.composer {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 6px 8px 6px 12px;
  background: var(--bg);
  border: 1.5px solid var(--border);
  border-radius: 10px 12px 9px 11px / 11px 9px 12px 10px;
  box-shadow: 2px 2px 0 color-mix(in srgb, var(--border) 55%, transparent);
}
.composer:focus-within {
  border-color: var(--accent);
  box-shadow: 2px 2px 0 var(--accent-dim);
}
.composer-title {
  width: 100%;
  border: none;
  border-bottom: 1px dashed var(--border);
  padding: 1px 0 4px;
  outline: none;
  background: transparent;
  color: var(--fg);
  font-family: inherit;
  font-size: var(--fs-sub);
  font-weight: 600;
  user-select: text;
}
.composer-title::placeholder {
  color: var(--fg-dim);
  font-weight: 400;
}
.composer-row {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
}
.composer-input {
  flex: 1;
  min-width: 0;
  border: none;
  resize: none;
  outline: none;
  background: transparent;
  color: var(--fg);
  font-family: inherit;
  font-size: var(--fs-title);
  line-height: 1.5;
  max-height: 84px;
  user-select: text;
}
.composer-input::placeholder {
  color: var(--fg-dim);
}
.composer-btn {
  flex: none;
  height: 28px;
  padding: 0 12px;
  border: 1.5px solid var(--fg);
  border-radius: 8px 10px 7px 9px;
  background: var(--accent);
  color: var(--on-accent);
  font-size: var(--fs-sub);
  font-weight: 600;
  box-shadow: 1.5px 1.5px 0 var(--fg);
  cursor: pointer;
}
.composer-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
  box-shadow: none;
}

/* 空态 */
.empty {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--sp-2);
  color: var(--fg-dim);
  cursor: pointer;
}
.empty-ico {
  width: 52px;
  height: 52px;
  fill: none;
  stroke: var(--fg-dim);
  stroke-width: 2;
  stroke-linecap: round;
  stroke-linejoin: round;
  opacity: 0.55;
}

/* 单列手绘便签卡片流 / 自适应网格 */
.stream {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 6px 4px 6px 2px;
}
.stream.is-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(175px, 1fr));
  align-content: start;
  gap: 10px;
}
.stream.is-grid .card {
  display: flex;
  flex-direction: column;
  min-height: 118px;
}
.stream.is-grid .card.expanded {
  grid-column: 1 / -1;
  min-height: auto;
}
.stream.is-grid .card-body {
  -webkit-line-clamp: 3;
}
.stream.is-grid .card-foot {
  margin-top: auto;
  padding-top: 8px;
  flex-wrap: wrap;
  gap: 4px;
}

/* Finder 风格三栏视图 */
.columns-layout {
  flex: 1;
  min-height: 0;
  display: flex;
  overflow: hidden;
  background: var(--bg);
  border: 1.5px solid var(--border);
  border-radius: 10px 12px 9px 11px / 11px 9px 12px 10px;
  box-shadow: 2px 2px 0 color-mix(in srgb, var(--border) 55%, transparent);
}
.col-folders {
  flex: none;
  width: 124px;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 6px;
  background: var(--bg-raised);
  border-right: 1.5px dashed var(--border);
}
.col-group,
.col-folder-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.col-sep {
  height: 0;
  border-top: 1px dashed var(--border);
  margin: 2px 4px;
}
.col-nav-item {
  display: flex;
  align-items: center;
  gap: 5px;
  width: 100%;
  height: 26px;
  padding: 0 7px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--fg-dim);
  font-size: var(--fs-foot);
  font-family: inherit;
  cursor: pointer;
  user-select: none;
  text-align: left;
}
.col-nav-item .cnt {
  margin-left: auto;
}
.col-nav-item:hover {
  background: var(--hover);
  color: var(--fg);
}
.col-nav-item.active {
  background: var(--accent-dim);
  color: var(--accent);
  font-weight: 600;
}
.col-nav-item.fav.active {
  background: color-mix(in srgb, var(--warn) 14%, transparent);
  color: var(--warn);
}
.col-nav-item .folder-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.folder-item:hover .chip-x {
  display: inline-flex;
}
.col-folder-input {
  width: 100%;
  height: 26px;
  padding: 0 6px;
  border: 1.5px solid var(--accent);
  border-radius: 6px;
  background: var(--bg);
  color: var(--fg);
  font-size: var(--fs-foot);
  outline: none;
}
.col-add-folder {
  margin-top: 2px;
  height: 26px;
  padding: 0 7px;
  border: 1px dashed var(--border);
  border-radius: 6px;
  background: transparent;
  color: var(--fg-dim);
  font-size: var(--fs-foot);
  font-family: inherit;
  text-align: left;
  cursor: pointer;
}
.col-add-folder:hover {
  border-color: var(--accent);
  color: var(--accent);
}

.col-list {
  flex: none;
  width: 186px;
  min-height: 0;
  display: flex;
  flex-direction: column;
  border-right: 1.5px dashed var(--border);
  background: var(--bg-raised);
}
.col-list-head {
  flex: none;
  display: flex;
  align-items: center;
  gap: 5px;
  height: 34px;
  padding: 0 8px 0 10px;
  border-bottom: 1px dashed var(--border);
  font-size: var(--fs-foot);
  color: var(--fg-dim);
}
.col-list-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--fg);
  font-weight: 600;
}
.col-new-btn {
  margin-left: auto;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 1px dashed var(--border);
  border-radius: 6px;
  background: transparent;
  color: var(--fg-dim);
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
}
.col-new-btn:hover {
  border-color: var(--accent);
  color: var(--accent);
}
.col-items {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 4px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.col-item {
  padding: 7px 8px;
  border-radius: 7px;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.col-item:hover {
  background: var(--hover);
}
.col-item.active {
  background: var(--active-row);
}
.col-item-top {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
}
.col-item-title {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--fg);
  font-size: var(--fs-sub);
  font-weight: 600;
}
.col-item-marks {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex: none;
}
.ico.mark {
  width: 11px;
  height: 11px;
}
.ico.mark.on {
  color: var(--accent);
}
.ico.mark.fav.on {
  color: var(--warn);
}
.col-item-sub {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--fg-dim);
  font-size: 11px;
}
.col-item-preview {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.col-item-time {
  flex: none;
  font-size: 10px;
}
.col-empty {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  color: var(--fg-dim);
  font-size: var(--fs-foot);
}

.col-detail {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  padding: 8px 12px 6px;
  background: var(--bg);
}
.col-detail-bar {
  flex: none;
  display: flex;
  align-items: center;
  gap: 6px;
  padding-bottom: 6px;
  border-bottom: 1px dashed var(--border);
}
.col-title-wrap {
  flex: none;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 0 6px;
  border-bottom: 1px dashed var(--border);
}
.col-body {
  flex: 1;
  min-height: 0;
  width: 100%;
  border: none;
  resize: none;
  outline: none;
  padding-top: 6px;
  background-color: transparent;
  background-image: repeating-linear-gradient(
    to bottom,
    transparent 0,
    transparent 23px,
    color-mix(in srgb, var(--border) 35%, transparent) 23px,
    color-mix(in srgb, var(--border) 35%, transparent) 24px
  );
  background-attachment: local;
  color: var(--fg);
  font-family: inherit;
  font-size: var(--fs-sub);
  line-height: 24px;
  overflow-y: auto;
  user-select: text;
}
.col-detail-foot {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding-top: 4px;
  border-top: 1px dashed var(--border);
  color: var(--fg-dim);
  font-size: 10px;
}
.col-detail-empty {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--sp-2);
  color: var(--fg-dim);
  font-size: var(--fs-sub);
}
.card {
  position: relative;
  padding: 10px 12px 8px;
  background: var(--bg-raised);
  border: 1.5px solid var(--border);
  border-radius: 10px 12px 9px 11px / 11px 9px 12px 10px;
  box-shadow: 2px 2px 0 color-mix(in srgb, var(--border) 55%, transparent);
}
.card:hover {
  border-color: var(--fg-dim);
}
.card.expanded {
  background: var(--bg);
  border-color: var(--accent);
  box-shadow: 2px 2px 0 var(--accent-dim);
}
.tape {
  position: absolute;
  top: -5px;
  left: 18px;
  width: 30px;
  height: 8px;
  border-radius: 2px;
  background: color-mix(in srgb, var(--warn) 38%, transparent);
  border: 1px solid color-mix(in srgb, var(--warn) 65%, transparent);
  transform: rotate(-2.5deg);
  pointer-events: none;
}
.card-main {
  cursor: pointer;
}
.card-title-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 22px;
  margin-bottom: 3px;
}
.card-title {
  color: var(--fg);
  font-size: var(--fs-title);
  font-weight: 600;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.title-auto-badge {
  flex: none;
  padding: 0 5px;
  border: 1px dashed var(--border);
  border-radius: 6px;
  color: var(--fg-dim);
  font-size: 10px;
  line-height: 16px;
}
.title-edit-btn {
  flex: none;
  opacity: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 5px;
  background: transparent;
  color: var(--fg-dim);
  cursor: pointer;
}
.card:hover .title-edit-btn,
.title-edit-btn:focus-visible {
  opacity: 1;
}
.title-edit-btn:hover {
  background: var(--hover);
  color: var(--fg);
}
.inline-title-input {
  flex: 1;
  min-width: 0;
  height: 24px;
  padding: 0 6px;
  border: 1.5px dashed var(--accent);
  border-radius: 6px;
  background: var(--bg);
  color: var(--fg);
  font-size: var(--fs-title);
  font-weight: 600;
  font-family: inherit;
  outline: none;
  user-select: text;
}
.auto-btn {
  flex: none;
  height: 22px;
  padding: 0 6px;
  border: 1px dashed var(--border);
  border-radius: 6px;
  background: transparent;
  color: var(--fg-dim);
  font-size: var(--fs-foot);
  font-family: inherit;
  cursor: pointer;
}
.auto-btn:hover {
  border-color: var(--accent);
  color: var(--accent);
}
.card-body {
  margin: 0;
  color: var(--fg-dim);
  font-size: var(--fs-sub);
  line-height: 1.48;
  white-space: pre-wrap;
  overflow: hidden;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow-wrap: anywhere;
}

/* 原地展开编辑区 */
.edit-head {
  display: flex;
  align-items: center;
  gap: 6px;
  padding-bottom: 6px;
  margin-bottom: 6px;
  border-bottom: 1.5px dashed var(--border);
}
.edit-title {
  flex: 1;
  min-width: 0;
  border: none;
  outline: none;
  background: transparent;
  color: var(--fg);
  font-size: var(--fs-title);
  font-weight: 600;
  font-family: inherit;
  user-select: text;
}
.mini-select {
  height: 24px;
  padding: 0 6px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-raised);
  color: var(--fg);
  font-size: var(--fs-foot);
}
.edit-body {
  width: 100%;
  border: none;
  resize: vertical;
  outline: none;
  min-height: 84px;
  background-color: transparent;
  background-image: repeating-linear-gradient(
    to bottom,
    transparent 0,
    transparent 23px,
    color-mix(in srgb, var(--border) 35%, transparent) 23px,
    color-mix(in srgb, var(--border) 35%, transparent) 24px
  );
  background-attachment: local;
  color: var(--fg);
  font-family: inherit;
  font-size: var(--fs-sub);
  line-height: 24px;
  user-select: text;
}

.card-foot {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 7px;
  font-size: var(--fs-foot);
  color: var(--fg-dim);
}
.folder-tag {
  padding: 1px 6px;
  border: 1px dashed var(--border);
  border-radius: 6px;
  max-width: 120px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.time {
  font-size: 10px;
}
.ops {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.op-ico,
.op-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 22px;
  padding: 0 6px;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  color: var(--fg-dim);
  font-size: var(--fs-foot);
  font-family: inherit;
  cursor: pointer;
}
.op-ico:hover,
.op-btn:hover {
  background: var(--hover);
  color: var(--fg);
}
.op-ico.on {
  color: var(--accent);
}
.op-ico.fav.on {
  color: var(--warn);
}
.op-btn.danger:hover,
.op-btn.danger.armed {
  border-color: var(--danger);
  color: var(--danger);
  background: var(--danger-dim);
}
</style>
