import { rimFlowPeriodSeconds, sanitizeOutlineCustomColor, type AppSettings } from '@sdk/settings'

/** 无 DOM lib（tsconfig.node.json）下可单测的最小根元素结构 */
export interface VisualRootLike {
  dataset: Record<string, string | undefined>
  style: { setProperty(name: string, value: string): void }
}

export interface DetachedThemePayload {
  theme?: string
  transparency?: { enabled: boolean; opacity: number; blur?: boolean; glassFrost?: number }
  outline?: { enabled: boolean; width: number; color: string; customColor?: string; flowSpeed?: number }
}

const OUTLINE_PRESET_COLORS = new Set(['white', 'black', 'rainbow', 'rainbow-gradient', 'custom'])

function defaultRoot(): VisualRootLike | null {
  const doc = (globalThis as { document?: { documentElement?: VisualRootLike } }).document
  return doc?.documentElement ?? null
}

function clampFrost(pct: unknown): number {
  return typeof pct === 'number' && Number.isFinite(pct) ? Math.min(Math.max(pct, 0), 100) : 45
}

function applyTransparencyTokens(
  root: VisualRootLike,
  tx: { enabled: boolean; opacity: number; blur?: boolean; glassFrost?: number },
  forceTransparent: boolean
): void {
  root.dataset.transparency = tx.enabled || forceTransparent ? 'on' : 'off'
  root.dataset.blur = tx.blur !== false ? 'on' : 'off'
  const t = tx.opacity / 100
  root.style.setProperty('--tx', t.toFixed(2))
  // (1-tx)³ 感知曲线：玻璃主题专用，滑杆低段陡增保可读
  root.style.setProperty('--txp', Math.pow(1 - t, 3).toFixed(4))
  root.style.setProperty('--frost', Math.pow(clampFrost(tx.glassFrost) / 100, 0.9).toFixed(4))
}

function applyOutlineTokens(
  root: VisualRootLike,
  outline: { enabled: boolean; width: number; color: string; customColor?: string; flowSpeed?: number }
): void {
  const w = typeof outline.width === 'number' && Number.isFinite(outline.width) ? outline.width : 3
  root.dataset.ring = outline.enabled ? 'on' : 'off'
  // off 注入 0px 而非清内联，防回落 CSS 被透明组特异性压过致环复活
  root.style.setProperty('--rim-width', outline.enabled ? `${w}px` : '0px')
  if (outline.color === 'auto') delete root.dataset.rimColor
  else if (OUTLINE_PRESET_COLORS.has(outline.color)) root.dataset.rimColor = outline.color
  if (outline.customColor !== undefined) {
    const hex = sanitizeOutlineCustomColor(outline.customColor)
    if (hex) root.style.setProperty('--rim-custom', hex)
  }
  root.style.setProperty('--rim-flow-period', `${rimFlowPeriodSeconds(outline.flowSpeed)}s`)
  const rimFlow = (outline.color === 'rainbow' || outline.color === 'rainbow-gradient') && outline.enabled
  root.dataset.rimFlow = rimFlow ? 'on' : 'off'
}

/** 主窗完整视觉设置注入（背景图两 token 仅在主窗传入 bgDataUrl 时注入） */
export function applyVisualSettings(
  s: AppSettings,
  opts: { applyBackground?: boolean; bgDataUrl?: string | null; root?: VisualRootLike } = {}
): void {
  const root = opts.root ?? defaultRoot()
  if (!root) return
  root.dataset.theme = s.theme
  applyTransparencyTokens(root, s.transparency, s.theme === 'glass')
  if (opts.applyBackground) {
    const bg = s.background
    const bgDataUrl = opts.bgDataUrl ?? null
    const bgOn = bg?.enabled === true && s.theme !== 'glass' && bgDataUrl !== null
    root.style.setProperty('--wp-image', bgOn && bgDataUrl ? `url("${bgDataUrl}")` : 'none')
    root.style.setProperty('--wp-dim', bgOn ? ((bg.dim / 100) * 0.85).toFixed(2) : '0')
  }
  applyOutlineTokens(root, {
    enabled: s.outlineEnabled,
    width: s.outlineWidth,
    color: s.outlineColor,
    customColor: s.outlineCustomColor,
    flowSpeed: s.outlineFlowSpeed
  })
}

/** 独立窗与剪贴板飞窗的 detached:theme 增量同步（与主窗共用同一套 token 公式） */
export function applyDetachedThemePayload(
  payload: DetachedThemePayload | null | undefined,
  opts: { withOutline?: boolean; root?: VisualRootLike } = {}
): void {
  if (!payload) return
  const root = opts.root ?? defaultRoot()
  if (!root) return
  if (typeof payload.theme === 'string') root.dataset.theme = payload.theme
  if (payload.transparency) {
    applyTransparencyTokens(root, payload.transparency, payload.theme === 'glass')
  }
  if (opts.withOutline && payload.outline) {
    applyOutlineTokens(root, payload.outline)
  }
}
