import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import { App } from 'antd'
import AiChatPanel from '../AiChatPanel'
import { listConversations } from '../../services/ai'
import type { AiChatChunk } from '../../services/ai'

// jsdom 无 ResizeObserver（antd 的 Input.TextArea / Tooltip 会用到）
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
if (typeof globalThis.ResizeObserver === 'undefined') {
  ;(globalThis as any).ResizeObserver = ResizeObserverStub
}

vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({
  writeText: vi.fn(async () => {}),
}))

const chatSendStreamMock = vi.fn()

vi.mock('../../services/ai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/ai')>()
  return {
    ...actual,
    listConversations: vi.fn(async () => [
      { id: 'conv-1', title: '测试对话', connectionId: null, createdAt: 1, updatedAt: 2 },
    ]),
    getMessages: vi.fn(async () => []),
    createConversation: vi.fn(async () => (
      { id: 'conv-2', title: '新对话', connectionId: null, createdAt: 3, updatedAt: 4 }
    )),
    chatSendStream: (...args: unknown[]) => chatSendStreamMock(...args),
  }
})

function renderPanel(connectionId: string | null = 'conn-1') {
  return render(
    <App>
      <AiChatPanel connectionId={connectionId} onClose={() => {}} />
    </App>,
  )
}

describe('AiChatPanel 智能体 / 终端上下文开关', () => {
  beforeEach(() => {
    chatSendStreamMock.mockReset()
  })

  it('点击 Switch 只切换一次（不会因冒泡 + onChange 双重切换）', async () => {
    renderPanel()
    const agent = await screen.findByRole('switch', { name: '启用智能体（AI 自主执行命令）' })
    expect(agent).toHaveAttribute('aria-checked', 'true')

    fireEvent.click(agent)
    await waitFor(() => expect(agent).toHaveAttribute('aria-checked', 'false'))
    fireEvent.click(agent)
    await waitFor(() => expect(agent).toHaveAttribute('aria-checked', 'true'))

    const ctx = screen.getByRole('switch', { name: '附带终端上下文' })
    expect(ctx).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(ctx)
    await waitFor(() => expect(ctx).toHaveAttribute('aria-checked', 'false'))
    fireEvent.click(ctx)
    await waitFor(() => expect(ctx).toHaveAttribute('aria-checked', 'true'))
  })

  it('点击整行标签也能切换一次', async () => {
    renderPanel()
    const agent = await screen.findByRole('switch', { name: '启用智能体（AI 自主执行命令）' })
    fireEvent.click(screen.getByText('智能体'))
    await waitFor(() => expect(agent).toHaveAttribute('aria-checked', 'false'))

    const ctx = screen.getByRole('switch', { name: '附带终端上下文' })
    fireEvent.click(screen.getByText('终端上下文'))
    await waitFor(() => expect(ctx).toHaveAttribute('aria-checked', 'false'))
  })

  it('没有连接时智能体开关禁用且整行点击不生效', async () => {
    renderPanel(null)
    const agent = await screen.findByRole('switch', { name: '启用智能体（AI 自主执行命令）' })
    expect(agent).toBeDisabled()
    expect(agent).toHaveAttribute('aria-checked', 'false')
    fireEvent.click(screen.getByText('智能体'))
    expect(agent).toHaveAttribute('aria-checked', 'false')
  })
})

describe('AiChatPanel 发送失败重试', () => {
  beforeEach(() => {
    chatSendStreamMock.mockReset()
  })

  it('出错时显示错误卡片与重试按钮，重试会再次发送同一个提问', async () => {
    chatSendStreamMock
      .mockImplementationOnce(async (
        _conversationId: string,
        _text: string,
        _context: unknown,
        onChunk: (chunk: AiChatChunk) => void,
      ) => {
        onChunk({ error: '网络错误' })
        return { cancel: () => {} }
      })
      .mockImplementationOnce(async (
        _conversationId: string,
        _text: string,
        _context: unknown,
        onChunk: (chunk: AiChatChunk) => void,
      ) => {
        onChunk({ delta: '好的' })
        onChunk({ done: true })
        return { cancel: () => {} }
      })

    renderPanel()
    const textarea = await screen.findByPlaceholderText(/问点什么/)
    fireEvent.change(textarea, { target: { value: '帮我看一下磁盘' } })
    fireEvent.click(screen.getByRole('button', { name: /发送/ }))

    expect(await screen.findByText('发送失败')).toBeInTheDocument()
    expect(screen.getByText('网络错误')).toBeInTheDocument()
    // 首次发送不是重试：必须显式 retry=false（后端据此决定是否复用末尾 user 消息）
    const firstOptions = chatSendStreamMock.mock.calls[0][4] as { retry?: boolean; agentMode?: boolean }
    expect(firstOptions).toMatchObject({ agentMode: true, retry: false })

    fireEvent.click(screen.getByRole('button', { name: /重试/ }))
    await waitFor(() => expect(chatSendStreamMock).toHaveBeenCalledTimes(2))
    // 重试沿用同一个提问，并带 retry: true，让后端复用已持久化的 user 消息
    expect(chatSendStreamMock.mock.calls[1][1]).toBe('帮我看一下磁盘')
    const secondOptions = chatSendStreamMock.mock.calls[1][4] as { retry?: boolean; agentMode?: boolean }
    expect(secondOptions).toMatchObject({ agentMode: true, retry: true })
    expect(await screen.findByText('好的')).toBeInTheDocument()
    expect(screen.queryByText('发送失败')).not.toBeInTheDocument()
  })

  it('普通发送不携带 retry 标记', async () => {
    chatSendStreamMock.mockImplementationOnce(async (
      _conversationId: string,
      _text: string,
      _context: unknown,
      onChunk: (chunk: AiChatChunk) => void,
    ) => {
      onChunk({ delta: '收到' })
      onChunk({ done: true })
      return { cancel: () => {} }
    })

    renderPanel()
    const textarea = await screen.findByPlaceholderText(/问点什么/)
    fireEvent.change(textarea, { target: { value: '普通提问' } })
    fireEvent.click(screen.getByRole('button', { name: /发送/ }))

    await waitFor(() => expect(chatSendStreamMock).toHaveBeenCalledTimes(1))
    expect(chatSendStreamMock.mock.calls[0][1]).toBe('普通提问')
    expect(chatSendStreamMock.mock.calls[0][4]).toMatchObject({ retry: false })
  })
})

describe('AiChatPanel 流式生命周期', () => {
  beforeEach(() => {
    chatSendStreamMock.mockReset()
  })

  it('流式期间保持「停止」按钮；点击停止会取消后端任务并恢复发送', async () => {
    let chunkCb: ((chunk: AiChatChunk) => void) | null = null
    const cancel = vi.fn()
    chatSendStreamMock.mockImplementationOnce(async (
      _conversationId: string,
      _text: string,
      _context: unknown,
      onChunk: (chunk: AiChatChunk) => void,
    ) => {
      chunkCb = onChunk
      return { cancel }
    })

    renderPanel()
    const textarea = await screen.findByPlaceholderText(/问点什么/)
    fireEvent.change(textarea, { target: { value: '跑一个长任务' } })
    fireEvent.click(screen.getByRole('button', { name: /发送/ }))

    // 流建立并返回 cancel 句柄后，发送按钮应变为「停止」并一直保持
    expect(await screen.findByRole('button', { name: /停止/ })).toBeInTheDocument()
    await waitFor(() => expect(chunkCb).not.toBeNull())
    await act(async () => { await Promise.resolve() })
    expect(screen.queryByRole('button', { name: /发送/ })).not.toBeInTheDocument()

    act(() => { chunkCb!({ delta: '处理中' }) })
    expect(await screen.findByText(/处理中/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /停止/ })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /停止/ }))
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(await screen.findByRole('button', { name: /发送/ })).toBeInTheDocument()
  })

  it('done 后才恢复发送状态，可继续发送下一条', async () => {
    let chunkCb: ((chunk: AiChatChunk) => void) | null = null
    chatSendStreamMock.mockImplementation(async (
      _conversationId: string,
      _text: string,
      _context: unknown,
      onChunk: (chunk: AiChatChunk) => void,
    ) => {
      chunkCb = onChunk
      return { cancel: () => {} }
    })

    renderPanel()
    const textarea = await screen.findByPlaceholderText(/问点什么/)
    fireEvent.change(textarea, { target: { value: '第一条' } })
    fireEvent.click(screen.getByRole('button', { name: /发送/ }))
    await waitFor(() => expect(chunkCb).not.toBeNull())

    act(() => { chunkCb!({ delta: '回答' }) })
    expect(await screen.findByText(/回答/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /停止/ })).toBeInTheDocument()

    act(() => { chunkCb!({ done: true }) })
    expect(await screen.findByRole('button', { name: /发送/ })).toBeInTheDocument()

    fireEvent.change(textarea, { target: { value: '第二条' } })
    fireEvent.click(screen.getByRole('button', { name: /发送/ }))
    await waitFor(() => expect(chatSendStreamMock).toHaveBeenCalledTimes(2))
  })

  it('流式期间切走再切回：切走之前到达的工具步骤不会丢', async () => {
    const listMock = vi.mocked(listConversations)
    const defaultList = [{ id: 'conv-1', title: '测试对话', connectionId: null, createdAt: 1, updatedAt: 2 }]
    listMock.mockResolvedValue(defaultList)
    try {
      let chunkCb: ((chunk: AiChatChunk) => void) | null = null
      chatSendStreamMock.mockImplementation(async (
        _conversationId: string,
        _text: string,
        _context: unknown,
        onChunk: (chunk: AiChatChunk) => void,
      ) => {
        chunkCb = onChunk
        return { cancel: () => {} }
      })

      const { rerender } = renderPanel()
      const textarea = await screen.findByPlaceholderText(/问点什么/)
      fireEvent.change(textarea, { target: { value: '排查一下磁盘' } })
      fireEvent.click(screen.getByRole('button', { name: /发送/ }))
      await waitFor(() => expect(chunkCb).not.toBeNull())

      act(() => { chunkCb!({ tool: { status: 'running', name: 'bash', args: 'df -h' } }) })
      expect(await screen.findByText('df -h')).toBeInTheDocument()

      // 切到新建的对话：展示状态清空
      fireEvent.click(screen.getByRole('button', { name: '新建对话' }))
      await waitFor(() => expect(screen.queryByText('df -h')).toBeNull())
      // 切走期间又到达一步
      act(() => { chunkCb!({ tool: { status: 'running', name: 'bash', args: 'free -m' } }) })
      expect(screen.queryByText('free -m')).toBeNull()

      // 切回流式中的对话：当前对话从列表里消失时，自动回落到列表第一个
      rerender(
        <App>
          <AiChatPanel connectionId="conn-2" onClose={() => {}} />
        </App>,
      )
      expect(await screen.findByText('df -h')).toBeInTheDocument()
      expect(screen.getByText('free -m')).toBeInTheDocument()
    } finally {
      listMock.mockImplementation(async () => defaultList)
    }
  })
})
