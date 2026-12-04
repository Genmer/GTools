import { EditorView } from '@codemirror/view'
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { tags } from '@lezer/highlight'
import type { Extension } from '@codemirror/state'

// CM6 的 DOM 由其动态创建，scoped 样式打不到：编辑器全部视觉在此用 var() 声明（两主题共用一套 token）
const MONO = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'

const highlightStyle = HighlightStyle.define([
  { tag: tags.propertyName, color: 'var(--accent)', fontWeight: '500' },
  { tag: tags.string, color: 'var(--ok)' },
  { tag: tags.number, color: 'var(--warn)' },
  { tag: [tags.bool, tags.null], color: 'var(--danger)', fontWeight: '500' },
  { tag: tags.comment, color: 'var(--fg-dim)', fontStyle: 'italic' },
  { tag: [tags.separator, tags.bracket], color: 'var(--fg-dim)' }
])

/** 主题由 html[data-theme] 决定（主窗 App.vue 与独立窗 DetachedHost 都写它），两窗同一判定 */
export function isDarkTheme(): boolean {
  return document.documentElement.dataset.theme === 'dark'
}

export function themeExtension(dark: boolean): Extension {
  return [
    EditorView.theme(
      {
        '&': { height: '100%', color: 'var(--fg)', backgroundColor: 'var(--bg)' },
        '&.cm-focused': { outline: 'none' },
        '& .cm-scroller': {
          fontFamily: MONO,
          fontSize: '13px',
          lineHeight: '22px',
          overflow: 'auto'
        },
        '& .cm-scroller::-webkit-scrollbar': { width: '10px', height: '10px' },
        '& .cm-scroller::-webkit-scrollbar-thumb': {
          backgroundColor: 'var(--scrollbar-thumb)',
          backgroundClip: 'content-box',
          border: '2px solid transparent',
          borderRadius: '5px'
        },
        '& .cm-scroller::-webkit-scrollbar-thumb:hover': { backgroundColor: 'var(--scrollbar-thumb-hover)' },
        '& .cm-scroller::-webkit-scrollbar-track': { background: 'transparent' },
        // 外壳 body 是 user-select:none（contenteditable 不同于 textarea 不豁免），编辑区必须显式放开
        '& .cm-content': { padding: '8px 0', caretColor: 'var(--accent)', userSelect: 'text' },
        '& .cm-line': { padding: '0 12px', tabSize: '2' },
        '& .cm-gutters': {
          backgroundColor: 'var(--bg)',
          color: 'var(--fg-dim)',
          border: 'none',
          borderRight: '1px solid var(--border)'
        },
        '& .cm-lineNumbers .cm-gutterElement': {
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'flex-end',
          minWidth: '44px',
          padding: '0 8px 0 12px',
          fontSize: 'var(--fs-foot)',
          color: 'var(--fg-dim)'
        },
        '& .cm-lineNumbers .cm-errorGutter': { color: 'var(--danger)', fontWeight: '700' },
        // 行装饰与 .cm-activeLine 同在 .cm-line 上，提高特异性保证错误行底色不被当前行盖掉
        '& .cm-line.cm-errorLine': { backgroundColor: 'var(--danger-dim)' },
        // 折叠槽：行号右侧 18px，箭头是内联 SVG（currentColor 取色）
        '& .cm-foldGutter .cm-gutterElement': {
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: '18px'
        },
        '& .cm-foldMarker': {
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: '14px',
          height: '14px',
          color: 'var(--fg-dim)',
          cursor: 'pointer'
        },
        '& .cm-foldMarker:hover': { color: 'var(--fg)' },
        '& .cm-foldPlaceholder': {
          display: 'inline-block',
          margin: '0 var(--sp-1)',
          padding: '0 var(--sp-1)',
          border: '1px solid var(--border)',
          borderRadius: 'var(--r-sm)',
          backgroundColor: 'var(--bg-raised)',
          color: 'var(--fg-dim)',
          fontSize: 'var(--fs-foot)',
          lineHeight: '18px',
          cursor: 'pointer'
        },
        '& .cm-activeLine': { backgroundColor: 'var(--hover)' },
        '& .cm-activeLineGutter': { color: 'var(--fg)' },
        '& .cm-selectionBackground': { backgroundColor: 'var(--active-row)' },
        '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground': {
          backgroundColor: 'var(--active-row)'
        },
        '& .cm-cursor, & .cm-dropCursor': { borderLeftColor: 'var(--accent)', borderLeftWidth: '2px' },
        '&.cm-focused .cm-matchingBracket': { backgroundColor: 'var(--accent-dim)' },
        '&.cm-focused .cm-nonmatchingBracket': { backgroundColor: 'var(--danger-dim)' },
        // 语法高亮是 Prec.high 的 mark，生成的 span 在当前命中内侧且自带 color，须连内层 span 一起压成反白
        '& .cm-searchHit': { backgroundColor: 'var(--accent-dim)' },
        '& .cm-searchHitCurrent, & .cm-searchHitCurrent span': {
          backgroundColor: 'var(--accent)',
          color: 'var(--on-accent)'
        },
        '& .cm-placeholder': { color: 'var(--fg-dim)' }
      },
      { dark }
    ),
    syntaxHighlighting(highlightStyle)
  ]
}
