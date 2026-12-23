import { describe, expect, it } from 'vitest'
import { recentBoostMap } from '../src/renderer/src/shell/recent-records'

describe('recentBoostMap', () => {
  it('按最近序给予递减负偏移，首项最优先且不越过 500 档差', () => {
    const map = recentBoostMap([
      { kind: 'plugin', pluginId: 'json-editor', at: 3 },
      { kind: 'app', appId: 'Safari', at: 2 },
      { kind: 'plugin', pluginId: 'devtools', commandId: 'uuid', at: 1 }
    ])
    expect(map.get('plugin:json-editor:_main')).toBe(-50)
    expect(map.get('app:Safari')).toBe(-45)
    expect(map.get('plugin:devtools:uuid')).toBe(-40)
    expect(map.get('plugin:unknown:_main')).toBeUndefined()
  })

  it('重复记录保留更靠前的高优先级', () => {
    const map = recentBoostMap([
      { kind: 'app', appId: 'Chrome', at: 2 },
      { kind: 'app', appId: 'Chrome', at: 1 }
    ])
    expect(map.get('app:Chrome')).toBe(-50)
  })
})
