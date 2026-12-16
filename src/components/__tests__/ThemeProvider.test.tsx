import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render } from '@testing-library/react'
import { Button } from 'antd'

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({ onThemeChanged: vi.fn().mockResolvedValue(() => {}) }),
}))
vi.mock('@tauri-apps/api/app', () => ({
  setTheme: vi.fn().mockResolvedValue(undefined),
}))

import { ThemeProvider } from '../ThemeProvider'
import { useThemeStore } from '../../stores/themeStore'

describe('ThemeProvider', () => {
  beforeEach(() => {
    localStorage.clear()
    document.documentElement.removeAttribute('data-theme')
    document.documentElement.removeAttribute('data-color-theme')
    document.documentElement.removeAttribute('data-material')
    useThemeStore.setState({ hydrated: false, appThemeMode: 'dark', appTheme: 'dark', selectedTheme: 'default' })
  })

  it('读取持久化主题的前后各渲染一次，hook 顺序保持一致，主题写到 DOM', () => {
    // terminalTheme 是旧版本存的终端主题设置（已移除）：字段还在也要照常读取，其余设置不受影响
    localStorage.setItem('iterminal_theme', JSON.stringify({
      appThemeMode: 'dark', appTheme: 'dark', selectedTheme: 'catppuccin', terminalTheme: 'dracula', version: 3,
    }))
    // 第一次渲染时 hydrated 为 false（不渲染子元素），挂载后读取存储再渲染一次
    const { container } = render(
      <ThemeProvider>
        <Button type="primary">主操作</Button>
      </ThemeProvider>,
    )

    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')
    expect(document.documentElement.getAttribute('data-color-theme')).toBe('catppuccin')
    expect(document.documentElement.getAttribute('data-material')).toBe('cream')
    expect(container.querySelector('.ant-btn-primary')).toHaveTextContent('主操作')
  })
})
