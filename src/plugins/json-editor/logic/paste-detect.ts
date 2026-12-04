import type { Transaction, TransactionSpec } from '@codemirror/state'

/** 整次粘贴恰好落入空文档（单处变更 + 旧文档纯空白）才自动格式化：已有内容时拼接结果多半非法 */
export function isWholePasteIntoEmpty(tr: Transaction): boolean {
  if (!tr.isUserEvent('input.paste') || !tr.docChanged) return false
  let changes = 0
  tr.changes.iterChanges(() => {
    changes++
  })
  return changes === 1 && tr.startState.doc.toString().trim() === ''
}

export interface PasteFilterDeps {
  /** 可展开则返回格式化文本，否则原样返回 */
  expand(text: string): string
  /** 超限不自动格式化（防大文本同步 parse 卡顿） */
  max: number
}

/**
 * transactionFilter 返回的 spec 会整体替换原事务，userEvent 等注解不自动继承，须重述
 * （后缀供 updateListener 区分 flash；isUserEvent 按点分段前缀匹配，仍命中 input.paste）
 */
export function createPasteFilter(deps: PasteFilterDeps): (tr: Transaction) => TransactionSpec | Transaction {
  return (tr) => {
    if (!isWholePasteIntoEmpty(tr)) return tr
    const pasted = tr.newDoc.toString()
    if (pasted.length > deps.max) {
      return {
        changes: tr.changes,
        selection: tr.selection,
        scrollIntoView: tr.scrollIntoView,
        userEvent: 'input.paste.skip'
      }
    }
    const formatted = deps.expand(pasted)
    if (formatted === pasted) return tr
    // changes 的位置相对事务起点文档（粘贴前的空白），不是 newDoc
    return {
      changes: { from: 0, to: tr.startState.doc.length, insert: formatted },
      selection: { anchor: 0 },
      scrollIntoView: tr.scrollIntoView,
      userEvent: 'input.paste.autoformat'
    }
  }
}
