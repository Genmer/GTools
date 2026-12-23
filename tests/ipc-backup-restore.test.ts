import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 备份文件与导入前快照写真实临时目录（restore 链路真读真写），只 mock electron、window 与剪贴板飞窗模块
const state = vi.hoisted(() => ({
  userDataDir: '/nonexistent-gtools-ipc-restore',
  backupFile: '',
  confirmResponse: 0
}))

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  dialog: {
    showSaveDialog: vi.fn(),
    showOpenDialog: vi.fn(async () => ({ canceled: false, filePaths: [state.backupFile] })),
    showMessageBox: vi.fn(async () => ({ response: state.confirmResponse }))
  },
  app: {
    getPath: vi.fn(() => state.userDataDir),
    isPackaged: true,
    getLoginItemSettings: vi.fn(() => ({ openAtLogin: false })),
    setLoginItemSettings: vi.fn()
  },
  globalShortcut: { register: vi.fn(() => true), unregister: vi.fn(), unregisterAll: vi.fn() },
  screen: { on: vi.fn() },
  powerMonitor: { on: vi.fn() }
}))

vi.mock('../src/main/window', () => ({
  allLiveWindows: vi.fn(() => []),
  applyHideOnBlur: vi.fn(),
  applyThemeToWindow: vi.fn(),
  getSearchWindow: vi.fn(() => null),
  hideSearchWindow: vi.fn(),
  restoreSearchWindowSize: vi.fn(),
  setSearchWindowHeight: vi.fn(),
  setSearchWindowResizable: vi.fn(),
  showSearchWindow: vi.fn(),
  suspendBlurHide: vi.fn((fn: () => unknown) => fn())
}))
vi.mock('../src/main/clipboard-flyout-window', () => ({
  applyThemeToClipboardFlyout: vi.fn(),
  getClipboardFlyoutWindow: vi.fn(() => null),
  isClipboardFlyoutSender: vi.fn(() => false),
  reanchorClipboardFlyout: vi.fn(),
  setClipboardFlyoutPosition: vi.fn()
}))
vi.mock('../src/main/logo-skin', () => ({ applyAppLogoSkin: vi.fn(), logoIconPath: vi.fn(() => null) }))
vi.mock('../src/main/tray', () => ({ createTray: vi.fn(), applyTraySkin: vi.fn(), destroyTray: vi.fn() }))

import { globalShortcut, ipcMain } from 'electron'
import { setupIpc } from '../src/main/services/ipc'
import { AppLog } from '../src/main/services/app-log'
import { applyThemeToWindow, getSearchWindow } from '../src/main/window'
import { setClipboardFlyoutPosition } from '../src/main/clipboard-flyout-window'
import { SettingsStore, type FsLike } from '../src/main/settings-store'
import { parseBackup, serializeBackup } from '../src/main/services/backup'
import { DEFAULT_SETTINGS, OUTLINE_CUSTOM_COLOR_DEFAULT, type AppSettings } from '@sdk/settings'

type HostReply = { ok: boolean; data?: unknown; error?: string; warnings?: string[] }
type Host = (e: { sender: { id: number } }, req: { api: string; payload?: unknown }) => Promise<HostReply>

const sender = (): { sender: { id: number } } => ({ sender: { id: 1 } })

const noopFs: FsLike = {
  readFile: vi.fn(async () => {
    throw Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' })
  }),
  writeFile: vi.fn(async () => {}),
  rename: vi.fn(async () => {}),
  mkdir: vi.fn(async () => {})
}

function makeLoader() {
  const entries = new Map<string, { manifest: { id: string }; enabled: boolean; backend: unknown; backendStarted: boolean }>()
  return {
    entries,
    loader: {
      registry: {
        all: () => [...entries.values()],
        get: (id: string) => entries.get(id)
      },
      issues: [] as { pluginId: string; field: string; message: string }[],
      externalDetected: [] as { manifest: { id: string; name: string } }[],
      ensureBackendStarted: vi.fn(async () => undefined),
      suspendBackend: vi.fn(async (id: string) => {
        const e = entries.get(id)
        if (!e || !e.backendStarted || e.backend === null) return false
        e.backendStarted = false
        return true
      }),
      setEnabled: vi.fn(async (id: string, enabled: boolean) => {
        const e = entries.get(id)
        if (e) e.enabled = enabled
        return { ok: true }
      })
    }
  }
}

async function boot(seed: Partial<AppSettings> = {}, extra: { clipboardHistory?: unknown } = {}): Promise<{
  store: SettingsStore
  host: Host
  detached: { applyThemeToAll: Mock }
  loader: ReturnType<typeof makeLoader>['loader']
  entries: ReturnType<typeof makeLoader>['entries']
  storage: { dumpAll: Mock; replaceAll: Mock }
}> {
  const store = new SettingsStore(state.userDataDir, noopFs, 1)
  if (Object.keys(seed).length > 0) await store.update(seed)
  const { loader, entries } = makeLoader()
  const storage = { dumpAll: vi.fn(async () => ({})), replaceAll: vi.fn(async () => {}) }
  const detached = { applyThemeToAll: vi.fn(), closeForPlugin: vi.fn(), open: vi.fn(), closeByWebContents: vi.fn(), setAlwaysOnTopFor: vi.fn() }
  setupIpc({
    loader,
    settings: store,
    appLog: new AppLog(),
    services: {
      window: { float: { closeAllForPlugin: vi.fn() } },
      storage,
      app: { platform: 'darwin', version: '0.0.0' },
      clipboard: { readText: vi.fn(async () => '') },
      net: { fetch: vi.fn() }
    },
    apiCenter: { config: {}, sanitized: () => ({}), replaceAll: vi.fn(async () => {}) },
    nativeApps: {},
    detached,
    onHotkeyToggle: vi.fn(),
    ...extra
  } as unknown as Parameters<typeof setupIpc>[0])
  const call = (ipcMain.handle as unknown as Mock).mock.calls.find(([ch]) => ch === 'gtools:host')
  if (!call) throw new Error('gtools:host 未注册')
  return { store, host: call[1] as Host, detached, loader, entries, storage }
}

async function writeBackup(name: string, overrides: Record<string, unknown>): Promise<void> {
  state.backupFile = join(state.userDataDir, name)
  await writeFile(
    state.backupFile,
    JSON.stringify(
      serializeBackup({ settings: { ...DEFAULT_SETTINGS, ...overrides } as AppSettings, pluginStorage: {}, platform: 'darwin', appVersion: '0.0.0' })
    ),
    'utf-8'
  )
}

beforeAll(async () => {
  state.userDataDir = await mkdtemp(join(tmpdir(), 'gtools-ipc-restore-'))
})

afterAll(async () => {
  await rm(state.userDataDir, { recursive: true, force: true })
})

beforeEach(() => {
  vi.clearAllMocks()
  state.confirmResponse = 0
  // backup:export/import 已加主窗 sender 守卫：sender() 的 id 1 需匹配主窗假窗
  vi.mocked(getSearchWindow).mockReturnValue({
    webContents: { id: 1, on: vi.fn(), send: vi.fn(), removeListener: vi.fn(), isDestroyed: () => false },
    isVisible: vi.fn(() => false)
  } as unknown as ReturnType<typeof getSearchWindow>)
})

describe('gtools:host backup:import 轮廓环字段恢复', () => {
  it('合法备份：outline 五字段落盘恢复，detached 广播携带；launchAtLogin/clipboardSuggest 不随恢复', async () => {
    await writeBackup('ok.gtools', {
      theme: 'dark',
      transparency: { enabled: false, opacity: 30, blur: false },
      outlineEnabled: true,
      outlineWidth: 5,
      outlineColor: 'rainbow-gradient',
      outlineCustomColor: '#abcdef',
      outlineFlowSpeed: 7,
      launchAtLogin: true,
      clipboardSuggest: false
    })
    const { host, store, detached } = await boot({ outlineColor: 'custom', outlineCustomColor: '#123456', outlineWidth: 2 })
    const r = await host(sender(), { api: 'backup:import' })
    expect(r.ok).toBe(true)
    const data = r.data as { restored: boolean; warnings: string[]; safetyBackupPath: string | null }
    expect(data.restored).toBe(true)
    expect(data.warnings).toEqual([])
    expect(store.settings.outlineEnabled).toBe(true)
    expect(store.settings.outlineWidth).toBe(5)
    expect(store.settings.outlineColor).toBe('rainbow-gradient')
    expect(store.settings.outlineCustomColor).toBe('#abcdef')
    expect(store.settings.outlineFlowSpeed).toBe(7)
    // 恢复走 ipc.ts 显式字段枚举：outline 字段随备份迁移，机器/行为字段保持本机值
    expect(store.settings.launchAtLogin).toBe(false)
    expect(store.settings.clipboardSuggest).toBe(true)
    // 恢复完成即向浮窗下发洗后字段，主窗主题也同步
    expect(detached.applyThemeToAll).toHaveBeenCalledTimes(1)
    expect(detached.applyThemeToAll).toHaveBeenCalledWith('dark', { enabled: false, opacity: 30, blur: false, glassFrost: 45 }, {
      enabled: true,
      width: 5,
      color: 'rainbow-gradient',
      customColor: '#abcdef',
      flowSpeed: 7
    })
    expect(vi.mocked(applyThemeToWindow).mock.calls.at(-1)).toEqual(['dark', { enabled: false, opacity: 30, blur: false, glassFrost: 45 }])
    // 导入前快照已写盘且含导入前 outline 现值（回退依据）
    expect(data.safetyBackupPath).not.toBeNull()
    const snap = parseBackup(await readFile(data.safetyBackupPath!, 'utf-8'), { knownPluginIds: new Set<string>() })
    expect(snap.ok).toBe(true)
    if (snap.ok) {
      expect(snap.backup.settings.outlineColor).toBe('custom')
      expect(snap.backup.settings.outlineCustomColor).toBe('#123456')
      expect(snap.backup.settings.outlineWidth).toBe(2)
    }
  })

  it('备份内 outline 坏值：恢复不炸，坏值经 store 清洗回退默认 3/auto/#42a5f5/速度3', async () => {
    await writeBackup('bad.gtools', {
      outlineEnabled: 'yes',
      outlineWidth: 'fat',
      outlineColor: 'red',
      outlineCustomColor: 'nope',
      outlineFlowSpeed: 'fast'
    })
    const { host, store, detached } = await boot()
    const r = await host(sender(), { api: 'backup:import' })
    expect(r.ok).toBe(true)
    expect((r.data as { restored: boolean }).restored).toBe(true)
    expect(store.settings.outlineEnabled).toBe(true)
    expect(store.settings.outlineWidth).toBe(3)
    expect(store.settings.outlineColor).toBe('auto')
    expect(store.settings.outlineCustomColor).toBe(OUTLINE_CUSTOM_COLOR_DEFAULT)
    expect(store.settings.outlineFlowSpeed).toBe(3)
    expect(vi.mocked(detached.applyThemeToAll).mock.calls.at(-1)?.[2]).toEqual({
      enabled: true,
      width: 3,
      color: 'auto',
      customColor: OUTLINE_CUSTOM_COLOR_DEFAULT,
      flowSpeed: 3
    })
  })

  it('确认框取消：restored=false，outline 现值不动且不新增导入前快照', async () => {
    await writeBackup('cancel.gtools', { outlineColor: 'black', outlineWidth: 4 })
    const { host, store, detached } = await boot({ outlineColor: 'custom', outlineCustomColor: '#445566' })
    const preImports = async (): Promise<string[]> =>
      (await readdir(join(state.userDataDir, 'backups')).catch(() => [] as string[])).filter((n) => n.startsWith('pre-import-'))
    const before = await preImports()
    state.confirmResponse = 1
    const r = await host(sender(), { api: 'backup:import' })
    expect(r.ok).toBe(true)
    expect(r.data).toEqual({ restored: false, warnings: [], restartRecommended: false, safetyBackupPath: null })
    expect(store.settings.outlineColor).toBe('custom')
    expect(store.settings.outlineCustomColor).toBe('#445566')
    expect(detached.applyThemeToAll).not.toHaveBeenCalled()
    // 取消发生在快照之前：不新增安全快照文件
    expect(await preImports()).toEqual(before)
  })

  it('自定义环色恢复往返：备份大写 #AABBCC 归一小写落盘并随广播下发', async () => {
    await writeBackup('custom.gtools', { outlineColor: 'custom', outlineCustomColor: '#AABBCC' })
    const { host, store, detached } = await boot()
    const r = await host(sender(), { api: 'backup:import' })
    expect(r.ok).toBe(true)
    expect(store.settings.outlineColor).toBe('custom')
    expect(store.settings.outlineCustomColor).toBe('#aabbcc')
    expect(vi.mocked(detached.applyThemeToAll).mock.calls.at(-1)?.[2]).toEqual({
      enabled: true,
      width: 3,
      color: 'custom',
      customColor: '#aabbcc',
      flowSpeed: 3
    })
  })

  it('重载信令：备份携带数据且运行中的 backend 在 replaceAll 前 stop、replaceAll 后重载', async () => {
    state.backupFile = join(state.userDataDir, 'reload.gtools')
    await writeFile(
      state.backupFile,
      JSON.stringify(
        serializeBackup({
          settings: { ...DEFAULT_SETTINGS },
          pluginStorage: { clipboard: { state: { items: [1] } } },
          platform: 'darwin',
          appVersion: '0.0.0'
        })
      ),
      'utf-8'
    )
    const { host, loader, entries, storage } = await boot()
    // clipboard：运行中的 backend（应收到信令）；memo：未运行（不该收到）
    entries.set('clipboard', { manifest: { id: 'clipboard' }, enabled: true, backend: { stop: vi.fn() }, backendStarted: true })
    entries.set('memo', { manifest: { id: 'memo' }, enabled: true, backend: null, backendStarted: false })

    const r = await host(sender(), { api: 'backup:import' })
    expect(r.ok).toBe(true)
    expect(storage.replaceAll).toHaveBeenCalledWith('clipboard', { state: { items: [1] } })
    expect(loader.suspendBackend).toHaveBeenCalledTimes(1)
    expect(loader.suspendBackend).toHaveBeenCalledWith('clipboard')
    // 顺序锁死：stop 先于 replaceAll（stop 的 flush 由 replaceAll 覆盖），重载后于 replaceAll（init 读导入态）
    const suspendAt = vi.mocked(loader.suspendBackend).mock.invocationCallOrder[0]
    const replaceAt = vi.mocked(storage.replaceAll).mock.invocationCallOrder[0]
    const resumeAt = vi.mocked(loader.ensureBackendStarted).mock.invocationCallOrder[0]
    expect(suspendAt).toBeLessThan(replaceAt)
    expect(replaceAt).toBeLessThan(resumeAt)
  })

  it('导入失败恢复：replaceAll 中途抛错时被 stop 的 backend 仍复活（finally 兜底）', async () => {
    state.backupFile = join(state.userDataDir, 'fail.gtools')
    await writeFile(
      state.backupFile,
      JSON.stringify(
        serializeBackup({
          settings: { ...DEFAULT_SETTINGS },
          pluginStorage: { clipboard: { state: { items: [1] } }, 'todo-pomodoro': { state: { items: [2] } } },
          platform: 'darwin',
          appVersion: '0.0.0'
        })
      ),
      'utf-8'
    )
    const { host, loader, entries, storage } = await boot()
    entries.set('clipboard', { manifest: { id: 'clipboard' }, enabled: true, backend: { stop: vi.fn() }, backendStarted: true })
    entries.set('todo-pomodoro', { manifest: { id: 'todo-pomodoro' }, enabled: true, backend: { stop: vi.fn() }, backendStarted: true })
    // 第二个插件 replaceAll 抛错（杀软锁文件/盘满形态）
    storage.replaceAll.mockImplementation(async (pid: string) => {
      if (pid === 'todo-pomodoro') throw new Error('EACCES: 写 todo-pomodoro 失败')
    })

    const r = await host(sender(), { api: 'backup:import' })
    expect(r.ok).toBe(false)
    expect(loader.suspendBackend).toHaveBeenCalledTimes(2)
    // finally 兜底：两个被 stop 的 backend 都复活，单个复活失败也不拖垮其余
    expect(loader.ensureBackendStarted).toHaveBeenCalledTimes(2)
  })
})

describe('gtools:host backup:import 剪贴板记录面板跟随「剪贴板历史」插件开关', () => {
  it('备份里该插件为禁用：导入后停止采集、面板关闭（本机方位设置不动）', async () => {
    await writeBackup('clip-off.gtools', { disabledPlugins: ['clipboard'] })
    const history = { setEnabled: vi.fn(), onChanged: vi.fn() }
    const { host, store, entries } = await boot({}, { clipboardHistory: history })
    entries.set('clipboard', { manifest: { id: 'clipboard' }, enabled: true, backend: null, backendStarted: false })
    const r = await host(sender(), { api: 'backup:import' })
    expect(r.ok).toBe(true)
    expect(store.settings.disabledPlugins).toContain('clipboard')
    expect(store.settings.clipboardPanel.position).toBe('right')
    expect(history.setEnabled).toHaveBeenLastCalledWith(false)
    expect(setClipboardFlyoutPosition).toHaveBeenLastCalledWith('off')
  })

  it('导入的全局热键注册失败：中止导入且 settings 与 pluginStorage 均未被修改', async () => {
    await writeBackup('bad-hotkey.gtools', {
      hotkey: { darwin: 'Alt+K', win32: 'Ctrl+Alt+K' },
      outlineWidth: 5
    })
    vi.mocked(globalShortcut.register).mockReturnValueOnce(false)
    const { host, store, storage } = await boot({ hotkey: { darwin: 'Alt+Space', win32: 'Ctrl+Alt+Space' }, outlineWidth: 2 })
    const r = await host(sender(), { api: 'backup:import' })
    expect(r.ok).toBe(false)
    expect(store.settings.hotkey.darwin).toBe('Alt+Space')
    expect(store.settings.outlineWidth).toBe(2)
    expect(storage.replaceAll).not.toHaveBeenCalled()
  })
})
