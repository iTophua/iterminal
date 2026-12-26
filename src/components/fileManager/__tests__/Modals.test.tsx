import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { CompressModal, RenameModal } from '../Modals'

describe('CompressModal 输出后缀只展示一次', () => {
  it('输入框回填基础名，右侧 suffix 只出现一个 .tar.gz', () => {
    render(
      <CompressModal
        visible
        fileName="logs"
        onFileNameChange={vi.fn()}
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    )
    const input = screen.getByDisplayValue('logs') as HTMLInputElement
    expect(input.value).toBe('logs')
    // suffix 是 Input 的装饰，不会重复写进输入框值里；页面上 .tar.gz 只出现一次
    expect(input.value.endsWith('.tar.gz')).toBe(false)
    expect(screen.getAllByText('.tar.gz')).toHaveLength(1)
  })
})

describe('RenameModal 重命名仍显示完整文件名', () => {
  it('保留扩展名，不被压缩后缀逻辑影响', () => {
    render(
      <RenameModal
        visible
        currentValue="app.log"
        onValueChange={vi.fn()}
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    )
    expect(screen.getByDisplayValue('app.log')).toBeInTheDocument()
    expect(screen.queryByText('.tar.gz')).toBeNull()
  })
})
