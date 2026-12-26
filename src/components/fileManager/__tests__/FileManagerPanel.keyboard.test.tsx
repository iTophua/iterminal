import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { App } from 'antd'
import FileManagerPanel from '../../FileManagerPanel'
import { mockInvoke } from '../../../test/setup'
import { useTerminalStore } from '../../../stores/terminalStore'

// 拖拽监听用到 Tauri webview，jsdom 下 mock 掉
vi.mock('@tauri-apps/api/webview', () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: vi.fn(async () => () => {}),
  }),
}))

const CONNECTION_ID = 'c1'

const rootFiles = [
  { name: 'a.txt', path: '/root/a.txt', is_directory: false, size: 10, modified: '2026-01-01 00:00', permissions: '644' },
  { name: 'docs', path: '/root/docs', is_directory: true, size: 4096, modified: '2026-01-01 00:00', permissions: '755' },
]
const docsFiles = [
  { name: 'inside.txt', path: '/root/docs/inside.txt', is_directory: false, size: 5, modified: '2026-01-01 00:00', permissions: '644' },
]

beforeAll(() => {
  if (typeof globalThis.ResizeObserver === 'undefined') {
    class ResizeObserverStub {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    ;(globalThis as unknown as { ResizeObserver: typeof ResizeObserverStub }).ResizeObserver = ResizeObserverStub
  }
})

beforeEach(() => {
  mockInvoke.mockReset()
  mockInvoke.mockImplementation(async (cmd: string, args?: { path?: string }) => {
    if (cmd === 'list_directory') return args?.path === '/root/docs' ? docsFiles : rootFiles
    return undefined
  })
  // 列表视图：列表项可直接点击选中，便于验证键盘快捷键
  localStorage.setItem('iterminal_file_view_mode', 'list')
  useTerminalStore.setState({
    currentPaths: { [CONNECTION_ID]: '/root' },
    expandedKeys: { [CONNECTION_ID]: [] },
  })
})

afterEach(() => {
  cleanup()
  localStorage.removeItem('iterminal_file_view_mode')
  useTerminalStore.setState({ currentPaths: {}, expandedKeys: {} })
})

function renderPanel() {
  return render(
    <App>
      <FileManagerPanel connectionId={CONNECTION_ID} visible onClose={() => {}} />
    </App>,
  )
}

/**
 * 面板打开时 useFileManager 会加载两次目录：跟随终端路径的 effect（立即）和 200ms 定时器。
 * 第二次根目录加载会按「导航」逻辑清空选中项；等两次都结束再交互，避免与测试里的点击/F2 抢时序。
 */
/**
 * 等面板的初始目录加载落定。
 * 初始只应请求一次：跟随 effect 在面板打开时立即加载当前路径，200ms 定时器只补它没覆盖的情况
 * （以前两个 effect 各加载一次，第二次 isRoot 加载会清空用户刚选中的节点）。
 * 这里同时守住「不再重复请求」：若回到双加载，toBe(1) 会失败。
 */
async function settleInitialLoads() {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 300))
  })
  await waitFor(() => {
    expect(
      mockInvoke.mock.calls.filter(call => call[0] === 'list_directory').length,
    ).toBeGreaterThanOrEqual(1)
  }, { timeout: 5000 })
  expect(
    mockInvoke.mock.calls.filter(call => call[0] === 'list_directory').length,
  ).toBe(1)
}

describe('FileManagerPanel 键盘快捷键集成', () => {
  it('F2 打开重命名；重命名弹窗输入框里的 Delete / F2 不触发列表快捷键，Enter 才提交重命名', async () => {
    renderPanel()
    const itemTitle = await screen.findByText('a.txt', {}, { timeout: 5000 })
    await settleInitialLoads()

    fireEvent.click(itemTitle)
    const list = screen.getByLabelText('文件列表')
    // 点击列表项后焦点交给列表容器，后续快捷键才收得到
    expect(document.activeElement).toBe(list)

    fireEvent.keyDown(document.activeElement!, { key: 'F2' })
    const input = await screen.findByDisplayValue('a.txt', {}, { timeout: 5000 })
    expect(screen.getByText('重命名')).toBeInTheDocument()

    // 弹窗输入框里按 Delete / F2：不能触发删除确认或第二次重命名
    fireEvent.keyDown(input, { key: 'Delete' })
    fireEvent.keyDown(input, { key: 'F2' })
    fireEvent.keyDown(input, { key: 'Backspace' })
    expect(screen.queryByText('确认删除')).toBeNull()
    expect(mockInvoke).not.toHaveBeenCalledWith('delete_file', expect.anything())
    expect(mockInvoke).not.toHaveBeenCalledWith('delete_directory', expect.anything())

    // 输入框里 Enter 走重命名确认（而不是“打开旧文件”）
    fireEvent.change(input, { target: { value: 'b.txt' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith('rename_file', {
        connectionId: CONNECTION_ID,
        oldPath: '/root/a.txt',
        newPath: '/root/b.txt',
      })
    }, { timeout: 5000 })
  })

  it('右键菜单打开时 Esc 只关菜单并把焦点还给列表，选中项保留；随后 Delete 打开删除确认', async () => {
    renderPanel()
    const itemTitle = await screen.findByText('a.txt', {}, { timeout: 5000 })
    await settleInitialLoads()

    fireEvent.contextMenu(itemTitle)
    const menu = await screen.findByRole('menu', { name: '文件操作菜单' }, { timeout: 5000 })
    await waitFor(() => expect(document.activeElement).toBe(menu), { timeout: 5000 })

    fireEvent.keyDown(menu, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull(), { timeout: 5000 })

    // Esc 只关菜单：焦点回到文件列表容器，选中节点仍在
    const list = screen.getByLabelText('文件列表')
    expect(document.activeElement).toBe(list)
    expect(screen.queryByText('确认删除')).toBeNull()

    fireEvent.keyDown(list, { key: 'Delete' })
    expect(await screen.findByText('确认删除', {}, { timeout: 5000 })).toBeInTheDocument()
    expect(screen.getByText('a.txt', { selector: 'b' })).toBeInTheDocument()
  })

  it('进入子目录后清空旧选中项：Delete / F2 不会作用到刚离开的旧文件，选中新文件后 F2 正常', async () => {
    renderPanel()
    const itemTitle = await screen.findByText('a.txt', {}, { timeout: 5000 })
    await settleInitialLoads()

    fireEvent.click(itemTitle)
    const list = screen.getByLabelText('文件列表')
    expect(document.activeElement).toBe(list)

    // 双击目录进入 /root/docs
    fireEvent.doubleClick(screen.getByText('docs'))
    await screen.findByText('inside.txt', {}, { timeout: 5000 })

    // 旧选中节点已清空：按 Delete / F2 不应弹旧文件的删除确认或重命名
    fireEvent.keyDown(list, { key: 'Delete' })
    expect(screen.queryByText('确认删除')).toBeNull()
    fireEvent.keyDown(list, { key: 'F2' })
    expect(screen.queryByText('重命名')).toBeNull()

    // 选中新目录里的文件后 F2 正常指向新文件
    fireEvent.click(screen.getByText('inside.txt'))
    fireEvent.keyDown(list, { key: 'F2' })
    expect(await screen.findByDisplayValue('inside.txt', {}, { timeout: 5000 })).toBeInTheDocument()
    expect(screen.queryByDisplayValue('a.txt')).toBeNull()
  })
})
