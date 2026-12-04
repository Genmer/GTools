import { describe, expect, it } from 'vitest'
import { Decoration, type DecorationSet } from '@codemirror/view'
import { buildSearchDecorations } from '../../../../src/plugins/json-editor/logic/search-decor'
import { findMatches } from '../../../../src/plugins/json-editor/logic/search'
import { SAMPLE_JSON } from '../../../../src/plugins/json-editor/logic/sample'

function marks(set: DecorationSet, docLength: number): [number, number, string][] {
  const out: [number, number, string][] = []
  set.between(0, docLength, (from, to, v) => {
    out.push([from, to, (v.spec as { class?: string }).class ?? ''])
  })
  return out
}

describe('buildSearchDecorations', () => {
  const m = (start: number, end: number) => ({ start, end, line: 1 })

  it('无命中返回 Decoration.none', () => {
    expect(buildSearchDecorations([], -1, 10)).toBe(Decoration.none)
    expect(buildSearchDecorations([m(5, 8)], 0, 4).size).toBe(0)
  })

  it('区间裁剪到文档长度，裁空（end<=start）的丢弃', () => {
    expect(marks(buildSearchDecorations([m(2, 99), m(10, 12)], 0, 4), 4)).toEqual([[2, 4, 'cm-searchHit cm-searchHitCurrent']])
  })

  it('start<0 裁剪到 0（当前命中保留额外 class）', () => {
    expect(marks(buildSearchDecorations([m(-3, 2)], 0, 10), 10)).toEqual([[0, 2, 'cm-searchHit cm-searchHitCurrent']])
  })

  it('全部命中整体越界（end<=0 或 start>=docLength）裁空后为 Decoration.none', () => {
    expect(buildSearchDecorations([m(-5, 0), m(10, 12), m(15, 20)], 0, 10)).toBe(Decoration.none)
  })

  it('接 findMatches 产物：每处命中一个 mark、区间与 matches 一致、current 按下标叠加 class', () => {
    const { matches } = findMatches(SAMPLE_JSON, 'date')
    expect(matches.length).toBeGreaterThanOrEqual(2)
    const set = buildSearchDecorations(matches, 1, SAMPLE_JSON.length)
    expect(marks(set, SAMPLE_JSON.length)).toEqual(
      matches.map((x, i) => [x.start, x.end, i === 1 ? 'cm-searchHit cm-searchHitCurrent' : 'cm-searchHit'])
    )
  })

  it('按 start 排序；current 是入参 matches 的下标，当前命中叠加 cm-searchHitCurrent，其余仅 cm-searchHit', () => {
    const set = buildSearchDecorations([m(6, 8), m(0, 2), m(3, 5)], 1, 10)
    expect(marks(set, 10)).toEqual([
      [0, 2, 'cm-searchHit cm-searchHitCurrent'],
      [3, 5, 'cm-searchHit'],
      [6, 8, 'cm-searchHit']
    ])
  })

  it('current 越界（-1 或超长）时全部为普通命中', () => {
    expect(marks(buildSearchDecorations([m(0, 1), m(2, 3)], -1, 3), 3)).toEqual([
      [0, 1, 'cm-searchHit'],
      [2, 3, 'cm-searchHit']
    ])
    expect(marks(buildSearchDecorations([m(0, 1), m(2, 3)], 7, 3), 3)).toEqual([
      [0, 1, 'cm-searchHit'],
      [2, 3, 'cm-searchHit']
    ])
  })
})
