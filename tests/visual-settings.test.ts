import { describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS } from '@sdk/settings'
import { applyDetachedThemePayload, applyVisualSettings, type VisualRootLike } from '../src/renderer/src/shell/visual-settings'

function fakeRoot(): VisualRootLike & { _props: Map<string, string> } {
  const props = new Map<string, string>()
  const dataset: Record<string, string | undefined> = {}
  return {
    dataset,
    _props: props,
    style: {
      setProperty: (k: string, v: string) => {
        props.set(k, v)
      }
    }
  }
}

describe('visual-settings token 注入', () => {
  it('applyVisualSettings 写入主题、透明、磨砂、轮廓与背景 token', () => {
    const root = fakeRoot()
    applyVisualSettings(
      {
        ...DEFAULT_SETTINGS,
        theme: 'glass',
        transparency: { enabled: false, opacity: 20, blur: true, glassFrost: 60 },
        outlineEnabled: true,
        outlineWidth: 2,
        outlineColor: 'rainbow',
        outlineCustomColor: '#123456',
        outlineFlowSpeed: 6,
        background: { enabled: true, file: 'bg.png', dim: 50 }
      },
      { root, applyBackground: true, bgDataUrl: 'data:image/png;base64,abc' }
    )
    expect(root.dataset.theme).toBe('glass')
    expect(root.dataset.transparency).toBe('on')
    expect(root.dataset.blur).toBe('on')
    expect(root._props.get('--tx')).toBe('0.20')
    expect(root._props.get('--txp')).toBe(Math.pow(0.8, 3).toFixed(4))
    expect(root._props.get('--frost')).toBe(Math.pow(0.6, 0.9).toFixed(4))
    expect(root._props.get('--wp-image')).toBe('none')
    expect(root._props.get('--wp-dim')).toBe('0')
    expect(root.dataset.rimColor).toBe('rainbow')
    expect(root.dataset.rimFlow).toBe('on')
    expect(root._props.get('--rim-flow-period')).toBe('6s')
  })

  it('关环与 auto 环色清理，非 glass 背景图生效', () => {
    const root = fakeRoot()
    root.dataset.rimColor = 'rainbow'
    applyVisualSettings(
      {
        ...DEFAULT_SETTINGS,
        theme: 'dark',
        outlineEnabled: false,
        outlineColor: 'auto',
        background: { enabled: true, file: 'bg.png', dim: 50 }
      },
      { root, applyBackground: true, bgDataUrl: 'data:image/png;base64,abc' }
    )
    expect(root.dataset.ring).toBe('off')
    expect(root._props.get('--rim-width')).toBe('0px')
    expect(root.dataset.rimColor).toBeUndefined()
    expect(root.dataset.rimFlow).toBe('off')
    expect(root._props.get('--wp-image')).toBe('url("data:image/png;base64,abc")')
    expect(root._props.get('--wp-dim')).toBe(((50 / 100) * 0.85).toFixed(2))
  })

  it('applyDetachedThemePayload 支持坏/缺 glassFrost 回退 45', () => {
    const root = fakeRoot()
    applyDetachedThemePayload(
      {
        theme: 'glass',
        transparency: { enabled: false, opacity: 15, blur: true },
        outline: { enabled: true, width: 3, color: 'custom', customColor: '#AABBCC', flowSpeed: 3 }
      },
      { root, withOutline: true }
    )
    expect(root.dataset.transparency).toBe('on')
    expect(root._props.get('--frost')).toBe(Math.pow(0.45, 0.9).toFixed(4))
    expect(root._props.get('--rim-custom')).toBe('#aabbcc')
    expect(root.dataset.rimFlow).toBe('off')
  })
})
