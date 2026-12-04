<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { MatchFile, PluginContext } from '@sdk/api'
import { Compartment, EditorState, Transaction, type TransactionSpec } from '@codemirror/state'
import { EditorView, type ViewUpdate } from '@codemirror/view'
import { ensureSyntaxTree, foldAll, unfoldAll } from '@codemirror/language'
import {
  composeIncomingPayload,
  decodeUnicodeEscapes,
  escapeJsonString,
  expandIfJson,
  parseJson,
  parseJsonInfo,
  pathAt,
  reformat,
  stripJsonc,
  unescapeJsonString,
  type JsonError
} from './logic/json'
import { createExtensions, setSearchDecor, setErrorLine, type ExtensionDeps } from './logic/cm-extension'
import { isDarkTheme, themeExtension } from './logic/cm-theme'
import { createPasteFilter } from './logic/paste-detect'
import { applyFolds, relocateFolds, snapshotFoldsByPath } from './logic/fold-ranges'
import { buildSearchDecorations } from './logic/search-decor'
import { decodeDraft, encodeDraft } from './logic/draft-codec'
import { parseFindHistory, pushFindHistory } from './logic/find-history'
import { findMatches, type SearchMatch } from './logic/search'
import { SAMPLE_JSON } from './logic/sample'

const props = defineProps<{ ctx: PluginContext; query: string; initialCommand?: string; initialPayload?: MatchFile[]; initialText?: string }>()

const DRAFT_KEY = 'draft'
const FIND_HISTORY_KEY = 'find-history'
const FIND_HISTORY_LIST_ID = 'json-editor-find-history'
const PARSE_DEBOUNCE_MS = 250
const SAVE_DEBOUNCE_MS = 500
/** 超过 1MB 跳过自动格式化（防粘贴大文件时全量重排卡顿），仍可手动格式化 */
const AUTO_FORMAT_MAX = 1_048_576
/** JSONPath 预览超过高亮逃逸阈值不再解析（每次光标移动全量走位的成本护栏） */
const PATH_MAX_LEN = 200_000
const SEARCH_DEBOUNCE_MS = 150

// demo 态（deep-link demo=1 → initialCommand='demo'）：预填稳定示例且不落盘，避免覆盖用户草稿
const demoMode = props.initialCommand === 'demo'

// 编辑区单源是 CodeMirror 的 doc，text 只是只读镜像（updateListener 在 docChanged 时回写）驱动校验/落盘防抖
const text = ref('')
type Status =
  | { state: 'idle' }
  | { state: 'ok'; ignored: number; dupKeys: number }
  | { state: 'error'; error: JsonError }
const status = ref<Status>({ state: 'idle' })
const tip = ref('')

const editorHostEl = ref<HTMLDivElement | null>(null)
const searchInputEl = ref<HTMLInputElement | null>(null)
let view: EditorView | null = null
const themeCompartment = new Compartment()
let themeObserver: MutationObserver | undefined

// 搜索条状态机：open/keyword/case/current；命中数组由防抖重算，标记经搜索装饰呈现
const searchOpen = ref(false)
const searchKeyword = ref('')
const searchCase = ref(false)
const matches = ref<SearchMatch[]>([])
const matchesTruncated = ref(false)
const currentMatch = ref(-1)
const findHistory = ref<string[]>([])

// JSONPath 光标定位：strictOk/lenientSrc 随 applyParse 缓存，光标移动只重走 pathAt
const cursorOffset = ref(0)
const strictOk = ref(false)
const lenientSrc = ref<string | null>(null)

let parseTimer: ReturnType<typeof setTimeout> | undefined
let saveTimer: ReturnType<typeof setTimeout> | undefined
let tipTimer: ReturnType<typeof setTimeout> | undefined
let searchTimer: ReturnType<typeof setTimeout> | undefined

// text 在此只作响应式触发：doc 变化必先回写它；空文档 CM6 记 1 行，状态栏沿用旧口径显示 0
const lineCount = computed(() => (text.value === '' || view === null ? 0 : view.state.doc.lines))
const errLine = computed(() => (status.value.state === 'error' ? status.value.error.line : null))

const matchCountLabel = computed(() => {
  if (searchKeyword.value === '') return ''
  const total = matchesTruncated.value ? `${matches.value.length}+` : `${matches.value.length}`
  return currentMatch.value >= 0 ? `${currentMatch.value + 1}/${total}` : `0/${total}`
})

const cursorPath = computed(() => {
  const t = text.value
  if (t.trim() === '' || t.length > PATH_MAX_LEN) return null
  const src = strictOk.value ? t : lenientSrc.value
  return src === null ? null : pathAt(src, cursorOffset.value)
})

function flash(msg: string): void {
  tip.value = msg
  if (tipTimer !== undefined) clearTimeout(tipTimer)
  tipTimer = setTimeout(() => (tip.value = ''), 2000)
}

function applyParse(): void {
  if (parseTimer !== undefined) {
    clearTimeout(parseTimer)
    parseTimer = undefined
  }
  const t = text.value
  if (t.trim() === '') {
    status.value = { state: 'idle' }
    strictOk.value = false
    lenientSrc.value = null
    return
  }
  const strict = parseJsonInfo(t)
  if (strict.ok) {
    strictOk.value = true
    lenientSrc.value = null
    status.value = { state: 'ok', ignored: 0, dupKeys: strict.dupKeys }
    return
  }
  // 严格失败先试宽松（注释/尾逗号剥除）：宽松才合法不算错误，状态栏知情提示
  const s = stripJsonc(t)
  const lenient = s.ignored > 0 ? parseJsonInfo(s.text) : null
  if (lenient !== null && lenient.ok) {
    strictOk.value = false
    lenientSrc.value = s.text
    status.value = { state: 'ok', ignored: s.ignored, dupKeys: lenient.dupKeys }
  } else {
    strictOk.value = false
    lenientSrc.value = null
    status.value = { state: 'error', error: strict.error }
  }
}

function loadSample(): void {
  replaceAllDoc(SAMPLE_JSON, { addToHistory: false })
  applyParse()
  autoFormat()
}

/** 自动格式化：优先走 expandIfJson（严格合法重排 + Mongo 导出等宽松 JSON 归一化展开，
 *  危险数字形状与不可解析文本原样）；1MB 上限防大文本同步 parse 卡顿。
 *  只在初始载入/载入示例后调用，与旧版程序化赋值一致不进撤销栈 */
function autoFormat(): void {
  const v = view
  if (v === null) return
  const t = v.state.doc.toString()
  if (t.trim() === '') return
  if (t.length > AUTO_FORMAT_MAX) {
    flash('内容较大，未自动格式化')
    return
  }
  const expanded = expandIfJson(t)
  if (expanded !== t) {
    replaceAllDoc(expanded, { addToHistory: false })
    applyParse()
  }
}

/** 整文替换：单次 dispatch，光标归零；keepFolds 时按 JSONPath 把折叠容器搬到新文本上；
 *  addToHistory:false 用于程序化载入（草稿/示例），否则 Cmd+Z 会把刚载入的内容整段撤空 */
function replaceAllDoc(next: string, opts?: { keepFolds?: boolean; addToHistory?: boolean }): void {
  const v = view
  if (v === null) return
  // @codemirror/state 6.7 的 TransactionSpec 没有 addToHistory 字段（写了会被静默忽略），只能走注解
  const spec: TransactionSpec = {
    changes: { from: 0, to: v.state.doc.length, insert: next },
    selection: { anchor: 0 },
    ...(opts?.addToHistory === false ? { annotations: Transaction.addToHistory.of(false) } : {})
  }
  if (opts?.keepFolds) {
    const paths = snapshotFoldsByPath(v.state, text.value)
    v.dispatch(spec)
    const ranges = relocateFolds(next, paths)
    if (ranges.length > 0) v.dispatch({ effects: applyFolds(ranges) })
    return
  }
  v.dispatch(spec)
}

/** 选区设为 [offset, to) 并垂直居中；落进折叠区的选择 CM6 会自动展开 */
function jumpToOffset(offset: number, to = offset): void {
  const v = view
  if (v === null) return
  const from = Math.max(0, Math.min(offset, v.state.doc.length))
  const head = Math.max(from, Math.min(to, v.state.doc.length))
  v.focus()
  v.dispatch({
    selection: { anchor: from, head },
    effects: EditorView.scrollIntoView(from, { y: 'center' })
  })
}

function jumpToError(): void {
  if (status.value.state !== 'error') return
  const { offset } = status.value.error
  jumpToOffset(offset, offset + 1)
}

// 拖 .json 入主窗经 files 匹配推荐进入：插件自行授权后读入内容预填（单文件失败不阻塞其余）
const payloadFiles = props.initialPayload ?? []

async function loadPayloadFiles(): Promise<string> {
  if (payloadFiles.length === 0) return ''
  try {
    await props.ctx.host.fs.grant(payloadFiles.map((f) => f.path))
  } catch (err) {
    flash(`文件授权失败：${err instanceof Error ? err.message : String(err)}`)
    return ''
  }
  const chunks: string[] = []
  const failed: string[] = []
  for (const f of payloadFiles) {
    try {
      chunks.push(await props.ctx.host.fs.read(f.path, { encoding: 'utf-8' }))
    } catch {
      failed.push(f.name)
    }
  }
  if (failed.length > 0) flash(`无法读取：${failed.join('、')}`)
  return chunks.join('\n')
}

// 截断只提示一次：每击键防抖都弹会刷屏；完整压缩保存时不弹
let draftTruncationWarned = false

async function persist(): Promise<void> {
  if (demoMode) return
  try {
    const { stored, truncated } = await encodeDraft(text.value)
    await props.ctx.host.storage.set(DRAFT_KEY, stored)
    if (truncated && !draftTruncationWarned) {
      draftTruncationWarned = true
      flash('草稿过大，未能完整保存')
    }
  } catch {
    // 存储失败不打断编辑，下次防抖再试
  }
}

// detached 两阶段关窗：宿主派发本事件，挂起的保存防抖立即冲刷落盘；detail.track 上报 persist promise，
// 宿主等落盘真完成才 ACK；主窗挂载时无人派发本事件，监听无害
function onFlushDrafts(e: Event): void {
  if (saveTimer === undefined) return
  clearTimeout(saveTimer)
  saveTimer = undefined
  const p = persist()
  ;(e as CustomEvent<{ track?(p: Promise<unknown>): void }>).detail?.track?.(p)
}

async function loadFindHistory(): Promise<void> {
  try {
    findHistory.value = parseFindHistory(await props.ctx.host.storage.get<unknown>(FIND_HISTORY_KEY))
  } catch {
    findHistory.value = []
  }
}

function rememberKeyword(kw: string): void {
  const next = pushFindHistory(findHistory.value, kw)
  if (next.join('\n') === findHistory.value.join('\n')) return
  findHistory.value = next
  void props.ctx.host.storage.set(FIND_HISTORY_KEY, next).catch(() => {
    // 历史只是便利功能，写失败不打断查找
  })
}

function onTransaction(u: ViewUpdate): void {
  for (const tr of u.transactions) {
    // 粘贴过滤器是同步的且可能被多次调用，flash 只能放在这里；自动格式化成功静默（与旧版一致）
    if (tr.isUserEvent('input.paste.skip')) flash('内容较大，未自动格式化')
  }
}

const deps: ExtensionDeps = {
  onDocChanged: (doc) => {
    text.value = doc
  },
  onSelectionChanged: (head) => {
    cursorOffset.value = head
  },
  openSearch,
  nextMatch,
  closeSearchIfOpen,
  insertTwoSpaces,
  pasteFilter: createPasteFilter({ expand: expandIfJson, max: AUTO_FORMAT_MAX }),
  onTransaction
}

function observeTheme(): void {
  // 插件不可 import 外壳，主窗 App.vue 与独立窗 DetachedHost 都写 html[data-theme]，观察属性即可两窗通用
  themeObserver = new MutationObserver(() => {
    view?.dispatch({ effects: themeCompartment.reconfigure(themeExtension(isDarkTheme())) })
  })
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
}

onMounted(async () => {
  const host = editorHostEl.value
  if (host !== null) {
    view = new EditorView({
      state: EditorState.create({ doc: '', extensions: createExtensions(deps, themeCompartment) }),
      parent: host
    })
    observeTheme()
  }
  // 主窗挂载也无害：主窗不发 flush 事件，监听只在 detached 关窗冲刷时生效
  window.addEventListener('gtools:flush-drafts', onFlushDrafts)
  void loadFindHistory()
  if (demoMode) {
    loadSample()
    view?.focus()
    return
  }
  // 深链 query 与拖入文件内容仅当自身是合法 JSON 才整体替换草稿（文件优先）；非 JSON 残留不动旧草稿；
  // 无草稿无输入给空编辑器（placeholder 引导 + 工具栏「载入示例」），不预填示例避免被当草稿落盘
  let base = ''
  try {
    const d = await props.ctx.host.storage.get<unknown>(DRAFT_KEY)
    base = await decodeDraft(d)
  } catch {
    base = ''
  }
  const q = [props.query.trim(), (props.initialText ?? '').trim()].filter((s) => s !== '').join('\n')
  const fileText = await loadPayloadFiles()
  if (view === null) return
  const initial = composeIncomingPayload(base, q, fileText)
  if (initial !== '') replaceAllDoc(initial, { addToHistory: false })
  applyParse()
  autoFormat()
  view.focus()
})

onBeforeUnmount(() => {
  if (parseTimer !== undefined) clearTimeout(parseTimer)
  if (tipTimer !== undefined) clearTimeout(tipTimer)
  if (searchTimer !== undefined) clearTimeout(searchTimer)
  themeObserver?.disconnect()
  themeObserver = undefined
  view?.destroy()
  view = null
  window.removeEventListener('gtools:flush-drafts', onFlushDrafts)
  if (saveTimer !== undefined) {
    clearTimeout(saveTimer)
    void persist()
  }
})

// 实时校验防抖 + 草稿防抖落盘
watch(text, () => {
  if (parseTimer !== undefined) clearTimeout(parseTimer)
  parseTimer = setTimeout(applyParse, PARSE_DEBOUNCE_MS)
  if (saveTimer !== undefined) clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    saveTimer = undefined
    void persist()
  }, SAVE_DEBOUNCE_MS)
})

watch([text, searchKeyword, searchCase], () => {
  if (!searchOpen.value) return
  if (searchTimer !== undefined) clearTimeout(searchTimer)
  searchTimer = setTimeout(recomputeMatches, SEARCH_DEBOUNCE_MS)
})

watch(errLine, (n) => {
  view?.dispatch({ effects: setErrorLine.of(n) })
})

watch([matches, currentMatch], () => {
  const v = view
  if (v === null) return
  v.dispatch({ effects: setSearchDecor.of(buildSearchDecorations(matches.value, currentMatch.value, v.state.doc.length)) })
})

// 搜索条 -------------------------------------------------------------------

function recomputeMatches(): void {
  searchTimer = undefined
  const { matches: ms, truncated } = findMatches(text.value, searchKeyword.value, searchCase.value)
  matches.value = ms
  matchesTruncated.value = truncated
  currentMatch.value = ms.length > 0 ? 0 : -1
  if (currentMatch.value >= 0) revealMatch()
}

function openSearch(): void {
  searchOpen.value = true
  if (view !== null) {
    const { from, to } = view.state.selection.main
    const sel = view.state.sliceDoc(from, to)
    if (sel !== '') searchKeyword.value = sel
  }
  recomputeMatches()
  void nextTick(() => {
    searchInputEl.value?.focus()
    searchInputEl.value?.select()
  })
}

// Esc 关搜索条必须被编辑器消费（keymap 返回 true 即 preventDefault）：宿主窗口级 Esc 会退出插件但尊重
// defaultPrevented（App.vue），不阻断就是「关搜索条 + 退出插件」双动作；搜索条已关时放行给宿主逐级退出
function closeSearch(): void {
  searchOpen.value = false
  matches.value = []
  matchesTruncated.value = false
  currentMatch.value = -1
  void nextTick(() => view?.focus())
}

function closeSearchIfOpen(): boolean {
  if (!searchOpen.value) return false
  closeSearch()
  return true
}

function nextMatch(): void {
  if (searchOpen.value) stepMatch(1)
  else openSearch()
}

function stepMatch(dir: 1 | -1): void {
  const len = matches.value.length
  if (len === 0) return
  const cur = currentMatch.value
  currentMatch.value = cur < 0 ? 0 : (cur + dir + len) % len
  rememberKeyword(searchKeyword.value)
  revealMatch()
}

// 不抢焦点：命中呈现靠搜索装饰，焦点留在搜索框才能连续 Enter 跳转
function revealMatch(): void {
  const v = view
  const m = matches.value[currentMatch.value]
  if (v === null || m === undefined) return
  v.dispatch({
    selection: { anchor: m.start, head: m.end },
    effects: EditorView.scrollIntoView(m.start, { y: 'center' })
  })
}

function onSearchKeydown(e: KeyboardEvent): void {
  if (e.isComposing) return
  if (e.key === 'Enter') {
    e.preventDefault()
    stepMatch(e.shiftKey ? -1 : 1)
  } else if (e.key === 'Escape') {
    e.preventDefault()
    closeSearch()
  }
}

function toggleSearchCase(): void {
  searchCase.value = !searchCase.value
  if (searchOpen.value) {
    if (searchTimer !== undefined) clearTimeout(searchTimer)
    recomputeMatches()
  }
}

// 工具动作 -------------------------------------------------------------------

// 等宽编辑器里 Tab 缩进两格（与格式化缩进一致，替换选区），不把焦点切走
function insertTwoSpaces(v: EditorView): void {
  v.dispatch(v.state.replaceSelection('  '), { scrollIntoView: true, userEvent: 'input' })
}

function onFoldAll(): void {
  const v = view
  if (v === null) return
  // 折叠信息来自语法树，大文档可能尚未解析完：先同步补齐再折
  ensureSyntaxTree(v.state, v.state.doc.length, 5000)
  foldAll(v)
}

function onUnfoldAll(): void {
  if (view !== null) unfoldAll(view)
}

/** 手动格式化/压缩允许预剥（宽松才合法时先 stripJsonc）；丢弃的注释/尾逗号可经撤销栈找回，flash 明示丢弃处数 */
function applyReformat(indent: number): void {
  const src = text.value
  let body = src
  let ignored = 0
  if (!parseJson(src).ok) {
    const s = stripJsonc(src)
    if (s.ignored > 0 && parseJson(s.text).ok) {
      body = s.text
      ignored = s.ignored
    }
  }
  const r = reformat(body, indent)
  if (!r.ok) {
    applyParse()
    jumpToError()
    flash(`格式化失败：第 ${r.error.line} 行 ${r.error.message}`)
    return
  }
  // 格式化保留折叠；压缩成单行后折叠只剩行内 {...} 占位，按产品口径直接重置
  replaceAllDoc(r.text, { keepFolds: indent !== 0 })
  applyParse()
  flash(
    ignored > 0
      ? `已${indent === 0 ? '压缩' : '格式化'}（丢弃 ${ignored} 处注释/尾逗号）`
      : indent === 0
        ? '已压缩'
        : '已格式化（2 空格缩进）'
  )
}

function onFormat(): void {
  applyReformat(2)
}

function onMinify(): void {
  applyReformat(0)
}

function onValidate(): void {
  applyParse()
  if (status.value.state === 'error') {
    jumpToError()
    flash('校验失败：已定位到出错位置')
  } else if (status.value.state === 'ok') {
    flash(status.value.ignored > 0 ? `✓ JSON 有效（已忽略 ${status.value.ignored} 处注释/尾逗号）` : '✓ JSON 有效')
  } else {
    flash('内容为空')
  }
}

function onClear(): void {
  replaceAllDoc('')
  applyParse()
  view?.focus()
}

async function onCopy(): Promise<void> {
  if (text.value === '') {
    flash('内容为空')
    return
  }
  try {
    await props.ctx.host.clipboard.writeText(text.value)
    flash(`已复制 ${text.value.length} 字符`)
  } catch {
    flash('复制失败')
  }
}

function onEscapeJson(): void {
  if (text.value === '') {
    flash('内容为空')
    return
  }
  replaceAllDoc(escapeJsonString(text.value))
  flash('已转义为 JSON 字符串字面量')
}

function onUnescapeJson(): void {
  const out = unescapeJsonString(text.value)
  if (out === null) {
    flash('不是单个 JSON 字符串字面量，未改写')
    return
  }
  replaceAllDoc(out)
  flash('已还原字符串内容')
}

function onDecodeUnicode(): void {
  const out = decodeUnicodeEscapes(text.value)
  if (out === text.value) {
    flash('未发现 \\uXXXX 转义')
    return
  }
  replaceAllDoc(out)
  flash('已把 \\uXXXX 转为字符')
}

async function onCopyPath(): Promise<void> {
  const p = cursorPath.value
  if (p === null) {
    flash('光标处未定位到 JSON 路径')
    return
  }
  try {
    await props.ctx.host.clipboard.writeText(p)
    flash(`已复制 ${p}`)
  } catch {
    flash('复制失败')
  }
}
</script>

<template>
  <div class="json-editor">
    <div class="toolbar">
      <span class="name">{{ ctx.manifest.icon }} JSON 编辑器</span>
      <span v-if="demoMode" class="demo-badge" title="当前展示稳定示例数据（deep-link demo 态，编辑不落盘）">
        示例数据
      </span>
      <button class="btn primary" title="以 2 空格缩进重新排版（含注释/尾逗号时剥除并明示）" @click="onFormat">
        格式化
      </button>
      <button class="btn" title="去掉所有多余空白（含注释/尾逗号时剥除并明示）" @click="onMinify">压缩</button>
      <button class="btn" title="立即校验并定位错误" @click="onValidate">校验</button>
      <button class="btn" title="整文转为带引号的 JSON 字符串字面量" @click="onEscapeJson">转义</button>
      <button class="btn" title="整文恰为单个 JSON 字符串字面量时还原其内容" @click="onUnescapeJson">去转义</button>
      <button class="btn" title="把 \uXXXX 转义还原为字符（代理对合并）" @click="onDecodeUnicode">U→中</button>
      <button class="btn" title="查找（Ctrl+F，Enter/Shift+Enter 跳转，Esc 关闭）" @click="openSearch">搜索</button>
      <button class="btn" title="折叠全部对象/数组节点（Ctrl+Alt+[）" @click="onFoldAll">全部折叠</button>
      <button class="btn" title="展开全部已折叠节点（Ctrl+Alt+]）" @click="onUnfoldAll">全部展开</button>
      <button class="btn" @click="onClear">清空</button>
      <span class="spacer"></span>
      <span class="tip" :title="tip">{{ tip }}</span>
      <button class="btn" :disabled="text === ''" @click="onCopy">复制</button>
      <button class="btn" @click="loadSample">载入示例</button>
    </div>

    <div v-if="searchOpen" class="searchbar">
      <input
        ref="searchInputEl"
        v-model="searchKeyword"
        class="search-input"
        type="text"
        spellcheck="false"
        placeholder="查找…"
        :list="FIND_HISTORY_LIST_ID"
        @keydown="onSearchKeydown"
      />
      <datalist :id="FIND_HISTORY_LIST_ID">
        <option v-for="h in findHistory" :key="h" :value="h" />
      </datalist>
      <span class="search-count" :title="matchesTruncated ? `命中过多，仅标记前 ${matches.length} 处` : ''">
        {{ matchCountLabel }}
      </span>
      <button class="btn sm" :class="{ active: searchCase }" title="区分大小写" @click="toggleSearchCase">
        Aa
      </button>
      <button class="btn sm" title="上一个（Shift+Enter）" :disabled="matches.length === 0" @click="stepMatch(-1)">
        ↑
      </button>
      <button class="btn sm" title="下一个（Enter / F3）" :disabled="matches.length === 0" @click="stepMatch(1)">
        ↓
      </button>
      <button class="btn sm" title="关闭（Esc，还焦编辑器）" @click="closeSearch">×</button>
    </div>

    <section class="editor-pane">
      <div ref="editorHostEl" class="cm-host"></div>
    </section>

    <footer class="statusbar" :class="status.state">
      <button
        v-if="status.state === 'error'"
        class="err-msg"
        title="点击定位到出错位置"
        @click="jumpToError"
      >
        ✗ 第 {{ status.error.line }} 行 第 {{ status.error.column }} 列：{{ status.error.message }}
      </button>
      <span v-else-if="status.state === 'ok'" class="ok-msg">
        ✓ JSON 有效<template v-if="status.ignored > 0"> · 已忽略 {{ status.ignored }} 处注释/尾逗号</template
        ><template v-if="status.dupKeys > 0"> · 重复键 {{ status.dupKeys }} 处（格式化保留最后值）</template>
      </span>
      <span v-else class="idle-msg">输入或粘贴 JSON，自动格式化；Ctrl+F 搜索</span>
      <span class="spacer"></span>
      <button
        v-if="cursorPath !== null"
        class="path-btn"
        :title="`复制光标处路径 ${cursorPath}`"
        @click="onCopyPath"
      >
        {{ cursorPath }}
      </button>
      <span class="meta">{{ lineCount }} 行 · {{ text.length }} 字符</span>
    </footer>
  </div>
</template>

<style scoped>
.json-editor {
  height: 100%;
  display: flex;
  flex-direction: column;
  gap: var(--sp-2);
  min-height: 0;
  font-size: var(--fs-title);
}
/* 插件态 minWidth 520（App.vue）而按钮全 flex:none：溢出靠换行兜底，不许顶穿面板边框 */
.toolbar {
  flex: none;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--sp-2);
  row-gap: var(--sp-1);
  min-height: 40px;
}
.name {
  color: var(--fg);
  font-size: var(--fs-title);
  font-weight: 600;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  white-space: nowrap;
}
.demo-badge {
  flex: none;
  padding: 2px var(--sp-2);
  border-radius: var(--r-sm);
  background: var(--bg-raised);
  color: var(--warn);
  font-size: var(--fs-foot);
  white-space: nowrap;
  cursor: default;
}
.btn {
  flex: none;
  height: 32px;
  padding: 0 14px;
  border: 1px solid var(--border);
  border-radius: var(--r-md);
  background: transparent;
  color: var(--fg);
  font-size: var(--fs-sub);
  cursor: pointer;
}
.btn.sm {
  height: 26px;
  padding: 0 8px;
}
.btn:hover:not(:disabled) {
  background: var(--hover);
}
.btn.primary {
  border-color: var(--accent);
  background: var(--accent);
  color: var(--on-accent);
}
.btn.active {
  border-color: var(--accent);
  background: var(--accent-dim);
  color: var(--accent);
}
.btn:disabled {
  opacity: 0.45;
  cursor: default;
}
.spacer {
  flex: 1;
  min-width: 0;
}
.tip {
  color: var(--fg-dim);
  font-size: var(--fs-sub);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.searchbar {
  flex: none;
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  height: 32px;
}
.search-input {
  flex: 0 1 220px;
  min-width: 120px;
  height: 28px;
  padding: 0 var(--sp-2);
  border: 1px solid var(--border);
  border-radius: var(--r-md);
  background: var(--fill-well);
  color: var(--fg);
  font-size: var(--fs-sub);
  outline: none;
}
.search-input:focus {
  border-color: var(--accent);
}
.search-count {
  flex: none;
  min-width: 48px;
  text-align: center;
  color: var(--fg-dim);
  font-size: var(--fs-foot);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
/* 单 pane 单底色：透明/玻璃主题下 --border 是半透明色，多层半透明底叠加会让 1px 边框视觉重影，
   行号/折叠槽不要独立底色，只以一条 border-right 分区 */
.editor-pane {
  flex: 1;
  min-height: 0;
  display: flex;
  border: 1px solid var(--border);
  border-radius: var(--r-md);
  overflow: hidden;
  background: var(--bg);
}
/* CodeMirror 自身的 .cm-* 样式写在 logic/cm-theme.ts（动态 DOM，scoped 打不到）；这里只管容器尺寸 */
.cm-host {
  flex: 1;
  min-width: 0;
  height: 100%;
}
.statusbar {
  flex: none;
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  height: 30px;
  font-size: var(--fs-foot);
  color: var(--fg-dim);
}
.err-msg {
  border: none;
  padding: 2px var(--sp-2);
  border-radius: var(--r-sm);
  background: var(--bg-raised);
  color: var(--danger);
  font-size: var(--fs-foot);
  cursor: pointer;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.err-msg:hover {
  background: var(--hover);
}
.statusbar.error .meta {
  color: var(--danger);
}
.ok-msg {
  color: var(--ok);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.idle-msg {
  color: var(--fg-dim);
}
.path-btn {
  flex: none;
  max-width: 40%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  border: none;
  padding: 2px var(--sp-2);
  border-radius: var(--r-sm);
  background: transparent;
  color: var(--accent);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: var(--fs-foot);
  cursor: copy;
}
.path-btn:hover {
  background: var(--hover);
}
.meta {
  flex: none;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
</style>
