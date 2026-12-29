import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent, within } from '@testing-library/react'
import { TerminalContextMenu, type TerminalContextMenuProps } from '../TerminalContextMenu'

function makeProps(overrides: Partial<TerminalContextMenuProps> = {}): TerminalContextMenuProps {
  return {
    x: 10,
    y: 20,
    sessionKey: 'conn-7_sess-2',
    hasSelection: false,
    aiEnabled: true,
    cockpitMode: false,
    onSplitPanel: false,
    onCopy: vi.fn(),
    onCopyWithColor: vi.fn(),
    onPaste: vi.fn(),
    onSelectAll: vi.fn(),
    onFind: vi.fn(),
    onFormatSelection: vi.fn(),
    onAiAnalyze: vi.fn(),
    onSendToChat: vi.fn(),
    onSplitHorizontal: vi.fn(),
    onSplitVertical: vi.fn(),
    onCloseSplit: vi.fn(),
    onCockpitNewSession: vi.fn(),
    onDetachToNewWindow: vi.fn(),
    onClose: vi.fn(),
    ...overrides,
  }
}

/** 图标带 aria-label（如 bulb），可访问名是「图标名 + 文案」，所以按正则匹配 */
const item = (name: string | RegExp) => screen.getByRole('menuitem', { name })
const queryItem = (name: string | RegExp) => screen.queryByRole('menuitem', { name })
const menu = () => document.getElementById('terminal-context-menu') as HTMLElement

describe('TerminalContextMenu · 挂载与语义', () => {
  it('通过 portal 挂在 document.body 上，带 id / role / aria-label 与传入的坐标', () => {
    const { container } = render(<TerminalContextMenu {...makeProps()} />)

    // 不渲染在父容器里，而是 body 的直接子节点（useContextMenu 靠这个 id 找菜单）
    expect(container).toBeEmptyDOMElement()
    expect(menu().parentElement).toBe(document.body)
    expect(menu()).toHaveAttribute('role', 'menu')
    expect(menu()).toHaveAttribute('aria-label', '终端右键菜单')
    expect(menu()).toHaveStyle({ position: 'fixed', left: '10px', top: '20px' })
    // 各项都是 menuitem
    expect(within(menu()).getAllByRole('menuitem').length).toBeGreaterThan(0)
  })

  it('固定项：复制 / 复制（保留颜色） / 粘贴 / 全选 / 查找 / 格式化查看，点击各调各的回调', () => {
    const props = makeProps()
    render(<TerminalContextMenu {...props} />)
    const cases = [
      ['复制', props.onCopy],
      ['复制（保留颜色）', props.onCopyWithColor],
      ['粘贴', props.onPaste],
      ['全选', props.onSelectAll],
      ['查找', props.onFind],
      ['格式化查看', props.onFormatSelection],
    ] as const
    for (const [label, callback] of cases) {
      fireEvent.click(within(menu()).getByText(label))
      expect(callback).toHaveBeenCalledTimes(1)
    }
    // 固定项与布局相关项之间有一条分隔线
    expect(screen.getAllByRole('separator')).toHaveLength(1)
    expect(screen.getAllByRole('menuitem')).toHaveLength(12)
  })

  it('菜单里的 click / mousedown 不向外冒泡（终端容器不会再收到一次），菜单上的右键被阻止默认行为', () => {
    const outerClick = vi.fn()
    const outerMouseDown = vi.fn()
    render(
      <div onClick={outerClick} onMouseDown={outerMouseDown}>
        <TerminalContextMenu {...makeProps()} />
      </div>,
    )
    fireEvent.click(within(menu()).getByText('复制'))
    fireEvent.mouseDown(within(menu()).getByText('复制'))
    expect(outerClick).not.toHaveBeenCalled()
    expect(outerMouseDown).not.toHaveBeenCalled()
    // fireEvent 的返回值：被 preventDefault 时为 false
    expect(fireEvent.contextMenu(menu())).toBe(false)
  })
})

describe('TerminalContextMenu · 经典布局', () => {
  it('非分屏面板：提供「水平分屏 / 垂直分屏」，点击各调各的回调，菜单自己不关', () => {
    const props = makeProps({ cockpitMode: false, onSplitPanel: false })
    render(<TerminalContextMenu {...props} />)

    expect(item(/水平分屏/)).toBeInTheDocument()
    expect(item(/垂直分屏/)).toBeInTheDocument()
    expect(queryItem(/关闭分屏/)).toBeNull()
    expect(queryItem(/新建会话窗口|在新窗口打开/)).toBeNull()

    fireEvent.click(item(/水平分屏/))
    expect(props.onSplitHorizontal).toHaveBeenCalledTimes(1)
    expect(props.onSplitVertical).not.toHaveBeenCalled()
    fireEvent.click(item(/垂直分屏/))
    expect(props.onSplitVertical).toHaveBeenCalledTimes(1)
    // 收尾（关闭菜单）由 Terminal 负责
    expect(props.onClose).not.toHaveBeenCalled()
    expect(screen.getAllByRole('menuitem')).toHaveLength(12)
  })

  it('已在分屏面板里：只提供「关闭分屏」', () => {
    const props = makeProps({ onSplitPanel: true })
    render(<TerminalContextMenu {...props} />)

    expect(item(/关闭分屏/)).toBeInTheDocument()
    expect(queryItem(/水平分屏|垂直分屏/)).toBeNull()

    fireEvent.click(item(/关闭分屏/))
    expect(props.onCloseSplit).toHaveBeenCalledTimes(1)
    expect(props.onSplitHorizontal).not.toHaveBeenCalled()
    expect(props.onSplitVertical).not.toHaveBeenCalled()
    expect(screen.getAllByRole('menuitem')).toHaveLength(11)
  })
})

describe('TerminalContextMenu · 驾驶舱', () => {
  it('提供「新建会话窗口 / 在新窗口打开（迁移全部会话）」，点击后以会话 key 里的连接 id 调用并关闭菜单', () => {
    // 驾驶舱下 onSplitPanel 不起作用
    const props = makeProps({ cockpitMode: true, onSplitPanel: true })
    render(<TerminalContextMenu {...props} />)

    expect(queryItem(/分屏/)).toBeNull()
    expect(item(/新建会话窗口/)).toBeInTheDocument()
    expect(item(/在新窗口打开（迁移全部会话）/)).toBeInTheDocument()

    fireEvent.click(item(/新建会话窗口/))
    expect(props.onCockpitNewSession).toHaveBeenCalledTimes(1)
    expect(props.onCockpitNewSession).toHaveBeenCalledWith('conn-7')
    expect(props.onDetachToNewWindow).not.toHaveBeenCalled()
    expect(props.onClose).toHaveBeenCalledTimes(1)

    fireEvent.click(item(/在新窗口打开（迁移全部会话）/))
    expect(props.onDetachToNewWindow).toHaveBeenCalledTimes(1)
    expect(props.onDetachToNewWindow).toHaveBeenCalledWith('conn-7')
    expect(props.onCockpitNewSession).toHaveBeenCalledTimes(1)
    expect(props.onClose).toHaveBeenCalledTimes(2)
  })
})

describe('TerminalContextMenu · AI 项', () => {
  it('aiEnabled=false 时两项都不渲染', () => {
    render(<TerminalContextMenu {...makeProps({ aiEnabled: false })} />)
    expect(queryItem(/AI/)).toBeNull()
    expect(queryItem(/AI 对话/)).toBeNull()
    // 6 个固定项 + 2 个分屏项
    expect(screen.getAllByRole('menuitem')).toHaveLength(10)
  })

  it('aiEnabled=true 时有「AI 分析」与「发送到 AI 对话」，点击各调各的回调', () => {
    const props = makeProps({ aiEnabled: true })
    render(<TerminalContextMenu {...props} />)
    fireEvent.click(item(/AI 分析$/))
    expect(props.onAiAnalyze).toHaveBeenCalledTimes(1)
    fireEvent.click(item(/发送到 AI 对话/))
    expect(props.onSendToChat).toHaveBeenCalledTimes(1)
    expect(props.onAiAnalyze).toHaveBeenCalledTimes(1)
    expect(props.onClose).not.toHaveBeenCalled()
  })

  it('hasSelection 决定文案：有选区是「AI 分析选中内容」，没有选区不带后缀', () => {
    const first = render(<TerminalContextMenu {...makeProps({ hasSelection: true })} />)
    expect(item(/AI 分析选中内容/)).toBeInTheDocument()
    expect(queryItem(/AI 分析$/)).toBeNull()
    first.unmount()

    render(<TerminalContextMenu {...makeProps({ hasSelection: false })} />)
    expect(item(/AI 分析$/)).toBeInTheDocument()
    expect(queryItem(/选中内容/)).toBeNull()
  })
})
