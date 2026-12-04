import { describe, expect, it } from 'vitest'
import { EditorState } from '@codemirror/state'
import { codeFolding, ensureSyntaxTree, foldable, foldedRanges, foldEffect } from '@codemirror/language'
import { json } from '@codemirror/lang-json'
import { SAMPLE_JSON } from '../../../../src/plugins/json-editor/logic/sample'
import { pathAt } from '../../../../src/plugins/json-editor/logic/json'
import {
  applyFolds,
  listFolded,
  relocateFolds,
  snapshotFoldsByPath,
  type FoldRange
} from '../../../../src/plugins/json-editor/logic/fold-ranges'

const doc = SAMPLE_JSON
const compact = JSON.stringify(JSON.parse(doc))

/** 裸 EditorState 没有解析 worker，foldable 读语法树前须同步解析到位 */
const bare = (): EditorState => {
  const state = EditorState.create({ doc, extensions: [json(), codeFolding()] })
  ensureSyntaxTree(state, state.doc.length, 5000)
  return state
}

function stateOn(text: string): EditorState {
  const state = EditorState.create({ doc: text, extensions: [json(), codeFolding()] })
  ensureSyntaxTree(state, state.doc.length, 5000)
  return state
}

/** 建带语法树与折叠状态机的 state，并按 JSONPath 折叠对应容器（范围取 foldInside 语义，与折叠槽同源） */
function stateFolded(text: string, paths: string[]): EditorState {
  const state = EditorState.create({ doc: text, extensions: [json(), codeFolding()] })
  ensureSyntaxTree(state, state.doc.length, 5000)
  const effects = paths.map((p) => foldEffect.of(pairOf(text, containerStart(text, p))))
  return state.update({ effects }).state
}

/** 测试侧参照：文本里所有容器（{ / [）的起点下标，跳过字符串 */
function containerStarts(text: string): number[] {
  const out: number[] = []
  let inStr = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (inStr) {
      if (c === '\\') i++
      else if (c === '"') inStr = false
      continue
    }
    if (c === '"') inStr = true
    else if (c === '{' || c === '[') out.push(i)
  }
  return out
}

/** 测试侧参照：路径 → 该容器起点（括号配对走 pathAt 口径） */
function containerStart(text: string, path: string): number {
  for (const s of containerStarts(text)) if (pathAt(text, s) === path) return s
  throw new Error(`未找到 ${path}`)
}

/** 测试侧参照：起点下标 → foldInside 语义范围 {from: 开括号+1, to: 闭括号} */
function pairOf(text: string, start: number): { from: number; to: number } {
  let depth = 0
  let inStr = false
  for (let i = start; i < text.length; i++) {
    const c = text[i]
    if (inStr) {
      if (c === '\\') i++
      else if (c === '"') inStr = false
      continue
    }
    if (c === '"') inStr = true
    else if (c === '{' || c === '[') depth++
    else if (c === '}' || c === ']') {
      if (--depth === 0) return { from: start + 1, to: i }
    }
  }
  throw new Error('未闭合')
}

describe('snapshotFoldsByPath', () => {
  it('已折叠容器记录为容器自身的 JSONPath（开括号处），未折叠的不记', () => {
    const state = stateFolded(doc, ['$.stats', '$.changelog'])
    expect(snapshotFoldsByPath(state, doc)).toEqual(['$.stats', '$.changelog'])
  })

  it('压缩形态 {"a":1}：折叠区 from 落在首个子节点上，问 from-1 才是容器自身 $（问 from 会得到首个属性值）', () => {
    const compact1 = '{"a":1}'
    const state = stateFolded(compact1, ['$'])
    const [r] = listFolded(state)
    expect(r).toEqual(pairOf(compact1, 0))
    expect(pathAt(compact1, r.from)).toBe('$.a')
    expect(snapshotFoldsByPath(state, compact1)).toEqual(['$'])
    const state2 = stateFolded(compact, ['$'])
    expect(snapshotFoldsByPath(state2, compact)).toEqual(['$'])
  })

  it('无折叠返回空数组', () => {
    expect(snapshotFoldsByPath(bare(), doc)).toEqual([])
  })

  it('超 200KB 文本：与 relocateFolds 同一护栏，有折叠也直接返回空（不再逐折叠区 pathAt 白算）', () => {
    const big = `{"items":[${Array.from({ length: 8000 }, (_, i) => `{"id":${i},"name":"item-${i}"}`).join(',')}]}`
    expect(big.length).toBeGreaterThan(200_000)
    const state = stateFolded(big, ['$.items', '$.items[0]'])
    expect(listFolded(state)).toHaveLength(2)
    expect(snapshotFoldsByPath(state, big)).toEqual([])
    expect(relocateFolds(big, ['$.items'])).toEqual([])
  })
})

describe('relocateFolds', () => {
  it('格式化前后容器路径一致：重定位结果与目标文本上 foldable 的范围完全相同', () => {
    const paths = ['$', '$.stats', '$.changelog', '$.changelog[0]', '$.author']
    const target = bare()
    const expected = paths
      .map((p) => {
        const line = target.doc.lineAt(containerStart(doc, p))
        return foldable(target, line.from, line.to)
      })
      .filter((r): r is { from: number; to: number } => r !== null)
      .sort((a, b) => a.from - b.from)
    expect(expected.length).toBe(paths.length)
    expect(relocateFolds(doc, paths)).toEqual(expected)
    // 单行容器（压缩形态）foldable 不认（CM6 只折叠跨行范围），但 foldEffect 照常接受
    const target0 = EditorState.create({ doc: compact, extensions: [json(), codeFolding()] })
    ensureSyntaxTree(target0, compact.length, 5000)
    expect(foldable(target0, 0, compact.length)).toBeNull()
    expect(relocateFolds(compact, ['$'])).toEqual([pairOf(compact, 0)])
  })

  it('压缩文本（单行）同样可定位', () => {
    const start = containerStart(compact, '$.stats')
    expect(relocateFolds(compact, ['$.stats'])).toEqual([pairOf(compact, start)])
  })

  it('与 pathAt 口径一致：每个容器起点的 pathAt 都能定位回同一容器，特殊键名走 ["转义"] 形式', () => {
    const starts = containerStarts(doc)
    const paths = starts.map((s) => pathAt(doc, s))
    expect(paths.every((p) => p !== null)).toBe(true)
    expect(relocateFolds(doc, paths as string[])).toEqual(starts.map((s) => pairOf(doc, s)))
    const weird = '{\n  "a b": {\n    "c": 1\n  },\n  "中": [\n    1\n  ]\n}'
    expect(relocateFolds(weird, ['$["a b"]', '$["中"]'])).toEqual([
      pairOf(weird, containerStart(weird, '$["a b"]')),
      pairOf(weird, containerStart(weird, '$["中"]'))
    ])
  })

  it('同路径多候选取第一个；空 {} / [] 不产生折叠；找不到的路径静默放弃', () => {
    const dup = '{"a":{"x":1},"a":{"x":2}}'
    expect(relocateFolds(dup, ['$.a'])).toEqual([pairOf(dup, dup.indexOf('{', 1))])
    const sparse = '{"a":{},"b":[],"c":{"d":1}}'
    expect(relocateFolds(sparse, ['$.a', '$.b', '$.c', '$.zzz'])).toEqual([
      pairOf(sparse, containerStart(sparse, '$.c'))
    ])
  })

  it('非严格 JSON（注释/尾逗号/截断）或超 200KB 返回空；paths 为空返回空', () => {
    expect(relocateFolds('{\n  // c\n  "a": {"x": 1}\n}', ['$.a'])).toEqual([])
    expect(relocateFolds('{"a":{"x":1},}', ['$.a'])).toEqual([])
    expect(relocateFolds('{"a":', ['$.a'])).toEqual([])
    expect(relocateFolds(`${' '.repeat(200_001)}{"a":{"x":1}}`, ['$.a'])).toEqual([])
    expect(relocateFolds(doc, [])).toEqual([])
  })

  it('applyFolds 投递后 listFolded 原样读回，snapshot 再取路径一致', () => {
    const ranges = relocateFolds(doc, ['$.stats', '$.changelog[1]'])
    const next = bare().update({ effects: applyFolds(ranges) }).state
    expect(listFolded(next)).toEqual(ranges)
    expect(snapshotFoldsByPath(next, doc)).toEqual(['$.stats', '$.changelog[1]'])
  })
})

// 高德逆地理编码风格的嵌套结构：对象套数组套对象再套数组
const NESTED = {
  status: '0',
  info: 'OK',
  count: '1',
  regnecodes: [
    {
      id: '110000',
      addressComponent: {
        province: '北京市',
        city: '北京市',
        district: ['朝阳区', '东城区'],
        township: '望京街道',
        businessAreas: [{ id: '110105', name: '望京', location: '116.48,40.0' }]
      }
    }
  ]
}
const forms = {
  '2空格': JSON.stringify(NESTED, null, 2),
  '4空格': JSON.stringify(NESTED, null, 4),
  紧凑: JSON.stringify(NESTED)
}
const nestedPaths = [
  '$',
  '$.regnecodes',
  '$.regnecodes[0]',
  '$.regnecodes[0].addressComponent',
  '$.regnecodes[0].addressComponent.businessAreas[0]'
]

/** 目标文本上各容器的可折叠范围：多行取 foldable（CM6 接受 foldEffect 的口径），单行容器 foldable 为 null 改取括号配对 */
function expectedRanges(text: string, paths: readonly string[]): FoldRange[] {
  const state = stateOn(text)
  return paths
    .map((p): FoldRange => {
      const line = state.doc.lineAt(containerStart(text, p))
      return foldable(state, line.from, line.to) ?? pairOf(text, containerStart(text, p))
    })
    .sort((a, b) => a.from - b.from)
}

describe('relocateFolds 跨格式往返', () => {
  it('前提：多行形态下每个容器的 foldable 范围非空且恰为括号配对范围（两个口径一致，紧凑形态才退回括号配对）', () => {
    for (const name of ['2空格', '4空格'] as const) {
      const text = forms[name]
      const state = stateOn(text)
      for (const p of nestedPaths) {
        const line = state.doc.lineAt(containerStart(text, p))
        expect(foldable(state, line.from, line.to), `${name} ${p}`).toEqual(pairOf(text, containerStart(text, p)))
      }
    }
  })

  it('嵌套对象/数组在 2 空格↔4 空格↔紧凑 任意形态间重定位，范围都与目标文本的 foldable 口径一致', () => {
    const names = Object.keys(forms)
    for (const fromName of names) {
      const from = forms[fromName as keyof typeof forms]
      const paths = snapshotFoldsByPath(stateFolded(from, nestedPaths), from)
      expect(paths).toEqual(nestedPaths)
      for (const toName of names) {
        const to = forms[toName as keyof typeof forms]
        expect(relocateFolds(to, paths), `${fromName} → ${toName}`).toEqual(expectedRanges(to, nestedPaths))
      }
    }
  })

  it('压缩形态下 foldable 为 null（单行不可折叠）但 relocateFolds 仍给出可投递 foldEffect 的括号配对范围', () => {
    const state = stateOn(forms.紧凑)
    const line = state.doc.lineAt(containerStart(forms.紧凑, '$.regnecodes[0].addressComponent'))
    expect(line.number).toBe(1)
    expect(foldable(state, line.from, line.to)).toBeNull()
    expect(relocateFolds(forms.紧凑, ['$.regnecodes[0].addressComponent'])).toEqual([
      pairOf(forms.紧凑, containerStart(forms.紧凑, '$.regnecodes[0].addressComponent'))
    ])
    expect(foldable(stateOn('{"a":1}'), 0, 7)).toBeNull()
  })

  it('整文替换后按路径重投（replaceAllDoc keepFolds 流程）：旧折叠随替换清空、重投范围与目标 foldable 一致、可继续往返', () => {
    const paths = ['$.regnecodes', '$.regnecodes[0].addressComponent']
    const before = stateFolded(forms['2空格'], paths)
    const snapshot = snapshotFoldsByPath(before, forms['2空格'])
    expect(snapshot).toEqual(paths)

    const replaced = before.update({ changes: { from: 0, to: before.doc.length, insert: forms['4空格'] }, selection: { anchor: 0 } }).state
    expect(listFolded(replaced)).toEqual([])
    const after = replaced.update({ effects: applyFolds(relocateFolds(forms['4空格'], snapshot)) }).state
    expect(listFolded(after)).toEqual(expectedRanges(forms['4空格'], paths))
    expect(snapshotFoldsByPath(after, forms['4空格'])).toEqual(paths)

    // 再压缩：单行目标 foldable 为 null，foldEffect 照常接受括号配对范围
    const minified = after
      .update({ changes: { from: 0, to: after.doc.length, insert: forms.紧凑 }, selection: { anchor: 0 } })
      .state.update({ effects: applyFolds(relocateFolds(forms.紧凑, snapshotFoldsByPath(after, forms['4空格']))) }).state
    expect(listFolded(minified)).toEqual(expectedRanges(forms.紧凑, paths))
  })

  it('字符串值含 {} [] 与转义引号：扫描不错位，字符串内括号不当作容器，带括号的键走 ["转义"] 路径', () => {
    const tricky = JSON.stringify(
      { s: '{"a":[1]}', t: 'x } ] { [ y', 'k[0]': { x: 1 }, nested: { y: '"q"', z: [1, 2] } },
      null,
      2
    )
    const wanted = ['$["k[0]"]', '$.nested', '$.nested.z']
    expect(relocateFolds(tricky, wanted)).toEqual(
      wanted.map((p) => pairOf(tricky, containerStart(tricky, p))).sort((a, b) => a.from - b.from)
    )
    // 字符串值不是容器；若扫描把字符串里的 { 当容器起点，整段会因结构不合法而返回 []
    expect(relocateFolds(tricky, ['$.s', '$.t', '$.nested.y'])).toEqual([])
    const nested = relocateFolds(tricky, ['$.nested'])[0]
    expect(tricky.slice(nested.from - 1, nested.from)).toBe('{')
    expect(tricky.slice(nested.to, nested.to + 1)).toBe('}')
  })

  it('宽松 JSON（块注释/尾逗号）不抛且返回空交给调用方放弃；字符串内的 // 不是注释不影响定位', () => {
    expect(() => relocateFolds('{\n  /* c */\n  "a": {"x": 1}\n}', ['$.a'])).not.toThrow()
    expect(relocateFolds('{\n  /* c */\n  "a": {"x": 1}\n}', ['$.a'])).toEqual([])
    expect(relocateFolds('{"a": [1, 2,],}', ['$.a'])).toEqual([])
    expect(relocateFolds('{"u": "http://x", "a": {"x": 1}}', ['$.a'])).toEqual([
      pairOf('{"u": "http://x", "a": {"x": 1}}', containerStart('{"u": "http://x", "a": {"x": 1}}', '$.a'))
    ])
  })
})

describe('折叠区与选区', () => {
  it('选区落入折叠区内：CM6 自动清掉该折叠（foldedRanges 清空）', () => {
    const state = stateFolded(doc, ['$.stats'])
    const [r] = listFolded(state)
    expect(foldedRanges(state).size).toBe(1)
    const inside = doc.indexOf('"plugins"') + 3
    expect(inside).toBeGreaterThan(r.from)
    expect(inside).toBeLessThan(r.to)
    expect(foldedRanges(state.update({ selection: { anchor: inside } }).state).size).toBe(0)
  })

  it('选区在折叠区外（文档首尾及折叠区两端边界）：折叠保留', () => {
    const state = stateFolded(doc, ['$.stats'])
    const [r] = listFolded(state)
    expect(r.from).toBeGreaterThan(0)
    expect(r.to).toBeLessThan(doc.length)
    for (const anchor of [0, r.from, r.to, doc.length]) {
      expect(foldedRanges(state.update({ selection: { anchor } }).state).size, `anchor=${anchor}`).toBe(1)
    }
  })
})
