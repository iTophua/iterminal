import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { App } from 'antd'
import { MemoryRouter } from 'react-router-dom'
import { mockInvoke } from '../../test/setup'
import SshConfigImport from '../SshConfigImport'
import type { SshConfigEntry } from '../../services/sshConfig'
import Connections from '../../pages/Connections'
import { useTerminalStore, type Connection } from '../../stores/terminalStore'

// Connections 页导出用到 writeTextFile，setup 里的 plugin-fs mock 没列它
vi.mock('@tauri-apps/plugin-fs', () => ({
  readFile: vi.fn(),
  writeFile: vi.fn(),
  writeTextFile: vi.fn(),
}))

// antd 6 的弹窗会用到 ResizeObserver，jsdom 没有
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
if (typeof globalThis.ResizeObserver === 'undefined') {
  ;(globalThis as unknown as { ResizeObserver: typeof ResizeObserverStub }).ResizeObserver = ResizeObserverStub
}

const entries: SshConfigEntry[] = [
  { alias: 'prod', host_name: '10.0.0.1', port: 22, user: 'root', identity_file: null, proxy_jump: null, unsupported: null, line: 1 },
  { alias: 'staging', host_name: '10.0.0.2', port: 2222, user: 'deploy', identity_file: '~/.ssh/id_ed25519', proxy_jump: null, unsupported: null, line: 4 },
  { alias: 'weird', host_name: '10.0.0.3', port: 22, user: null, identity_file: null, proxy_jump: null, unsupported: 'ProxyCommand', line: 8 },
]

function answer(cmd: string, args: Record<string, unknown> = {}): unknown {
  switch (cmd) {
    case 'preview_ssh_config':
      return entries
    case 'import_ssh_config':
      return { imported: (args.entries as unknown[]).length, skipped: [] }
    default:
      throw new Error(`unexpected invoke: ${cmd}`)
  }
}

describe('SshConfigImport', () => {
  beforeEach(() => {
    mockInvoke.mockReset()
    mockInvoke.mockImplementation(answer)
  })

  it('导入成功后调用 onImported，外层可立即刷新连接列表', async () => {
    const onImported = vi.fn()
    render(
      <App>
        <SshConfigImport onImported={onImported} />
      </App>
    )

    fireEvent.click(screen.getByRole('button', { name: /导入 ssh config/ }))
    await waitFor(() => expect(mockInvoke).toHaveBeenCalledWith('preview_ssh_config'))
    await screen.findByText('prod')
    // 不支持的条目默认不勾选：可选中的只有 prod / staging
    expect(screen.getByText('ProxyCommand 暂不支持')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '导入 2 个' }))

    await waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith('import_ssh_config', {
        entries: [entries[0], entries[1]],
        group: '默认',
      })
    )
    await waitFor(() => expect(onImported).toHaveBeenCalledTimes(1))
  })

  it('受控 open：外部打开时加载预览，取消时通知 onOpenChange(false)；不渲染自带按钮', async () => {
    const onOpenChange = vi.fn()
    const { rerender } = render(
      <App>
        <SshConfigImport open={false} onOpenChange={onOpenChange} />
      </App>
    )

    expect(mockInvoke).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: /导入 ssh config/ })).toBeNull()

    rerender(
      <App>
        <SshConfigImport open onOpenChange={onOpenChange} />
      </App>
    )
    await waitFor(() => expect(mockInvoke).toHaveBeenCalledWith('preview_ssh_config'))
    await screen.findByText('prod')

    // antd 会在两个汉字之间自动插空格（「取 消」），用正则匹配
    fireEvent.click(screen.getByRole('button', { name: /取\s*消/ }))
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
  })
})

const importedRecord = {
  id: 'conn-prod',
  name: 'prod',
  host: '10.0.0.1',
  port: 22,
  username: 'root',
  password: null,
  key_file: null,
  key_passphrase: null,
  auth_method: null,
  jump_host_id: null,
  color: null,
  group_name: '默认',
  tags: null,
  last_connected_at: null,
  created_at: null,
  updated_at: null,
}

describe('Connections 页面：ssh config 导入后刷新', () => {
  it('工具栏「导入 → 导入 ~/.ssh/config」成功后，新连接立即出现在列表里', async () => {
    let savedRecords: Record<string, unknown>[] = []
    mockInvoke.mockReset()
    mockInvoke.mockImplementation(async (cmd: string) => {
      switch (cmd) {
        case 'init_database':
          return true
        case 'get_recent_connections':
          return []
        case 'check_port_reachable':
          return true
        case 'preview_ssh_config':
          return [entries[0]]
        case 'import_ssh_config':
          savedRecords = [importedRecord]
          return { imported: 1, skipped: [] }
        case 'get_connections':
          return savedRecords
        default:
          throw new Error(`unexpected invoke: ${cmd}`)
      }
    })
    useTerminalStore.setState({ allConnections: [], connectionsLoading: false, connectedConnections: [] })

    render(
      <MemoryRouter initialEntries={['/connections']}>
        <App>
          <Connections />
        </App>
      </MemoryRouter>
    )

    expect(await screen.findByText('暂无连接')).toBeInTheDocument()

    // 工具栏「导入」下拉菜单（图标自带 aria-label，所以按按钮文字找）
    const importTrigger = screen.getAllByRole('button').find(el => el.textContent?.trim() === '导入')
    expect(importTrigger).toBeTruthy()
    fireEvent.click(importTrigger!)
    fireEvent.click(await screen.findByRole('menuitem', { name: /导入 ~\/\.ssh\/config/ }))

    await waitFor(() => expect(mockInvoke).toHaveBeenCalledWith('preview_ssh_config'))
    await screen.findByText('prod')
    fireEvent.click(screen.getByRole('button', { name: '导入 1 个' }))

    await waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith('import_ssh_config', { entries: [entries[0]], group: '默认' })
    )
    // 导入后无需刷新页面：列表立刻从后端重新读取并渲染出新连接
    await waitFor(() => expect(useTerminalStore.getState().allConnections).toHaveLength(1))
    // 键盘主操作走卡片里的原生「连接」按钮；卡片本身不再 role=button（避免嵌套按钮的 nested-interactive）
    expect(await screen.findByRole('button', { name: '连接 prod' })).toBeInTheDocument()
    expect(document.querySelector('[data-connection-id="conn-prod"]')).not.toHaveAttribute('role')
  })
})

function clickButtonByText(text: string) {
  const el = screen.getAllByRole('button').find(b => b.textContent?.trim() === text)
  expect(el).toBeTruthy()
  fireEvent.click(el!)
}

describe('Connections 页面：空状态与导出', () => {
  it('搜索无结果时点「清除搜索」只清空搜索词，不会打开新建连接弹窗', async () => {
    mockInvoke.mockReset()
    mockInvoke.mockImplementation(async (cmd: string) => {
      switch (cmd) {
        case 'init_database':
          return true
        case 'get_recent_connections':
          return []
        case 'check_port_reachable':
          return true
        default:
          throw new Error(`unexpected invoke: ${cmd}`)
      }
    })
    useTerminalStore.setState({
      allConnections: [
        { id: 'c1', name: 'Alpha', host: '10.1.1.1', port: 22, username: 'root', group: '默认', tags: [], status: 'offline' },
      ],
      connectionsLoading: false,
      connectedConnections: [],
    })

    render(
      <MemoryRouter initialEntries={['/connections']}>
        <App>
          <Connections />
        </App>
      </MemoryRouter>
    )

    const search = screen.getByLabelText('搜索连接') as HTMLInputElement
    fireEvent.change(search, { target: { value: 'nomatch' } })
    expect(await screen.findByText('未找到匹配的连接')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '清除搜索' }))
    await waitFor(() => expect(search.value).toBe(''))
    expect(screen.getByText('Alpha')).toBeInTheDocument()
    // 没有弹出「新建连接」表单
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('导出默认不带密码；勾选后才传 includePassword=true，重开弹窗恢复默认未勾选', async () => {
    const dialog = await import('@tauri-apps/plugin-dialog')
    vi.mocked(dialog.save).mockResolvedValue('/tmp/iterminal_connections.json')
    mockInvoke.mockReset()
    mockInvoke.mockImplementation(async (cmd: string) => {
      switch (cmd) {
        case 'init_database':
          return true
        case 'get_recent_connections':
          return []
        case 'check_port_reachable':
          return true
        case 'export_connections':
          return '{"connections":[]}'
        default:
          throw new Error(`unexpected invoke: ${cmd}`)
      }
    })
    useTerminalStore.setState({
      allConnections: [
        { id: 'c1', name: 'Alpha', host: '10.1.1.1', port: 22, username: 'root', group: '默认', tags: [], status: 'offline' },
      ],
      connectionsLoading: false,
      connectedConnections: [],
    })

    render(
      <MemoryRouter initialEntries={['/connections']}>
        <App>
          <Connections />
        </App>
      </MemoryRouter>
    )

    clickButtonByText('导出')
    const passwordCheckbox = await screen.findByRole('checkbox', { name: '包含密码与私钥口令（明文）' })
    expect(passwordCheckbox).not.toBeChecked()
    expect(screen.getByText('不勾选时导出的 JSON 不含密码与私钥口令，导入后需要重新填写。')).toBeInTheDocument()

    const exportDialog = screen.getByRole('dialog')
    fireEvent.click(within(exportDialog).getByRole('button', { name: /导\s*出/ }))
    await waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith('export_connections', { connectionIds: ['c1'], includePassword: false })
    )

    // 重新打开：仍默认不勾选
    clickButtonByText('导出')
    const reopened = await screen.findByRole('checkbox', { name: '包含密码与私钥口令（明文）' })
    expect(reopened).not.toBeChecked()

    fireEvent.click(reopened)
    expect(reopened).toBeChecked()
    expect(await screen.findByText('导出的 JSON 将包含明文密码与私钥口令')).toBeInTheDocument()
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /导\s*出/ }))
    await waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith('export_connections', { connectionIds: ['c1'], includePassword: true })
    )
  })
})

/** Connections 页里除导入/导出以外会调用的后端命令 */
function baseAnswer(extra: Record<string, (args: Record<string, unknown>) => unknown> = {}) {
  return async (cmd: string, args: Record<string, unknown> = {}): Promise<unknown> => {
    switch (cmd) {
      case 'init_database':
        return true
      case 'get_recent_connections':
        return []
      case 'check_port_reachable':
        return true
      default:
        if (Object.prototype.hasOwnProperty.call(extra, cmd)) return extra[cmd](args)
        throw new Error(`unexpected invoke: ${cmd}`)
    }
  }
}

const oneOfflineConnection: Connection = { id: 'c1', name: 'Alpha', host: '10.1.1.1', port: 22, username: 'root', group: '默认', tags: [], status: 'offline' }

function renderConnections(url = '/connections') {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <App>
        <Connections />
      </App>
    </MemoryRouter>
  )
}

describe('Connections 页面：筛选空状态', () => {
  it('按分组筛选无结果时给「查看全部连接」，点击后清掉 URL 分组并显示全部连接', async () => {
    mockInvoke.mockReset()
    mockInvoke.mockImplementation(baseAnswer())
    useTerminalStore.setState({ allConnections: [{ ...oneOfflineConnection }], connectionsLoading: false, connectedConnections: [] })

    renderConnections('/connections?group=生产环境')

    expect(await screen.findByText('未找到匹配的连接')).toBeInTheDocument()
    expect(screen.queryByText('Alpha')).toBeNull()

    clickButtonByText('查看全部连接')
    await waitFor(() => expect(screen.getByText('Alpha')).toBeInTheDocument())
    // 不再有分组筛选空态
    expect(screen.queryByRole('button', { name: '查看全部连接' })).toBeNull()
  })

  it('只有空白搜索词 + 没有连接时仍按「暂无连接」处理：新建连接照常可用，且不显示「清除搜索」', async () => {
    mockInvoke.mockReset()
    mockInvoke.mockImplementation(baseAnswer())
    useTerminalStore.setState({ allConnections: [], connectionsLoading: false, connectedConnections: [] })

    renderConnections()

    expect(await screen.findByText('暂无连接')).toBeInTheDocument()
    const search = screen.getByLabelText('搜索连接') as HTMLInputElement
    fireEvent.change(search, { target: { value: '   ' } })

    // 空白不算有效搜索：标题仍是「暂无连接」，也没有「清除搜索」
    expect(screen.getByText('暂无连接')).toBeInTheDocument()
    expect(screen.queryByText('未找到匹配的连接')).toBeNull()
    expect(screen.queryByRole('button', { name: '清除搜索' })).toBeNull()

    const emptyState = screen.getByText('暂无连接').closest('.empty-state') as HTMLElement
    const createButton = within(emptyState).getAllByRole('button').find(b => b.textContent?.trim() === '新建连接')
    expect(createButton).toBeTruthy()
    fireEvent.click(createButton!)
    expect(await screen.findByRole('dialog')).toBeInTheDocument()
  })

  it('无连接时空状态给「导入 ~/.ssh/config」次级入口，点击后打开预览弹窗', async () => {
    mockInvoke.mockReset()
    mockInvoke.mockImplementation(
      baseAnswer({
        preview_ssh_config: () => [entries[0]],
        import_ssh_config: () => ({ imported: 1, skipped: [] }),
      })
    )
    useTerminalStore.setState({ allConnections: [], connectionsLoading: false, connectedConnections: [] })

    renderConnections()

    expect(await screen.findByText('暂无连接')).toBeInTheDocument()
    const emptyState = screen.getByText('暂无连接').closest('.empty-state') as HTMLElement
    const importButton = within(emptyState).getByText('导入 ~/.ssh/config')
    fireEvent.click(importButton)

    await waitFor(() => expect(mockInvoke).toHaveBeenCalledWith('preview_ssh_config'))
    await screen.findByText('prod')
  })
})

describe('Connections 页面：导入刷新时保留在线状态', () => {
  it('导入后整表重载不把已有连接的 online 状态打回 offline', async () => {
    const alphaRecord = {
      ...importedRecord,
      id: 'c1',
      name: 'Alpha',
      host: '10.1.1.1',
      group_name: '默认',
    }
    let savedRecords: Record<string, unknown>[] = [alphaRecord]

    mockInvoke.mockReset()
    mockInvoke.mockImplementation(
      baseAnswer({
        preview_ssh_config: () => [entries[0]],
        import_ssh_config: () => {
          savedRecords = [alphaRecord, importedRecord]
          return { imported: 1, skipped: [] }
        },
        get_connections: () => savedRecords,
      })
    )
    useTerminalStore.setState({
      allConnections: [{ ...oneOfflineConnection, status: 'online' }],
      connectionsLoading: false,
      connectedConnections: [],
    })

    renderConnections()
    expect(await screen.findByText('Alpha')).toBeInTheDocument()

    const importTrigger = screen.getAllByRole('button').find(el => el.textContent?.trim() === '导入')
    fireEvent.click(importTrigger!)
    fireEvent.click(await screen.findByRole('menuitem', { name: /导入 ~\/\.ssh\/config/ }))
    await screen.findByText('prod', { selector: 'strong' })
    fireEvent.click(screen.getByRole('button', { name: '导入 1 个' }))

    await waitFor(() => expect(useTerminalStore.getState().allConnections).toHaveLength(2))
    const after = useTerminalStore.getState().allConnections
    expect(after.find(c => c.id === 'c1')?.status).toBe('online')
    expect(after.find(c => c.id === 'conn-prod')?.status).toBe('offline')
  })
})
