import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { Modal, message } from 'antd'
import { mockInvoke } from '../../test/setup'
import { useUpdateStore, type UpdateCheckResult } from '../updateStore'
import { useTerminalStore, type ConnectedConnection } from '../terminalStore'

const CACHED_FILE = '/data/updates/update.bin'

function available(overrides: Partial<UpdateCheckResult> = {}): UpdateCheckResult {
  return {
    current_version: '0.1.0',
    latest_version: '0.1.1',
    has_update: true,
    release_name: 'iTerminal v0.1.1',
    release_notes: '### 改进',
    published_at: '2026-12-13T12:00:00+00:00',
    html_url: 'https://github.com/iTophua/iterminal/releases/tag/v0.1.1',
    downloaded_file: null,
    ...overrides,
  }
}

/** 模拟后端：每条命令的行为都由这里决定 */
const backend = {
  enabled: true,
  check: available(),
  checkError: false,
  downloadError: false,
  installError: false,
  /** 不为 null 时下载会停在这里，直到这个 promise 完成 */
  downloadGate: null as Promise<void> | null,
}

/** 后端收到的调用，按顺序 */
const calls: Array<{ cmd: string; args?: unknown }> = []

function answer(cmd: string, args?: unknown): unknown {
  calls.push({ cmd, args })
  switch (cmd) {
    case 'updates_enabled':
      return backend.enabled
    case 'check_for_updates':
      if (backend.checkError) throw new Error('连接更新服务器超时')
      return backend.check
    case 'download_update':
      if (backend.downloadError) throw new Error('更新包签名校验失败，已拒绝安装')
      return (backend.downloadGate ?? Promise.resolve()).then(() => ({
        version: backend.check.latest_version,
        file_path: CACHED_FILE,
        file_size: 6291456,
      }))
    case 'install_update':
      if (backend.installError) throw new Error('没有权限替换应用')
      return null
    default:
      throw new Error(`unexpected invoke: ${cmd}`)
  }
}

const commands = () => calls.map(c => c.cmd)
/** 把挂着的 promise 链都跑完（假定时器下 await 不会自己推进） */
const flush = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve()
}
const state = () => useUpdateStore.getState()

describe('updateStore', () => {
  let confirmAnswer: boolean

  beforeEach(() => {
    vi.useFakeTimers()
    calls.length = 0
    Object.assign(backend, {
      enabled: true,
      check: available(),
      checkError: false,
      downloadError: false,
      installError: false,
      downloadGate: null,
    })
    confirmAnswer = true

    mockInvoke.mockReset()
    mockInvoke.mockImplementation(answer)
    useUpdateStore.setState({
      status: 'idle',
      updateInfo: null,
      downloadedFile: null,
      progress: null,
      autoDownload: true,
      error: null,
      initialized: false,
      lastCheckedAt: 0,
    })
    useTerminalStore.setState({ connectedConnections: [] })

    vi.spyOn(message, 'success').mockImplementation(() => ({}) as never)
    vi.spyOn(message, 'info').mockImplementation(() => ({}) as never)
    vi.spyOn(message, 'error').mockImplementation(() => ({}) as never)
    vi.spyOn(Modal, 'confirm').mockImplementation((config) => {
      const action = confirmAnswer ? config.onOk : config.onCancel
      if (typeof action === 'function') (action as (e: unknown) => void)({})
      return {} as never
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('开发构建不启用更新：不检查、不下载', async () => {
    backend.enabled = false
    await state().initOnStartup()
    await vi.advanceTimersByTimeAsync(3000)

    expect(state().status).toBe('unsupported')
    expect(commands()).toEqual(['updates_enabled'])
  })

  it('启动时没有下载好的包：先只检查，3 秒后再静默检查并后台下载，全程不安装', async () => {
    await state().initOnStartup()
    // 启动那一下只看有没有现成的包，不触发下载
    expect(commands()).toEqual(['updates_enabled', 'check_for_updates'])
    expect(state().status).toBe('available')

    await vi.advanceTimersByTimeAsync(3000)
    await flush()
    expect(commands()).toEqual([
      'updates_enabled',
      'check_for_updates',
      'check_for_updates',
      'download_update',
    ])
    expect(state().status).toBe('ready')
    expect(state().downloadedFile).toBe(CACHED_FILE)
  })

  it('应用开着时每 4 小时静默检查一次，不重复下载已缓存的新版本', async () => {
    await state().initOnStartup()
    await vi.advanceTimersByTimeAsync(3000)
    await flush()
    // 此时包已经下好；后端检查会直接返回缓存文件
    backend.check = available({ downloaded_file: CACHED_FILE })
    calls.length = 0

    await vi.advanceTimersByTimeAsync(4 * 60 * 60 * 1000)
    await flush()

    expect(commands()).toEqual(['check_for_updates'])
    expect(state().status).toBe('ready')
    expect(message.error).not.toHaveBeenCalled()
  })

  it('窗口重新获得焦点且距上次检查超过 1 小时：补查一次', async () => {
    await state().initOnStartup()
    await vi.advanceTimersByTimeAsync(3000)
    await flush()
    backend.check = available({ downloaded_file: CACHED_FILE })
    calls.length = 0

    await vi.advanceTimersByTimeAsync(60 * 60 * 1000)
    window.dispatchEvent(new Event('focus'))
    await flush()

    expect(commands()).toEqual(['check_for_updates'])
  })

  it('窗口聚焦但距上次检查不到 1 小时：不重复检查', async () => {
    await state().initOnStartup()
    await vi.advanceTimersByTimeAsync(3000)
    await flush()
    backend.check = available({ downloaded_file: CACHED_FILE })
    calls.length = 0

    await vi.advanceTimersByTimeAsync(30 * 60 * 1000)
    window.dispatchEvent(new Event('focus'))
    await flush()

    expect(commands()).not.toContain('check_for_updates')
  })

  it('后台下载好了也不自己重启：等用户点，或者下次启动再装', async () => {
    await state().checkUpdates({ silent: true })
    await flush()

    expect(state().status).toBe('ready')
    expect(commands()).not.toContain('install_update')
  })

  it('启动时已有后台下载好的包：不等用户点，直接自动安装', async () => {
    backend.check = available({ downloaded_file: CACHED_FILE })
    await state().initOnStartup()

    expect(calls.find(c => c.cmd === 'install_update')).toEqual({
      cmd: 'install_update',
      args: { automatic: true },
    })
    // 装完应用会自己重启，所以停在 installing
    expect(state().status).toBe('installing')
    expect(message.info).toHaveBeenCalledTimes(1)
  })

  it('启动自动安装失败：回到可以手动更新的状态', async () => {
    backend.check = available({ downloaded_file: CACHED_FILE })
    backend.installError = true
    await state().initOnStartup()

    expect(state().status).toBe('available')
    expect(state().downloadedFile).toBeNull()
    expect(state().error).toContain('没有权限')
    expect(commands().filter(c => c === 'install_update')).toHaveLength(1)
  })

  it('启动时检查失败（比如没联网）：不安装，照常进入应用', async () => {
    backend.checkError = true
    await state().initOnStartup()

    expect(commands()).toEqual(['updates_enabled', 'check_for_updates'])
    expect(commands()).not.toContain('install_update')
  })

  it('已是最新版本', async () => {
    backend.check = available({ has_update: false, latest_version: '0.1.0' })
    const result = await state().checkUpdates({ silent: true })

    expect(result?.has_update).toBe(false)
    expect(state().status).toBe('up-to-date')
    expect(commands()).not.toContain('download_update')
  })

  it('关了自动下载：发现新版本也只提示，不下载', async () => {
    useUpdateStore.setState({ autoDownload: false })
    await state().checkUpdates({ silent: true })

    expect(state().status).toBe('available')
    expect(commands()).not.toContain('download_update')
  })

  it('检查失败：记下错误；静默检查不弹提示', async () => {
    backend.checkError = true
    const result = await state().checkUpdates({ silent: true })

    expect(result).toBeNull()
    expect(state().status).toBe('error')
    expect(state().error).toContain('超时')
    expect(message.error).not.toHaveBeenCalled()
  })

  it('点「立即更新」且还没下载：下载完直接安装；没有连接中的会话不弹确认', async () => {
    await state().checkUpdates({ silent: true, autoDownload: false })
    calls.length = 0

    await state().installNow()

    expect(calls).toEqual([
      { cmd: 'download_update', args: undefined },
      { cmd: 'install_update', args: { automatic: false } },
    ])
    expect(Modal.confirm).not.toHaveBeenCalled()
    expect(state().status).toBe('installing')
  })

  it('已经下载好再点「立即更新」：不重复下载', async () => {
    backend.check = available({ downloaded_file: CACHED_FILE })
    await state().checkUpdates({ silent: true })
    calls.length = 0

    await state().installNow()

    expect(commands()).toEqual(['install_update'])
    expect(state().status).toBe('installing')
  })

  it('有连接中的会话：先确认，选「稍后」就不装', async () => {
    backend.check = available({ downloaded_file: CACHED_FILE })
    useTerminalStore.setState({
      connectedConnections: [{ connectionId: 'a' }, { connectionId: 'b' }] as unknown as ConnectedConnection[],
    })
    confirmAnswer = false
    await state().checkUpdates({ silent: true })
    calls.length = 0

    await state().installNow()

    expect(Modal.confirm).toHaveBeenCalledTimes(1)
    expect(commands()).not.toContain('install_update')
    expect(state().status).toBe('ready')
  })

  it('有连接中的会话：确认后照常安装', async () => {
    backend.check = available({ downloaded_file: CACHED_FILE })
    useTerminalStore.setState({
      connectedConnections: [{ connectionId: 'a' }] as unknown as ConnectedConnection[],
    })
    await state().checkUpdates({ silent: true })
    calls.length = 0

    await state().installNow()

    expect(Modal.confirm).toHaveBeenCalledTimes(1)
    expect(commands()).toEqual(['install_update'])
  })

  it('下载失败：不安装，错误显示出来', async () => {
    backend.downloadError = true
    await state().checkUpdates({ silent: true, autoDownload: false })

    await state().installNow()

    expect(commands()).toContain('download_update')
    expect(commands()).not.toContain('install_update')
    expect(state().status).toBe('error')
    expect(state().error).toContain('签名校验失败')
    expect(message.error).toHaveBeenCalledWith(expect.stringContaining('签名校验失败'))
  })

  it('后台正在下载时点「立即更新」：等同一个下载下完就装，不重复下载', async () => {
    let release!: () => void
    backend.downloadGate = new Promise<void>(resolve => {
      release = resolve
    })

    void state().checkUpdates({ silent: true })
    await flush()
    expect(state().status).toBe('downloading')

    const installing = state().installNow()
    await flush()
    expect(commands().filter(c => c === 'download_update')).toHaveLength(1)
    expect(commands()).not.toContain('install_update')

    release()
    await installing
    expect(commands().filter(c => c === 'download_update')).toHaveLength(1)
    expect(commands().filter(c => c === 'install_update')).toHaveLength(1)
  })
})
