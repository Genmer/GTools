// 读源断言（仿 settings-toggle-rollback.test.ts）：这几条是 CM6 用法上的产品口径，node 环境无法起编辑器验证
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const src = readFileSync(
  fileURLToPath(new URL('../../../../src/plugins/json-editor/index.vue', import.meta.url)),
  'utf-8'
)

describe('applyReformat 折叠口径', () => {
  it('格式化保留折叠，压缩（indent 0）重置折叠：keepFolds 随 indent 切换', () => {
    expect(src).toContain('replaceAllDoc(r.text, { keepFolds: indent !== 0 })')
    expect(src).not.toMatch(/replaceAllDoc\(r\.text, \{ keepFolds: true \}\)/)
  })
})

describe('程序化载入不进撤销栈', () => {
  it('初始载入 / 载入示例 / 其后的自动格式化三处都标 addToHistory:false，且仅这三处', () => {
    expect(src).toContain('replaceAllDoc(initial, { addToHistory: false })')
    expect(src).toContain('replaceAllDoc(SAMPLE_JSON, { addToHistory: false })')
    expect(src).toContain('replaceAllDoc(expanded, { addToHistory: false })')
    expect(src.match(/addToHistory: false/g)).toHaveLength(3)
  })

  it('工具栏格式化/压缩保持可撤销（不标 addToHistory）', () => {
    const m = src.match(/function applyReformat\(indent: number\): void \{([\s\S]*?)\n\}/)
    expect(m).not.toBeNull()
    expect(m?.[1]).not.toContain('addToHistory')
  })
})

describe('粘贴 flash 口径', () => {
  it('自动格式化成功静默，只有超限 skip 提示', () => {
    expect(src).not.toContain("'已自动格式化'")
    expect(src).toContain("tr.isUserEvent('input.paste.skip')")
    expect(src).toContain("'内容较大，未自动格式化'")
  })
})
