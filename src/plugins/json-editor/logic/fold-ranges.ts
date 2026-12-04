import { EditorState, type StateEffect } from '@codemirror/state'
import { foldEffect, foldedRanges } from '@codemirror/language'
import { pathAt } from './json'

export interface FoldRange {
  from: number
  to: number
}

/** 格式化后重定位的文本上限：超出直接放弃保留折叠（整文扫描 + 逐容器路径比对的成本护栏） */
const RELOCATE_MAX_LEN = 200_000

/** 折叠区 from 是开括号之后（foldInside 取首个子节点末尾），容器自身的路径要问开括号处；
 *  与 relocateFolds 同一长度护栏，超长时不在每折叠区一次 pathAt 上白算 */
export function snapshotFoldsByPath(state: EditorState, text: string): string[] {
  if (text.length > RELOCATE_MAX_LEN) return []
  const paths: string[] = []
  foldedRanges(state).between(0, state.doc.length, (from) => {
    const p = pathAt(text, from - 1)
    if (p !== null) paths.push(p)
  })
  return paths
}

// 与 json.ts 的 pathSegment 同构（那边私有）：简单键点号连接，特殊键退回 ["转义"]
function isSimpleKey(key: string): boolean {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)
}

function pathSegment(path: string, key: string): string {
  return isSimpleKey(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`
}

interface Frame {
  path: string
  /** 开括号下标 */
  start: number
  isArr: boolean
  /** 数组元素游标 */
  index: number
  /** 对象：当前键对应值的路径 */
  valuePath: string | null
  /** 0 开括号后（键或值 / 闭括号） / 1 冒号 / 2 值 / 3 逗号或闭括号 / 4 逗号后（键或值，不许再闭合） */
  state: 0 | 1 | 2 | 3 | 4
  hit: boolean
}

/**
 * 格式化后的文本里按 JSONPath 重新定位容器：单次扫描维护路径栈（逐容器调 pathAt 是 O(容器数×文本长)），
 * 命中给 foldInside 语义的 {from: 开括号+1, to: 闭括号}；同路径多候选取第一个；
 * 文本非严格 JSON 或超限返回空，交给调用方静默放弃
 */
export function relocateFolds(text: string, paths: readonly string[]): FoldRange[] {
  if (paths.length === 0 || text.length > RELOCATE_MAX_LEN) return []
  const wanted = new Set(paths)
  const taken = new Set<string>()
  const out: FoldRange[] = []
  const n = text.length
  const stack: Frame[] = []
  // 下一个开始解析的值的路径：顶层 $，容器内由父帧授予
  let pending: string | null = '$'
  let i = 0

  const readString = (): string | null => {
    i++ // 开引号
    let s = ''
    for (;;) {
      if (i >= n) return null
      const c = text[i]
      if (c === '"') {
        i++
        return s
      }
      if (c === '\\') {
        i++
        const e = text[i]
        if (e === undefined) return null
        if (e === 'u') {
          const hex = text.slice(i + 1, i + 5)
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null
          s += String.fromCharCode(parseInt(hex, 16))
          i += 5
        } else if (e === '"' || e === '\\' || e === '/' || e === 'b' || e === 'f' || e === 'n' || e === 'r' || e === 't') {
          s += e === 'b' ? '\b' : e === 'f' ? '\f' : e === 'n' ? '\n' : e === 'r' ? '\r' : e === 't' ? '\t' : e
          i++
        } else {
          return null
        }
        continue
      }
      s += c
      i++
    }
  }

  const skipScalar = (c: string): boolean => {
    if (c === '"') return readString() !== null
    if (c === '-' || (c >= '0' && c <= '9')) {
      while (i < n && /[-+0-9.eE]/.test(text[i])) i++
      return true
    }
    while (i < n && /[a-z]/.test(text[i])) i++
    return true
  }

  while (i < n) {
    const c = text[i]
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
      i++
      continue
    }
    if (pending !== null) {
      if (c === '{' || c === '[') {
        const hit = wanted.has(pending) && !taken.has(pending)
        if (hit) taken.add(pending)
        stack.push({ path: pending, start: i, isArr: c === '[', index: 0, valuePath: null, state: 0, hit })
        i++
      } else if (c === '"' || c === '-' || (c >= '0' && c <= '9') || c === 't' || c === 'f' || c === 'n') {
        if (!skipScalar(c)) return []
      } else {
        return []
      }
      pending = null
      continue
    }
    const top = stack[stack.length - 1]
    // 顶层值已结束后还有非空白内容
    if (top === undefined) return []
    if (c === '}' || c === ']') {
      // 闭括号只许出现在开括号后（空容器）或值之后；逗号后闭合是尾逗号
      if ((c === '}') === top.isArr || (top.state !== 0 && top.state !== 3)) return []
      // 空 {} / [] 不可折叠（from 必须 < to）
      if (top.hit && i > top.start + 1) out.push({ from: top.start + 1, to: i })
      stack.pop()
      i++
      continue
    }
    if (c === ',') {
      if (top.state !== 3) return []
      top.state = 4
      i++
      continue
    }
    if (top.isArr) {
      if (top.state !== 0 && top.state !== 4) return []
      pending = `${top.path}[${top.index++}]`
      top.state = 3
      continue
    }
    if (top.state === 2) {
      pending = top.valuePath
      top.state = 3
      continue
    }
    if (top.state === 0 || top.state === 4) {
      if (c !== '"') return []
      const key = readString()
      if (key === null) return []
      top.valuePath = pathSegment(top.path, key)
      top.state = 1
      continue
    }
    // state 1
    if (c !== ':') return []
    top.state = 2
    i++
  }
  if (stack.length !== 0 || pending !== null) return []
  return out.sort((a, b) => a.from - b.from)
}

export function listFolded(state: EditorState): FoldRange[] {
  const out: FoldRange[] = []
  foldedRanges(state).between(0, state.doc.length, (from, to) => {
    out.push({ from, to })
  })
  return out
}

export function applyFolds(ranges: readonly FoldRange[]): StateEffect<FoldRange>[] {
  return ranges.map((r) => foldEffect.of({ from: r.from, to: r.to }))
}
