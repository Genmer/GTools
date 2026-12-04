import { describe, expect, it } from 'vitest'
import { EditorState, Transaction, type TransactionSpec } from '@codemirror/state'
import { history, redoDepth, undo, undoDepth } from '@codemirror/commands'

// index.vue replaceAllDoc 的程序化载入（初始草稿/载入示例/随后的自动格式化）依赖 addToHistory 注解
// 不进撤销栈：否则无编辑时 Cmd+Z 会把刚载入的文档整段撤空，再被 500ms 草稿防抖落盘成空草稿。
// 注意 @codemirror/state 6.7 的 TransactionSpec 没有 addToHistory 字段，spec 里写会被静默忽略，只能走注解
const loaded = EditorState.create({ doc: '', extensions: [history()] })

function load(state: EditorState, skipHistory: boolean, text = '{"a":1}'): EditorState {
  const spec: TransactionSpec = {
    changes: { from: 0, to: state.doc.length, insert: text },
    selection: { anchor: 0 },
    ...(skipHistory ? { annotations: Transaction.addToHistory.of(false) } : {})
  }
  return state.update(spec).state
}

/** undo/redo 是 Command（收 view 形状的 {state, dispatch}），node 下手工回灌 */
function run(cmd: (target: { state: EditorState; dispatch: (tr: Transaction) => void }) => boolean, state: EditorState): EditorState {
  let next = state
  expect(cmd({ state, dispatch: (tr) => (next = tr.state) })).toBe(true)
  return next
}
describe('addToHistory 注解：程序化载入不进撤销栈', () => {
  it('整文替换带 Transaction.addToHistory.of(false) 后 undoDepth / redoDepth 都是 0', () => {
    const state = load(loaded, true)
    expect(state.doc.toString()).toBe('{"a":1}')
    expect(undoDepth(state)).toBe(0)
    expect(redoDepth(state)).toBe(0)
  })

  it('不带注解则记为一步：undo 回到空文档（回归对照）', () => {
    const state = load(loaded, false)
    expect(undoDepth(state)).toBe(1)
    expect(run(undo, state).doc.toString()).toBe('')
  })

  it('载入后再编辑：undo 只撤编辑、回到载入内容，不会撤到空文档', () => {
    const typed = load(loaded, true).update({ changes: { from: 7, insert: '\n' }, userEvent: 'input.type' }).state
    expect(undoDepth(typed)).toBe(1)
    expect(run(undo, typed).doc.toString()).toBe('{"a":1}')
  })

  it('挂载序列：初始载入 → 自动格式化 两次程序化整文替换都不进栈，随后 undo 无可撤、输入后 undo 回到格式化文本', () => {
    const formatted = '{\n  "a": 1\n}'
    const mounted = load(load(loaded, true), true, formatted)
    expect(mounted.doc.toString()).toBe(formatted)
    expect(undoDepth(mounted)).toBe(0)
    expect(redoDepth(mounted)).toBe(0)
    expect(undo({ state: mounted, dispatch: () => {} })).toBe(false)
    const typed = mounted.update({ changes: { from: mounted.doc.length, insert: ' ' }, userEvent: 'input.type' }).state
    expect(undoDepth(typed)).toBe(1)
    expect(run(undo, typed).doc.toString()).toBe(formatted)
  })
})
