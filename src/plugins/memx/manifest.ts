import type { PluginManifest } from '@sdk/manifest'
import { MEMX_ICON } from './icon'

const manifest: PluginManifest = {
  id: 'memx',
  name: 'Memx 备忘录',
  version: '0.1.0',
  protocolVersion: 1,
  description: '简约手绘风备忘录：文件夹分组、收藏、置顶与同步就绪数据结构',
  icon: MEMX_ICON,
  keywords: ['memx', 'memex', '备忘录', '手绘备忘', 'bwl'],
  activation: 'trigger',
  permissions: ['storage', 'clipboard:write'],
  source: 'builtin',
  entry: './index.vue',
  commands: [{ id: 'new', title: '新建 Memx 备忘', keywords: ['xjbwl'] }],
  subInput: { placeholder: '搜索 Memx 备忘录标题、内容或分组…' }
}

export default manifest
