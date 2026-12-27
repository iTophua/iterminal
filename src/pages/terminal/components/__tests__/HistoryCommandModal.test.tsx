import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { HistoryCommandModal, type HistoryCommandModalProps } from '../HistoryCommandModal'

// jsdom 无 ResizeObserver（标题里 Popconfirm 的定位观察器会用到）
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
if (typeof globalThis.ResizeObserver === 'undefined') {
  ;(globalThis as unknown as { ResizeObserver: typeof ResizeObserverStub }).ResizeObserver = ResizeObserverStub
}

const data = [
  { text: 'kubectl get pods -A', count: 4 },
  { text: 'docker ps -a', count: 2 },
  { text: 'tail -f /var/log/app.log', count: 1 },
]

function makeProps(overrides: Partial<HistoryCommandModalProps> = {}): HistoryCommandModalProps {
  return {
    data,
    searchText: '',
    selectedIndex: 0,
    onCancel: vi.fn(),
    onSearchChange: vi.fn(),
    onHoverItem: vi.fn(),
    onSelect: vi.fn(),
    onClearHistory: vi.fn(),
    ...overrides,
  }
}

/** 命令文本所在的 span 外面那一层就是可点击的行 */
const rowOf = (text: string) => screen.getByText(text).parentElement as HTMLElement
/** 行里放命令文本的 span（高亮时文字颜色写在它身上） */
const textSpanOf = (row: HTMLElement) => row.querySelector('span') as HTMLElement

describe('HistoryCommandModal', () => {
  it('渲染标题、搜索框与全部历史命令；搜索框 id 供自动聚焦使用，值受控', () => {
    render(<HistoryCommandModal {...makeProps({ searchText: 'kt' })} />)
    expect(screen.getByText('历史命令')).toBeInTheDocument()

    const input = screen.getByPlaceholderText('搜索...')
    expect(input).toHaveAttribute('id', 'history-search-input')
    expect(input).toHaveValue('kt')

    for (const item of data) expect(screen.getByText(item.text)).toBeInTheDocument()
  })

  it('选中行高亮：背景主色、文字反色；其它行透明、常规文字色', () => {
    render(<HistoryCommandModal {...makeProps({ selectedIndex: 1 })} />)
    const [first, second, third] = data.map(item => rowOf(item.text))

    expect(second.style.background).toBe('var(--color-primary)')
    expect(textSpanOf(second).style.color).toBe('var(--color-text-inverse)')
    for (const other of [first, third]) {
      expect(other.style.background).toBe('transparent')
      expect(textSpanOf(other).style.color).toBe('var(--color-text)')
    }
  })

  it('输入搜索词触发 onSearchChange', () => {
    const props = makeProps()
    render(<HistoryCommandModal {...props} />)
    fireEvent.change(screen.getByPlaceholderText('搜索...'), { target: { value: 'docker' } })
    expect(props.onSearchChange).toHaveBeenCalledTimes(1)
    expect(props.onSearchChange).toHaveBeenCalledWith('docker')
  })

  it('点击某一行触发 onSelect(命令文本)', () => {
    const props = makeProps()
    render(<HistoryCommandModal {...props} />)
    fireEvent.click(rowOf('docker ps -a'))
    expect(props.onSelect).toHaveBeenCalledTimes(1)
    expect(props.onSelect).toHaveBeenCalledWith('docker ps -a')
  })

  it('悬停某一行触发 onHoverItem(它在列表里的下标)', () => {
    const props = makeProps()
    render(<HistoryCommandModal {...props} />)
    fireEvent.mouseEnter(rowOf('tail -f /var/log/app.log'))
    expect(props.onHoverItem).toHaveBeenCalledTimes(1)
    expect(props.onHoverItem).toHaveBeenCalledWith(2)
    // 悬停不是选中
    expect(props.onSelect).not.toHaveBeenCalled()
  })

  it('「清空」需要确认：先弹确认；点取消不清空，点确定才调用 onClearHistory', async () => {
    const props = makeProps()
    render(<HistoryCommandModal {...props} />)

    fireEvent.click(screen.getByRole('button', { name: /清\s*空/ }))
    expect(await screen.findByText('确定清空历史命令？')).toBeInTheDocument()
    expect(screen.getByText('此操作不可撤销')).toBeInTheDocument()
    expect(props.onClearHistory).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: /^取\s*消$/ }))
    // 关闭后 antd 只是把气泡隐藏（display: none），DOM 还在：按「不可见 / 按钮不可访问」判断
    await waitFor(() => expect(screen.getByText('确定清空历史命令？')).not.toBeVisible())
    expect(screen.queryByRole('button', { name: /^确\s*定$/ })).toBeNull()
    expect(props.onClearHistory).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: /清\s*空/ }))
    await waitFor(() => expect(screen.getByRole('button', { name: /^确\s*定$/ })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: /^确\s*定$/ }))
    expect(props.onClearHistory).toHaveBeenCalledTimes(1)
  })

  it('点关闭图标或按 Esc 触发 onCancel', () => {
    const props = makeProps()
    render(<HistoryCommandModal {...props} />)

    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(props.onCancel).toHaveBeenCalledTimes(1)

    fireEvent.keyDown(document.querySelector('.ant-modal-wrap') as HTMLElement, { key: 'Escape', keyCode: 27 })
    expect(props.onCancel).toHaveBeenCalledTimes(2)
  })
})
