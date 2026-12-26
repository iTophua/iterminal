import { describe, it, expect, vi } from 'vitest'
import { useState } from 'react'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { TabContextMenu, type TabMenuEntry } from '../TabContextMenu'

function Harness({ onPick, onClose }: { onPick: () => void; onClose?: () => void }) {
  const [open, setOpen] = useState(true)
  const items: TabMenuEntry[] = [
    { key: 'one', label: '第一项', onClick: onPick },
    { separator: true },
    { key: 'disabled', label: '禁用项', disabled: true, onClick: () => {} },
    { key: 'two', label: '第二项', onClick: () => {} },
  ]
  return (
    <TabContextMenu
      x={10}
      y={10}
      visible={open}
      items={items}
      onClose={() => {
        setOpen(false)
        onClose?.()
      }}
    />
  )
}

describe('TabContextMenu 键盘操作', () => {
  it('渲染 menu / menuitem 语义，打开后聚焦第一项', async () => {
    render(<Harness onPick={vi.fn()} />)
    expect(screen.getByRole('menu')).toBeInTheDocument()
    expect(screen.getAllByRole('menuitem')).toHaveLength(3)
    await waitFor(() => expect(document.activeElement?.getAttribute('role')).toBe('menuitem'))
    expect(document.activeElement?.textContent).toContain('第一项')
  })

  it('方向键跳过禁用项，Enter 触发并关闭', async () => {
    const onPick = vi.fn()
    render(<Harness onPick={onPick} />)
    await waitFor(() => expect(document.activeElement?.getAttribute('role')).toBe('menuitem'))
    expect(document.activeElement?.textContent).toContain('第一项')

    fireEvent.keyDown(document.activeElement as Element, { key: 'ArrowDown' })
    expect(document.activeElement?.textContent).toContain('第二项')

    fireEvent.keyDown(document.activeElement as Element, { key: 'ArrowUp' })
    expect(document.activeElement?.textContent).toContain('第一项')

    fireEvent.keyDown(document.activeElement as Element, { key: 'Enter' })
    expect(onPick).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('Enter 触发后把焦点还给菜单打开前的元素', async () => {
    // 打开前焦点在一个按钮上；菜单项被触发并卸载后，焦点不能丢在已移除的菜单项上
    const onPick = vi.fn()
    const HarnessWithTrigger = () => {
      const [open, setOpen] = useState(false)
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>触发右键菜单的标签</button>
          <TabContextMenu
            x={10}
            y={10}
            visible={open}
            items={[{ key: 'one', label: '第一项', onClick: onPick }]}
            onClose={() => setOpen(false)}
          />
        </>
      )
    }
    render(<HarnessWithTrigger />)
    const trigger = screen.getByRole('button', { name: '触发右键菜单的标签' })
    trigger.focus()
    fireEvent.click(trigger)
    await waitFor(() => expect(document.activeElement?.getAttribute('role')).toBe('menuitem'))

    fireEvent.keyDown(document.activeElement as Element, { key: 'Enter' })
    expect(onPick).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('menu')).toBeNull()
    await waitFor(() => expect(document.activeElement).toBe(trigger))
  })

  it('Escape 关闭菜单', async () => {
    const onClose = vi.fn()
    render(<Harness onPick={vi.fn()} onClose={onClose} />)
    await waitFor(() => expect(document.activeElement?.getAttribute('role')).toBe('menuitem'))
    expect(document.activeElement?.textContent).toContain('第一项')
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' })
    expect(onClose).toHaveBeenCalled()
    expect(screen.queryByRole('menu')).toBeNull()
  })
})
