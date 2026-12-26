import { describe, it, expect, vi, beforeEach } from 'vitest'
import { useEffect } from 'react'
import { renderHook, act } from '@testing-library/react'
import { App } from 'antd'
import type { MessageInstance } from 'antd/es/message/interface'
import { useFileManager } from '../hooks/useFileManager'
import { useTransfer } from '../hooks/useTransfer'
import { useTerminalStore } from '../../../stores/terminalStore'
import { useTransferStore } from '../../../stores/transferStore'
import { mockInvoke } from '../../../test/setup'

let messageApi: MessageInstance

// 两个 hook 都用了 App.useApp()，要渲染在 antd 的 <App> 里；顺带把 message 实例拿出来给断言用
function CaptureMessage({ children }: { children: React.ReactNode }) {
  const { message } = App.useApp()
  useEffect(() => {
    messageApi = message
  }, [message])
  return <>{children}</>
}

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <App>
    <CaptureMessage>{children}</CaptureMessage>
  </App>
)

/** 把 hook 里 void 掉的异步链跑完 */
const settle = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve()
}

const argsOf = (call: unknown[]): Record<string, unknown> => (call[1] ?? {}) as Record<string, unknown>

describe('useFileManager · Home 目录', () => {
  beforeEach(() => {
    mockInvoke.mockReset()
    useTerminalStore.setState({ currentPaths: {}, connectedConnections: [] })
  })

  it('取 SFTP 会话的真实路径，而不是按用户名拼 /home/<用户名>', async () => {
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_remote_home_dir') return '/root'
      if (cmd === 'list_directory') return []
      return null
    })
    const { result } = renderHook(
      () => useFileManager({ connectionId: 'conn-1', visible: true, viewMode: 'list', showHidden: false }),
      { wrapper },
    )

    await act(async () => {
      result.current.goHome()
      await settle()
    })

    const homeCalls = mockInvoke.mock.calls.filter(([cmd]) => cmd === 'get_remote_home_dir')
    expect(homeCalls.map(argsOf)).toEqual([{ connectionId: 'conn-1' }])
    const listedPaths = mockInvoke.mock.calls
      .filter(([cmd]) => cmd === 'list_directory')
      .map(call => argsOf(call).path)
    expect(listedPaths).toContain('/root')
    expect(useTerminalStore.getState().currentPaths['conn-1']).toBe('/root')
  })

  it('解析不了真实 home 时退回按用户名拼接的猜测', async () => {
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_remote_home_dir') throw new Error('session closed')
      if (cmd === 'list_directory') return []
      return null
    })
    const { result } = renderHook(
      () => useFileManager({ connectionId: 'conn-1', visible: true, viewMode: 'list', showHidden: false }),
      { wrapper },
    )

    await act(async () => {
      result.current.goHome()
      await settle()
    })

    const listedPaths = mockInvoke.mock.calls
      .filter(([cmd]) => cmd === 'list_directory')
      .map(call => argsOf(call).path)
    // 没有已连接的连接信息时用户名为空
    expect(listedPaths).toContain('/home/')
  })
})

describe('useTransfer · 上传前的同名文件检查', () => {
  beforeEach(() => {
    mockInvoke.mockReset()
    useTransferStore.setState({ records: [] })
  })

  it('无法确认远程是否已有同名文件时中止上传并提示，而不是不询问就覆盖', async () => {
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'file_exists') throw new Error('Permission denied')
      return null
    })
    const { result } = renderHook(
      () => useTransfer({ connectionId: 'conn-1', currentPath: '/srv', selectedNode: null, refreshDirectory: () => {} }),
      { wrapper },
    )
    const errorSpy = vi.spyOn(messageApi, 'error')

    await act(async () => {
      await result.current.uploadFile('/tmp/a.txt', '/srv/a.txt', 'a.txt')
      await settle()
    })

    expect(mockInvoke.mock.calls.some(([cmd]) => cmd === 'upload_file')).toBe(false)
    expect(useTransferStore.getState().records).toHaveLength(0)
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('无法确认远程是否已有同名文件'))
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Permission denied'))
  })
})
