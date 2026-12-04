import { describe, expect, it } from 'vitest'
import { EditorState, type Transaction, type TransactionSpec } from '@codemirror/state'
import { history, redo, undo, undoDepth } from '@codemirror/commands'
import { createPasteFilter, isWholePasteIntoEmpty } from '../../../../src/plugins/json-editor/logic/paste-detect'

function stateWith(filter: (tr: Transaction) => TransactionSpec | Transaction, doc = '  \n '): EditorState {
  return EditorState.create({ doc, extensions: [EditorState.transactionFilter.of(filter)] })
}

/** 仿 CM6 doPaste：替换选区 + input.paste + scrollIntoView */
function paste(state: EditorState, insert: string): Transaction {
  return state.update({ changes: { from: 0, to: state.doc.length, insert }, userEvent: 'input.paste', scrollIntoView: true })
}

const expand = (t: string): string => (t.trim().startsWith('{') ? JSON.stringify(JSON.parse(t), null, 2) : t)

describe('isWholePasteIntoEmpty', () => {
  const probe = (spec: TransactionSpec, doc = ' \n '): Transaction => {
    let seen: Transaction | null = null
    const state = EditorState.create({
      doc,
      extensions: [EditorState.transactionFilter.of((tr) => { seen = tr; return tr })]
    })
    state.update(spec)
    return seen as unknown as Transaction
  }

  it('空文档（纯空白）整篇粘贴：单处变更即命中', () => {
    expect(isWholePasteIntoEmpty(probe({ changes: { from: 0, to: 3, insert: '{"a":1}' }, userEvent: 'input.paste' }))).toBe(true)
    expect(isWholePasteIntoEmpty(probe({ changes: { from: 0, insert: '{"a":1}' }, userEvent: 'input.paste' }))).toBe(true)
  })

  it('长度为 0 的空文档同样命中', () => {
    expect(isWholePasteIntoEmpty(probe({ changes: { from: 0, insert: '{}' }, userEvent: 'input.paste' }, ''))).toBe(true)
  })

  it('已有内容 / 非 paste 事件 / 多处变更 / 无变更 都不命中', () => {
    expect(isWholePasteIntoEmpty(probe({ changes: { from: 3, insert: 'x' }, userEvent: 'input.paste' }, 'abc'))).toBe(false)
    expect(isWholePasteIntoEmpty(probe({ changes: { from: 0, insert: 'x' }, userEvent: 'input.type' }))).toBe(false)
    expect(isWholePasteIntoEmpty(probe({ changes: [{ from: 0, insert: 'x' }, { from: 2, insert: 'y' }], userEvent: 'input.paste' }))).toBe(false)
    expect(isWholePasteIntoEmpty(probe({ selection: { anchor: 1 }, userEvent: 'input.paste' }))).toBe(false)
  })
})

describe('createPasteFilter', () => {
  it('空文档粘贴 JSON：整文替换为格式化文本、光标归零，userEvent 重述为 input.paste.autoformat', () => {
    const tr = paste(stateWith(createPasteFilter({ expand, max: 1_048_576 })), '{"a":1,"b":[1,2]}')
    expect(tr.newDoc.toString()).toBe('{\n  "a": 1,\n  "b": [\n    1,\n    2\n  ]\n}')
    expect(tr.isUserEvent('input.paste')).toBe(true)
    expect(tr.isUserEvent('input.paste.autoformat')).toBe(true)
    expect(tr.selection?.main.head).toBe(0)
    expect(tr.scrollIntoView).toBe(true)
    expect(tr.startState.doc.toString()).toBe('  \n ')
  })

  it('CM6 不自动继承 userEvent：filter 返回的 spec 不重述时 input.paste 丢失（重述是必需的）', () => {
    const tr = paste(
      stateWith((t) => ({
        changes: { from: 0, to: t.startState.doc.length, insert: t.newDoc.toString() },
        selection: t.selection,
        scrollIntoView: t.scrollIntoView
      })),
      '{"a":1}'
    )
    expect(tr.isUserEvent('input.paste')).toBe(false)
  })

  it('超限：原 changes 保留、不格式化，userEvent 重述为 input.paste.skip（仍命中 input.paste）', () => {
    const tr = paste(stateWith(createPasteFilter({ expand, max: 5 })), '{"a":1,"b":2}')
    expect(tr.newDoc.toString()).toBe('{"a":1,"b":2}')
    expect(tr.isUserEvent('input.paste')).toBe(true)
    expect(tr.isUserEvent('input.paste.skip')).toBe(true)
    expect(tr.isUserEvent('input.paste.autoformat')).toBe(false)
    expect(tr.scrollIntoView).toBe(true)
  })

  it('不可展开（非 JSON）或已有内容：原事务原样放行', () => {
    const tr = paste(stateWith(createPasteFilter({ expand, max: 1_048_576 })), 'hello')
    expect(tr.newDoc.toString()).toBe('hello')
    expect(tr.isUserEvent('input.paste')).toBe(true)
    expect(tr.isUserEvent('input.paste.skip')).toBe(false)
    const keep = stateWith(createPasteFilter({ expand, max: 1_048_576 }), '[1,')
    const tr2 = keep.update({ changes: { from: 3, insert: '2]' }, userEvent: 'input.paste' })
    expect(tr2.newDoc.toString()).toBe('[1,2]')
    expect(tr2.isUserEvent('input.paste.skip')).toBe(false)
    expect(tr2.isUserEvent('input.paste.autoformat')).toBe(false)
  })

  it('光标落在空白中间粘贴（不替换整篇）：changes 以起始文档为基准，残留空白一并被格式化文本取代', () => {
    const tr = stateWith(createPasteFilter({ expand, max: 1_048_576 }), ' \n ').update({
      changes: { from: 1, to: 1, insert: '{"a":1}' },
      userEvent: 'input.paste'
    })
    const formatted = '{\n  "a": 1\n}'
    expect(tr.newDoc.toString()).toBe(formatted)
    const ranges: [number, number, number, number][] = []
    tr.changes.iterChangedRanges((fromA, toA, fromB, toB) => ranges.push([fromA, toA, fromB, toB]))
    expect(ranges).toEqual([[0, 3, 0, formatted.length]])
    expect(tr.selection?.main.head).toBe(0)
  })
})

/** node 下无 EditorView：撤销/重做命令只依赖 {state, dispatch}，history 的 pop 直接给出 Transaction（filter:false 不过滤器） */
function run(
  cmd: (target: { state: EditorState; dispatch: (tr: Transaction) => void }) => boolean,
  state: EditorState
): EditorState {
  let next = state
  const ok = cmd({ state, dispatch: (tr) => {
    next = tr.state
  } })
  return ok ? next : state
}

describe('createPasteFilter 撤销栈', () => {
  const historyWith = (filter: (tr: Transaction) => TransactionSpec | Transaction): EditorState =>
    EditorState.create({ doc: '  \n ', extensions: [history(), EditorState.transactionFilter.of(filter)] })

  it('经 history() 记为一步：格式化后 undoDepth 为 1，undo 一步回到粘贴前的空白文档，redo 回到格式化文本', () => {
    const after = paste(historyWith(createPasteFilter({ expand, max: 1_048_576 })), '{"a":1,"b":[1,2]}').state
    const formatted = after.doc.toString()
    expect(undoDepth(after)).toBe(1)
    const undone = run(undo, after)
    expect(undone.doc.toString()).toBe('  \n ')
    expect(undoDepth(undone)).toBe(0)
    const redone = run(redo, undone)
    expect(redone.doc.toString()).toBe(formatted)
    expect(undoDepth(redone)).toBe(1)
  })

  it('超限 skip 路径（spec 重述 changes）同样只记一步撤销，undo 回到空白文档', () => {
    const after = paste(historyWith(createPasteFilter({ expand, max: 5 })), '{"a":1,"b":2}').state
    expect(undoDepth(after)).toBe(1)
    expect(run(undo, after).doc.toString()).toBe('  \n ')
  })
})
