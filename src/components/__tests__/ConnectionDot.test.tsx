import { describe, expect, it, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { ConnectionDot, ConnectionColorPicker, CONNECTION_COLORS } from '../ConnectionDot'

describe('ConnectionDot', () => {
  it('没有颜色时不渲染任何东西', () => {
    const { container } = render(<ConnectionDot color={undefined} />)
    expect(container.firstChild).toBeNull()
    const { container: c2 } = render(<ConnectionDot color={null} />)
    expect(c2.firstChild).toBeNull()
  })

  it('渲染带 data-color 的色点，尺寸走 style', () => {
    const { container } = render(<ConnectionDot color="red" size={9} title="生产环境" />)
    const dot = container.querySelector('.conn-dot') as HTMLElement
    expect(dot).toBeTruthy()
    expect(dot.dataset.color).toBe('red')
    expect(dot.style.width).toBe('9px')
    expect(dot.style.height).toBe('9px')
    expect(dot.getAttribute('title')).toBe('生产环境')
  })
})

describe('ConnectionColorPicker', () => {
  it('渲染九种颜色，当前选中的 aria-pressed 为 true', () => {
    render(<ConnectionColorPicker value="green" onChange={() => {}} />)
    const buttons = screen.getAllByRole('button')
    expect(buttons).toHaveLength(CONNECTION_COLORS.length)
    const green = screen.getByRole('button', { name: '颜色：绿' })
    expect(green).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: '颜色：红' })).toHaveAttribute('aria-pressed', 'false')
  })

  it('点未选中的颜色选中它；再点已选中的颜色取消（传 undefined）', () => {
    const onChange = vi.fn()
    render(<ConnectionColorPicker value="red" onChange={onChange} />)
    fireEvent.click(screen.getByRole('button', { name: '颜色：蓝' }))
    expect(onChange).toHaveBeenLastCalledWith('blue')
    fireEvent.click(screen.getByRole('button', { name: '颜色：红' }))
    expect(onChange).toHaveBeenLastCalledWith(undefined)
  })
})