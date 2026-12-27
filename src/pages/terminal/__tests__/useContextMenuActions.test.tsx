import { describe, it, expect, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { useContextMenuActions, type ContextMenuActionsDeps } from '../hooks/useContextMenuActions'
import { AI_SELECTION_MAX_CHARS, clipSelection } from '../terminalHelpers'

/** 右键菜单的依赖全是 vi.fn；终端只需要能返回选区 */
function makeDeps(selection: string) {
  const term = { getSelection: () => selection }
  const deps = {
    terminalInstances: { current: { conn_1: term } },
    contextMenu: { visible: true, x: 0, y: 0, sessionKey: 'conn_1' },
    message: { success: vi.fn(), info: vi.fn(), error: vi.fn(), warning: vi.fn() },
    hideContextMenu: vi.fn(),
    connectedConnections: [],
    enqueueWriteRef: { current: vi.fn() },
    noteExternalWrite: vi.fn(),
    setSearchText: vi.fn(),
    setActiveSearchSessionKey: vi.fn(),
    setAiInitialText: vi.fn(),
    setAiModalVisible: vi.fn(),
    setFormatViewerText: vi.fn(),
    setAiChatInitialText: vi.fn(),
    setAiChatVisible: vi.fn(),
    splitPane: vi.fn(),
    teardownSession: vi.fn(),
    closePane: vi.fn(),
  }
  return deps as unknown as ContextMenuActionsDeps
}

describe('useContextMenuActions · 交给 AI 的终端选区都要经过上限', () => {
  // 400 行、每行 100 多个字符：既超过行数上限，也超过字符数上限
  const huge = Array.from({ length: 400 }, (_, i) => `log ${i} ${'x'.repeat(90)}`).join('\n')
  const clipped = clipSelection(huge)

  it('用例本身成立：截断后的选区不超过上限，且比原文短得多', () => {
    expect(clipped.length).toBeLessThanOrEqual(AI_SELECTION_MAX_CHARS)
    expect(huge.length).toBeGreaterThan(AI_SELECTION_MAX_CHARS * 3)
  })

  it('「AI 分析」：预填给 AI 助手弹窗的是截断后的选区', () => {
    const deps = makeDeps(huge)
    const { result } = renderHook(() => useContextMenuActions(deps))
    act(() => result.current.handleAiAnalyze())
    expect(deps.setAiInitialText).toHaveBeenCalledTimes(1)
    expect(deps.setAiInitialText).toHaveBeenCalledWith(clipped)
    expect(deps.setAiModalVisible).toHaveBeenCalledWith(true)
    expect(deps.hideContextMenu).toHaveBeenCalled()
  })

  it('「发送到 AI 对话」：填入对话输入框的是截断后的选区', () => {
    const deps = makeDeps(huge)
    const { result } = renderHook(() => useContextMenuActions(deps))
    act(() => result.current.handleSendToChat())
    expect(deps.setAiChatInitialText).toHaveBeenCalledTimes(1)
    expect(deps.setAiChatInitialText).toHaveBeenCalledWith(`解释这段终端输出：\n\n${clipped}`)
    expect(deps.setAiChatVisible).toHaveBeenCalledWith(true)
  })

  it('「格式化查看」：查看器拿到的仍是全文，截断只发生在交给 AI 的出口', () => {
    const deps = makeDeps(huge)
    const { result } = renderHook(() => useContextMenuActions(deps))
    act(() => result.current.handleFormatSelection())
    expect(deps.setFormatViewerText).toHaveBeenCalledWith(huge)
  })

  it('短选区原样带过去；没有选区时「发送到 AI 对话」只是打开面板', () => {
    const deps = makeDeps('ERROR: timeout')
    const { result } = renderHook(() => useContextMenuActions(deps))
    act(() => result.current.handleSendToChat())
    expect(deps.setAiChatInitialText).toHaveBeenCalledWith('解释这段终端输出：\n\nERROR: timeout')

    const empty = makeDeps('')
    const { result: r2 } = renderHook(() => useContextMenuActions(empty))
    act(() => r2.current.handleSendToChat())
    expect(empty.setAiChatInitialText).toHaveBeenCalledWith('')
    expect(empty.setAiChatVisible).toHaveBeenCalledWith(true)
  })
})
