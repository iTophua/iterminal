import { beforeEach, describe, it, expect } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { App } from 'antd'
import { mockInvoke } from '../../test/setup'
import SyncSettings from '../SyncSettings'

const baseCfg = {
  provider: 'gist' as const,
  folder_path: '',
  gist_id: '',
  has_gist_token: true,
  url: '',
  username: '',
  has_password: false,
  has_passphrase: true,
  last_sync_at: null as string | null,
}

describe('SyncSettings 未保存改动追踪', () => {
  beforeEach(() => {
    mockInvoke.mockReset()
  })

  it('首次 Gist 上传补全 gist_id 后不锁死测试/上传/拉取按钮', async () => {
    let cfg = { ...baseCfg }
    mockInvoke.mockImplementation(async (cmd: string) => {
      switch (cmd) {
        case 'get_sync_config':
          return cfg
        case 'push_webdav_sync':
          cfg = { ...cfg, gist_id: 'gid-new', last_sync_at: '2026-01-01T00:00:00+00:00' }
          return '2026-01-01T00:00:00+00:00'
        default:
          throw new Error(`unexpected invoke: ${cmd}`)
      }
    })

    render(
      <App>
        <SyncSettings />
      </App>
    )

    const push = await screen.findByRole('button', { name: /立即上传/ })
    await waitFor(() => expect(push).not.toBeDisabled())
    fireEvent.click(push)

    await waitFor(() => expect(mockInvoke).toHaveBeenCalledWith('push_webdav_sync'))
    await waitFor(() => expect(screen.queryByText(/配置有未保存的改动/)).toBeNull())
    await waitFor(() => expect(screen.getByRole('button', { name: /立即上传/ })).not.toBeDisabled())
    await waitFor(() => expect(screen.getByRole('button', { name: /测试连接/ })).not.toBeDisabled())
    await waitFor(() => expect(screen.getByRole('button', { name: /拉取恢复/ })).not.toBeDisabled())
  })

  it('修改表单字段后提示未保存并禁用同步按钮，保存后恢复可点', async () => {
    mockInvoke.mockImplementation(async (cmd: string, args?: { input?: { provider?: string; folder_path?: string } }) => {
      switch (cmd) {
        case 'get_sync_config':
          return baseCfg
        case 'save_sync_config':
          return { ...baseCfg, provider: args?.input?.provider, folder_path: args?.input?.folder_path }
        default:
          throw new Error(`unexpected invoke: ${cmd}`)
      }
    })

    render(
      <App>
        <SyncSettings />
      </App>
    )

    const upload = await screen.findByRole('button', { name: /立即上传/ })
    await waitFor(() => expect(upload).not.toBeDisabled())

    fireEvent.click(screen.getByText('同步文件夹'))
    await waitFor(() => expect(screen.getByText(/配置有未保存的改动/)).toBeInTheDocument())
    expect(screen.getByRole('button', { name: /立即上传/ })).toBeDisabled()

    const folderInput = screen.getByPlaceholderText(/例如 ~\/Library\/Mobile Documents/)
    fireEvent.change(folderInput, { target: { value: '/tmp/x' } })
    fireEvent.click(screen.getByRole('button', { name: '保存配置' }))

    await waitFor(() => expect(mockInvoke).toHaveBeenCalledWith('save_sync_config', expect.anything()))
    await waitFor(() => expect(screen.queryByText(/配置有未保存的改动/)).toBeNull())
    await waitFor(() => expect(screen.getByRole('button', { name: /立即上传/ })).not.toBeDisabled())
  })

  it('在密码框里输入新口令也被视为未保存改动', async () => {
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_sync_config') return baseCfg
      throw new Error(`unexpected invoke: ${cmd}`)
    })
    render(
      <App>
        <SyncSettings />
      </App>
    )
    await screen.findByRole('button', { name: /立即上传/ })
    // 口令输入框是最后一个 password 框（前面可能是 Gist Token / WebDAV 应用密码）
    const inputs = document.querySelectorAll('input[type="password"]')
    fireEvent.change(inputs[inputs.length - 1], { target: { value: 'new-passphrase' } })
    await waitFor(() => expect(screen.getByText(/配置有未保存的改动/)).toBeInTheDocument())
    expect(screen.getByRole('button', { name: /立即上传/ })).toBeDisabled()
  })
})
