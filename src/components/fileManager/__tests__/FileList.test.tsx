import { beforeAll, describe, expect, it, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { FileList } from '../FileList'
import type { TreeNode } from '../types'

beforeAll(() => {
  // antd Tree 在 jsdom 下会用到 ResizeObserver；项目测试环境未内置，这里补一个空实现
  if (typeof globalThis.ResizeObserver === 'undefined') {
    class ResizeObserverStub {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    ;(globalThis as unknown as { ResizeObserver: typeof ResizeObserverStub }).ResizeObserver = ResizeObserverStub
  }
})

const treeData: TreeNode[] = [
  {
    key: '/root/secret.txt',
    title: 'secret.txt',
    isDirectory: false,
    isLeaf: true,
    path: '/root/secret.txt',
    size: 12,
  },
  {
    key: '/root/logs',
    title: 'logs',
    isDirectory: true,
    isLeaf: false,
    path: '/root/logs',
  },
]

function makeProps(overrides: Partial<React.ComponentProps<typeof FileList>> = {}) {
  return {
    loading: false,
    treeData,
    viewMode: 'tree' as const,
    expandedKeys: [],
    selectedKeys: [],
    searchResults: [] as TreeNode[],
    searchLoading: false,
    searchActive: false,
    sortField: null,
    sortOrder: 'asc' as const,
    onSelect: vi.fn(),
    onExpand: vi.fn(),
    onRightClick: vi.fn(),
    onSearchSelect: vi.fn(),
    onSortChange: vi.fn(),
    onNavigate: vi.fn(),
    dragTargetPath: null,
    ...overrides,
  }
}

describe('FileList 搜索空结果状态', () => {
  it('搜索已执行且 0 结果时显示"未找到匹配的文件"，不再回落到普通目录树', () => {
    const onClearSearch = vi.fn()
    render(
      <FileList
        {...makeProps({
          searchActive: true,
          searchQuery: 'nginx',
          searchResults: [],
          onClearSearch,
        })}
      />,
    )

    expect(screen.getByText('未找到匹配的文件')).toBeInTheDocument()
    expect(screen.getByText(/没有名称匹配「nginx」的文件/)).toBeInTheDocument()
    // 普通目录树的节点与"空目录"都不应出现
    expect(screen.queryByText('secret.txt')).toBeNull()
    expect(screen.queryByText('logs')).toBeNull()
    expect(screen.queryByText('空目录')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '清除搜索' }))
    expect(onClearSearch).toHaveBeenCalledTimes(1)
  })

  it('搜索结果为 0 但仍在加载时显示 loading，不提前报"未找到"', () => {
    render(
      <FileList
        {...makeProps({
          searchActive: true,
          searchQuery: 'nginx',
          searchResults: [],
          searchLoading: true,
        })}
      />,
    )
    expect(screen.queryByText('未找到匹配的文件')).toBeNull()
  })

  it('搜索有结果时显示结果数量与路径，点击选中结果', () => {
    const onSearchSelect = vi.fn()
    const hit: TreeNode = {
      key: '/root/conf/nginx.conf',
      title: 'nginx.conf',
      isDirectory: false,
      isLeaf: true,
      path: '/root/conf/nginx.conf',
    }
    render(
      <FileList
        {...makeProps({
          searchActive: true,
          searchQuery: 'nginx',
          searchResults: [hit],
          onSearchSelect,
        })}
      />,
    )
    expect(screen.getByText(/找到 1 个结果/)).toBeInTheDocument()
    expect(screen.queryByText('未找到匹配的文件')).toBeNull()
    fireEvent.click(screen.getByText('nginx.conf'))
    expect(onSearchSelect).toHaveBeenCalledWith(hit)
  })

  it('未处于搜索状态时正常渲染目录树', () => {
    render(<FileList {...makeProps()} />)
    expect(screen.queryByText('未找到匹配的文件')).toBeNull()
    expect(screen.getByText('secret.txt')).toBeInTheDocument()
    expect(screen.getByText('logs')).toBeInTheDocument()
  })

  it('列表容器可聚焦并把键盘事件交给外部处理（Enter/Delete/F2/Esc）', () => {
    const onKeyDown = vi.fn()
    render(<FileList {...makeProps({ onKeyDown })} />)
    const container = screen.getByLabelText('文件列表')
    expect(container).toHaveAttribute('tabindex', '0')
    fireEvent.keyDown(container, { key: 'F2' })
    expect(onKeyDown).toHaveBeenCalledTimes(1)
  })
})
