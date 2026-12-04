import {
  Compartment,
  EditorState,
  Prec,
  RangeSet,
  StateEffect,
  StateField,
  type Extension,
  type Text,
  type Transaction,
  type TransactionSpec
} from '@codemirror/state'
import {
  EditorView,
  Decoration,
  GutterMarker,
  drawSelection,
  highlightActiveLine,
  keymap,
  lineNumberMarkers,
  lineNumbers,
  placeholder,
  type DecorationSet,
  type ViewUpdate
} from '@codemirror/view'
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands'
import { bracketMatching, codeFolding, foldGutter, foldKeymap } from '@codemirror/language'
import { json } from '@codemirror/lang-json'
import { isDarkTheme, themeExtension } from './cm-theme'

export interface ExtensionDeps {
  onDocChanged(doc: string): void
  onSelectionChanged(head: number): void
  openSearch(): void
  nextMatch(): void
  closeSearchIfOpen(): boolean
  insertTwoSpaces(view: EditorView): void
  pasteFilter(tr: Transaction): TransactionSpec | Transaction
  /** 供 index.vue 检测 input.paste.skip 做 flash */
  onTransaction(u: ViewUpdate): void
}

/** 行号（1 起）为 null 表示无错误行 */
export const setErrorLine = StateEffect.define<number | null>()
export const setSearchDecor = StateEffect.define<DecorationSet>()

const PLACEHOLDER = '输入或粘贴 JSON，自动格式化；Ctrl+F 搜索'

const ARROW_OPEN =
  '<svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><path d="M3 4.5l3 3 3-3" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>'
const ARROW_CLOSED =
  '<svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><path d="M4.5 3l3 3-3 3" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>'

function foldMarkerDOM(open: boolean): HTMLElement {
  const span = document.createElement('span')
  span.className = open ? 'cm-foldMarker cm-foldMarker-open' : 'cm-foldMarker cm-foldMarker-closed'
  span.title = open ? '折叠' : '展开'
  span.innerHTML = open ? ARROW_OPEN : ARROW_CLOSED
  return span
}

class ErrorMarker extends GutterMarker {
  elementClass = 'cm-errorGutter'
}

const errorMarker = new ErrorMarker()
const errorLineDeco = Decoration.line({ class: 'cm-errorLine' })

interface ErrorLineState {
  line: number | null
  decos: DecorationSet
  gutter: RangeSet<GutterMarker>
}

function errorLineState(line: number | null, doc: Text): ErrorLineState {
  if (line === null || line < 1 || line > doc.lines) {
    return { line, decos: Decoration.none, gutter: RangeSet.empty }
  }
  const pos = doc.line(line).from
  return {
    line,
    decos: Decoration.set([errorLineDeco.range(pos)]),
    gutter: RangeSet.of([errorMarker.range(pos)])
  }
}

const errorLineField = StateField.define<ErrorLineState>({
  create: (state) => errorLineState(null, state.doc),
  update: (prev, tr) => {
    let line = prev.line
    for (const e of tr.effects) if (e.is(setErrorLine)) line = e.value
    // 文档变了同一行号落在别的位置须重算；解析防抖期内行号仍是旧的（与旧版按行号标红的口径一致）
    return line === prev.line && !tr.docChanged ? prev : errorLineState(line, tr.newDoc)
  },
  provide: (f) => [
    EditorView.decorations.from(f, (s) => s.decos),
    lineNumberMarkers.from(f, (s) => s.gutter)
  ]
})

const searchDecorField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update: (decos, tr) => {
    for (const e of tr.effects) if (e.is(setSearchDecor)) decos = e.value
    // 命中重算有防抖，期间旧标记随编辑平移（与旧版一致：短暂残留而非清空）
    return tr.docChanged ? decos.map(tr.changes) : decos
  },
  provide: (f) => EditorView.decorations.from(f)
})

export function createExtensions(deps: ExtensionDeps, themeCompartment: Compartment): Extension {
  return [
    themeCompartment.of(themeExtension(isDarkTheme())),
    lineNumbers(),
    highlightActiveLine(),
    drawSelection(),
    history(),
    keymap.of(historyKeymap),
    keymap.of(defaultKeymap),
    json(),
    bracketMatching(),
    codeFolding({
      preparePlaceholder: (state, range) =>
        range.from > 0 && state.doc.sliceString(range.from - 1, range.from) === '[' ? '[...]' : '{...}',
      placeholderDOM: (_view, onclick, prepared) => {
        const span = document.createElement('span')
        span.className = 'cm-foldPlaceholder'
        span.textContent = typeof prepared === 'string' ? prepared : '{...}'
        span.title = '展开折叠内容'
        span.setAttribute('aria-label', '展开折叠内容')
        span.onclick = onclick
        return span
      }
    }),
    foldGutter({
      markerDOM: foldMarkerDOM,
      // 吞掉 mousedown 默认行为：点击非聚焦的槽会把焦点从编辑区夺走（click 仍触发内置折叠切换）
      domEventHandlers: { mousedown: () => true }
    }),
    keymap.of(foldKeymap),
    placeholder(PLACEHOLDER),
    // 命中即 preventDefault，满足宿主窗口级 Esc/Cmd+D 只在未消费时接管
    Prec.high(
      keymap.of([
        {
          key: 'Mod-f',
          run: () => {
            deps.openSearch()
            return true
          }
        },
        {
          key: 'F3',
          run: () => {
            deps.nextMatch()
            return true
          }
        },
        { key: 'Escape', run: () => deps.closeSearchIfOpen() },
        {
          key: 'Tab',
          // 非字符键 CM6 不做 shift 回退，Shift+Tab 须显式绑定，否则焦点跳去工具栏
          shift: (v) => {
            deps.insertTwoSpaces(v)
            return true
          },
          run: (view) => {
            deps.insertTwoSpaces(view)
            return true
          }
        }
      ])
    ),
    EditorState.transactionFilter.of((tr) => deps.pasteFilter(tr)),
    errorLineField,
    searchDecorField,
    EditorView.updateListener.of((u) => {
      if (u.docChanged) deps.onDocChanged(u.state.doc.toString())
      if (u.selectionSet) deps.onSelectionChanged(u.state.selection.main.head)
      deps.onTransaction(u)
    })
  ]
}
