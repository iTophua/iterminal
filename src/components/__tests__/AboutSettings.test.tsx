import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { mockInvoke } from '../../test/setup'
import AboutSettings from '../AboutSettings'

const { mockOpen } = vi.hoisted(() => ({ mockOpen: vi.fn() }))
vi.mock('@tauri-apps/plugin-shell', () => ({ Command: vi.fn(), open: mockOpen }))

// 写法与 CHANGELOG.md / Release 正文一致
const NOTES = [
  '### 核心功能',
  '',
  '#### 终端与布局',
  '- **双布局模式** - 支持经典布局与驾驶舱布局',
  '- **多会话与分屏** - 多连接标签拖拽排序、嵌套分屏',
  '- **全环境命令建议** - 跨所有连接打通命令历史建议',
  '',
  '### 修复',
  '',
  '- 跟随终端 `cd` 目录失效的问题，详见[更新日志](https://github.com/iTophua/iterminal/blob/main/CHANGELOG.md)和[坏链接](javascript:alert(1))',
].join('\n')

let notesBody = NOTES

/** 后端能收到的命令：其余一律报错，免得悄悄多出一次调用 */
function answer(cmd: string): unknown {
  switch (cmd) {
    case 'get_release_notes':
      return {
        items: [
          {
            version: '0.1.0',
            tag_name: 'v0.1.0',
            name: 'iTerminal v0.1.0',
            body: notesBody,
            published_at: '2026-12-13T12:00:00Z',
            html_url: 'https://github.com/iTophua/iterminal/releases/tag/v0.1.0',
            is_prerelease: false,
          },
        ],
        page: 1,
        has_more: false,
      }
    default:
      throw new Error(`unexpected invoke: ${cmd}`)
  }
}

async function renderNotes() {
  render(<AboutSettings appVersion="0.1.0" />)
  await screen.findByRole('heading', { name: '终端与布局' })
}

describe('AboutSettings 版本更新记录', () => {
  beforeEach(() => {
    mockInvoke.mockReset()
    mockInvoke.mockImplementation(answer)
    mockOpen.mockReset()
    notesBody = NOTES
  })

  it('Release 正文按 Markdown 渲染成标题、列表和加粗，不露出 ## 和 **', async () => {
    await renderNotes()
    expect(screen.getByRole('heading', { name: '核心功能' })).toBeInTheDocument()
    expect(screen.getByText('双布局模式').tagName).toBe('STRONG')
    expect(screen.getAllByRole('listitem')).toHaveLength(4)
    expect(screen.queryByText(/##|\*\*/)).toBeNull()
  })

  it('内容长时默认收起，点「展开全部」显示完整正文，再点「收起」', async () => {
    await renderNotes()
    const notes = document.querySelector('.release-notes') as HTMLElement
    expect(notes.style.maxHeight).toBe('124px')
    expect(notes.querySelector('.release-notes-fade')).not.toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '展开全部' }))
    expect(screen.getByRole('button', { name: '收起' })).toBeInTheDocument()
    expect(notes.style.maxHeight).toBe('')
    expect(notes.querySelector('.release-notes-fade')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '收起' }))
    expect(notes.style.maxHeight).toBe('124px')
  })

  it('链接交给系统浏览器打开，非 http(s) 的不打开', async () => {
    await renderNotes()
    fireEvent.click(screen.getByRole('link', { name: '更新日志' }))
    expect(mockOpen).toHaveBeenCalledTimes(1)
    expect(mockOpen).toHaveBeenCalledWith('https://github.com/iTophua/iterminal/blob/main/CHANGELOG.md')

    // react-markdown 会把 javascript: 这类协议的地址清掉，这里再确认它不会被打开
    const bad = screen.getByText('坏链接').closest('a') ?? screen.getByText('坏链接')
    fireEvent.click(bad)
    expect(bad).not.toHaveAttribute('href', 'javascript:alert(1)')
    expect(mockOpen).toHaveBeenCalledTimes(1)
  })

  it('正文为空时显示「暂无更新说明」', async () => {
    notesBody = '   '
    render(<AboutSettings appVersion="0.1.0" />)
    expect(await screen.findByText('暂无更新说明')).toBeInTheDocument()
  })
})
