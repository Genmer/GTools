// 设置页插件开关失败回滚在 node 纯逻辑环境唯一可测形式：直接守卫源码（仿 editor-layout.test.ts 读源断言）。
// 失败时 p.enabled 由宿主 plugin-state-changed 回流，DOM 开关必须回到点击前的值，否则界面与真实状态脱节
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const vueSrc = readFileSync(
  fileURLToPath(new URL('../src/renderer/src/shell/SettingsPage.vue', import.meta.url)),
  'utf-8'
)

describe('SettingsPage 插件开关失败回滚', () => {
  it('change 事件把原始事件交给 togglePlugin（函数内读 checked 才能在失败时回滚）', () => {
    expect(vueSrc).toContain('@change="togglePlugin($event, p.manifest.id)"')
    expect(vueSrc).not.toContain('togglePlugin(p.manifest.id, ($event.target as HTMLInputElement).checked)')
  })

  it('togglePlugin 记录点击前状态并在 host 失败时写回 input.checked', () => {
    const m = vueSrc.match(/async function togglePlugin\(e: Event, id: string\): Promise<void> \{([\s\S]*?)\n\}/)
    expect(m).not.toBeNull()
    const body = m?.[1] ?? ''
    expect(body).toContain('const before = !input.checked')
    expect(body).toContain("host('plugins:set-enabled', { id, enabled: input.checked })")
    expect(body).toContain('input.checked = before')
    expect(body).toContain("opError.value = r.error ?? '操作失败'")
  })
})
