import { describe, expect, it, vi } from 'vitest'
import { useState } from 'react'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { ContextMenu } from '../ContextMenu'
import type { TreeNode } from '../types'

const fileNode: TreeNode = {
  key: '/root/app.zip',
  title: 'app.zip',
  isDirectory: false,
  isLeaf: true,
  path: '/root/app.zip',
}

const dirNode: TreeNode = {
  key: '/root/logs',
  title: 'logs',
  isDirectory: true,
  isLeaf: false,
  path: '/root/logs',
}

function makeHandlers() {
  return {
    onRefresh: vi.fn(),
    onNewFile: vi.fn(),
    onNewFolder: vi.fn(),
    onPreview: vi.fn(),
    onEdit: vi.fn(),
    onEditExternal: vi.fn(),
    onRename: vi.fn(),
    onChmod: vi.fn(),
    onCopyTo: vi.fn(),
    onMoveTo: vi.fn(),
    onDownload: vi.fn(),
    onUpload: vi.fn(),
    onUploadFolder: vi.fn(),
    onCopyName: vi.fn(),
    onCopyPath: vi.fn(),
    onCompress: vi.fn(),
    onExtract: vi.fn(),
    onDelete: vi.fn(),
  }
}

function Harness({
  position = { x: 10, y: 10 },
  selectedNode = fileNode,
  handlers,
  onClose,
}: {
  position?: { x: number; y: number }
  selectedNode?: TreeNode | null
  handlers: ReturnType<typeof makeHandlers>
  onClose?: () => void
}) {
  const [open, setOpen] = useState(true)
  return (
    <ContextMenu
      visible={open}
      position={position}
      selectedNode={selectedNode}
      onClose={() => {
        setOpen(false)
        onClose?.()
      }}
      {...handlers}
    />
  )
}

function FocusHarness({ handlers }: { handlers: ReturnType<typeof makeHandlers> }) {
  const [open, setOpen] = useState(false)
  return (
    <div>
      <button type="button" onClick={() => setOpen(true)}>打开菜单</button>
      <ContextMenu
        visible={open}
        position={{ x: 20, y: 20 }}
        selectedNode={fileNode}
        onClose={() => setOpen(false)}
        {...handlers}
      />
    </div>
  )
}

describe('ContextMenu', () => {
  it('渲染 menu / menuitem / separator 语义，打开后聚焦菜单', async () => {
    const handlers = makeHandlers()
    render(<Harness handlers={handlers} />)
    const menu = screen.getByRole('menu', { name: '文件操作菜单' })
    expect(menu).toBeInTheDocument()
    expect(screen.getAllByRole('menuitem')).toHaveLength(18)
    expect(screen.getAllByRole('separator').length).toBeGreaterThan(0)
    await waitFor(() => expect(document.activeElement).toBe(menu))
  })

  it('左右/上下都夹回视口内：贴近右下角时不被裁掉', async () => {
    const handlers = makeHandlers()
    render(<Harness handlers={handlers} position={{ x: 1000, y: 1200 }} />)
    const menu = screen.getByRole('menu')
    await waitFor(() => {
      // jsdom 下无布局尺寸，菜单宽度回退 180、高度回退 0；视口 1024x768，边距 8
      expect(menu.style.left).toBe(`${window.innerWidth - 180 - 8}px`)
      expect(menu.style.top).toBe(`${window.innerHeight - 8}px`)
    })
  })

  it('位置在视口内时保持原坐标', async () => {
    const handlers = makeHandlers()
    render(<Harness handlers={handlers} position={{ x: 120, y: 90 }} />)
    const menu = screen.getByRole('menu')
    await waitFor(() => {
      expect(menu.style.left).toBe('120px')
      expect(menu.style.top).toBe('90px')
    })
  })

  it('方向键循环跳过禁用项与分隔线，Enter 触发并关闭', async () => {
    const handlers = makeHandlers()
    const onClose = vi.fn()
    // 文件夹：预览/编辑/用本机编辑器打开/解压均为禁用项
    render(<Harness handlers={handlers} selectedNode={dirNode} onClose={onClose} />)
    const menu = screen.getByRole('menu')
    await waitFor(() => expect(document.activeElement).toBe(menu))

    // 第一项是「刷新」
    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    fireEvent.keyDown(menu, { key: 'Enter' })
    expect(handlers.onRefresh).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('ArrowUp 从末尾跳到最后一项可用操作，跳过被禁用的「解压」', async () => {
    const handlers = makeHandlers()
    render(<Harness handlers={handlers} selectedNode={dirNode} />)
    const menu = screen.getByRole('menu')
    await waitFor(() => expect(document.activeElement).toBe(menu))

    // 最后一项可用是「删除」（解压对文件夹禁用）；往上一项应是「压缩」
    fireEvent.keyDown(menu, { key: 'End' })
    fireEvent.keyDown(menu, { key: 'ArrowUp' })
    fireEvent.keyDown(menu, { key: 'Enter' })
    expect(handlers.onCompress).toHaveBeenCalledTimes(1)
    expect(handlers.onExtract).not.toHaveBeenCalled()
    expect(handlers.onDelete).not.toHaveBeenCalled()
  })

  it('Escape 关闭菜单', async () => {
    const handlers = makeHandlers()
    const onClose = vi.fn()
    render(<Harness handlers={handlers} onClose={onClose} />)
    const menu = screen.getByRole('menu')
    await waitFor(() => expect(document.activeElement).toBe(menu))
    fireEvent.keyDown(menu, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('鼠标点击菜单项仍然正常触发并关闭', async () => {
    const handlers = makeHandlers()
    const onClose = vi.fn()
    render(<Harness handlers={handlers} onClose={onClose} />)
    fireEvent.click(screen.getByRole('menuitem', { name: '重命名' }))
    expect(handlers.onRename).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('不可用项标记 aria-disabled 且点击不触发', async () => {
    const handlers = makeHandlers()
    render(<Harness handlers={handlers} selectedNode={dirNode} />)
    const preview = screen.getByRole('menuitem', { name: '预览' })
    expect(preview).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(preview)
    expect(handlers.onPreview).not.toHaveBeenCalled()
  })

  it('打开时记录原焦点，Escape / Enter 关闭后把焦点还给触发元素', async () => {
    const handlers = makeHandlers()
    render(<FocusHarness handlers={handlers} />)
    const trigger = screen.getByRole('button', { name: '打开菜单' })
    trigger.focus()
    expect(document.activeElement).toBe(trigger)

    fireEvent.click(trigger)
    const menu = screen.getByRole('menu')
    await waitFor(() => expect(document.activeElement).toBe(menu))

    fireEvent.keyDown(menu, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(trigger)

    // 再次打开并用 Enter 触发「刷新」，关闭后焦点同样回到触发元素
    fireEvent.click(trigger)
    const menu2 = screen.getByRole('menu')
    await waitFor(() => expect(document.activeElement).toBe(menu2))
    fireEvent.keyDown(menu2, { key: 'ArrowDown' })
    fireEvent.keyDown(menu2, { key: 'Enter' })
    expect(handlers.onRefresh).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(trigger)
  })

  it('原焦点在 body 时，关闭菜单后回退聚焦文件列表容器', async () => {
    const handlers = makeHandlers()
    render(
      <>
        <div className="file-list-container" tabIndex={0} data-testid="file-list">列表</div>
        <Harness handlers={handlers} />
      </>,
    )
    const menu = screen.getByRole('menu')
    await waitFor(() => expect(document.activeElement).toBe(menu))
    fireEvent.keyDown(menu, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(screen.getByTestId('file-list'))
  })

  it('键盘高亮通过 aria-activedescendant 指向当前菜单项', async () => {
    const handlers = makeHandlers()
    render(<Harness handlers={handlers} />)
    const menu = screen.getByRole('menu')
    await waitFor(() => expect(document.activeElement).toBe(menu))
    expect(menu).not.toHaveAttribute('aria-activedescendant')

    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    const activeId = menu.getAttribute('aria-activedescendant')
    expect(activeId).toBeTruthy()
    expect(document.getElementById(activeId!)).toBeTruthy()
    expect(document.getElementById(activeId!)?.textContent).toContain('刷新')

    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    const nextId = menu.getAttribute('aria-activedescendant')
    expect(nextId).not.toBe(activeId)
    expect(document.getElementById(nextId!)?.textContent).toContain('新建文件')
  })
})
