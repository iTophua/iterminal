import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { ShortcutHelpModal } from '../ShortcutHelpModal'

describe('ShortcutHelpModal', () => {
  it('快捷键按分类分组显示，并包含命令面板 / 设置等通用快捷键', () => {
    render(<ShortcutHelpModal visible onClose={() => {}} />)
    for (const label of ['通用', '终端', '编辑与搜索', '会话与分屏']) {
      expect(screen.getByRole('region', { name: label })).toBeInTheDocument()
    }
    expect(screen.getByText('命令面板（驾驶舱）')).toBeInTheDocument()
    expect(screen.getByText('打开设置')).toBeInTheDocument()
    expect(screen.getByText('搜索终端内容')).toBeInTheDocument()
  })
})
