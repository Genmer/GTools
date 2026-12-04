import { Decoration, type DecorationSet } from '@codemirror/view'
import type { SearchMatch } from './search'

const hit = Decoration.mark({ class: 'cm-searchHit' })
const currentHit = Decoration.mark({ class: 'cm-searchHit cm-searchHitCurrent' })

/** 命中区间裁剪到文档长度并按 start 排序（文本编辑后残留的旧区间不炸）；当前命中叠加 cm-searchHitCurrent */
export function buildSearchDecorations(
  matches: readonly SearchMatch[],
  current: number,
  docLength: number
): DecorationSet {
  const hits: { start: number; end: number; current: boolean }[] = []
  for (let i = 0; i < matches.length; i++) {
    const start = Math.max(0, Math.min(matches[i].start, docLength))
    const end = Math.max(start, Math.min(matches[i].end, docLength))
    if (end > start) hits.push({ start, end, current: i === current })
  }
  if (hits.length === 0) return Decoration.none
  hits.sort((a, b) => a.start - b.start)
  return Decoration.set(
    hits.map((h) => (h.current ? currentHit : hit).range(h.start, h.end)),
    true
  )
}
