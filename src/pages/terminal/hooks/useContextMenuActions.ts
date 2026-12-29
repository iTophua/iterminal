/** 终端右键菜单的各项动作：复制 / 粘贴 / 全选 / 查找 / AI 分析 / 格式化 / 发送到 AI / 分屏 / 关闭分屏。从 Terminal.tsx 原样抽出 */
import type { ConnectedConnection } from '../../../stores/terminalStore'
import { findPaneBySessionId, getAllSessions, hasSplitChildren } from '../../../utils/paneUtils'
import type { useContextMenu } from '../hooks'
import { invoke } from '@tauri-apps/api/core'
import { readText, writeHtml, writeText } from '@tauri-apps/plugin-clipboard-manager'
import type { Terminal as XTerm } from '@xterm/xterm'
import type { MessageInstance } from 'antd/es/message/interface'
import type React from 'react'
import { useCallback } from 'react'
import { clipSelection } from '../terminalHelpers'
import { buildBlockSelectionHtml, buildSelectionHtml, paletteFromTheme } from '../../../utils/terminalSelectionHtml'
import { blockSelectionText, clearBlockSelection, getBlockSelection } from '../../../utils/terminalBlockSelection'

/** 当前选区文本：矩形（块）选区优先，否则用 xterm 原生选区 */
function selectionTextOf(term: XTerm, sessionKey: string): string {
  const block = getBlockSelection(sessionKey)
  if (block) return blockSelectionText(term.buffer.active, block)
  return term.getSelection()
}

/** useContextMenuActions 需要的、由组件每次渲染提供的值（类型取自 Terminal.tsx 里原声明的类型）。名字与原组件里一致，函数体逐字保留 */
export interface ContextMenuActionsDeps {
  terminalInstances: React.RefObject<{ [key: string]: XTerm; }>
  contextMenu: ReturnType<typeof useContextMenu>["contextMenu"]
  message: MessageInstance
  hideContextMenu: () => void
  connectedConnections: ConnectedConnection[]
  enqueueWriteRef: React.RefObject<(key: string, data: string) => void>
  noteExternalWrite: (key: string, text: string, suppress?: boolean) => void
  setSearchText: (value: React.SetStateAction<string>) => void
  setActiveSearchSessionKey: (value: React.SetStateAction<string | null>) => void
  setAiInitialText: (value: React.SetStateAction<string>) => void
  setAiModalVisible: (value: React.SetStateAction<boolean>) => void
  setFormatViewerText: (value: React.SetStateAction<string | null>) => void
  setAiChatInitialText: (value: React.SetStateAction<string>) => void
  setAiChatVisible: (value: React.SetStateAction<boolean>) => void
  splitPane: (connectionId: string, paneId: string, direction: "horizontal" | "vertical", newPaneId: string, shellId: string) => void
  teardownSession: (key: string, shellId?: string | null) => Promise<void>
  closePane: (connectionId: string, paneId: string) => void
}

export function useContextMenuActions({
  terminalInstances,
  contextMenu,
  message,
  hideContextMenu,
  connectedConnections,
  enqueueWriteRef,
  noteExternalWrite,
  setSearchText,
  setActiveSearchSessionKey,
  setAiInitialText,
  setAiModalVisible,
  setFormatViewerText,
  setAiChatInitialText,
  setAiChatVisible,
  splitPane,
  teardownSession,
  closePane,
}: ContextMenuActionsDeps) {
  // 复制选中内容
  const handleCopy = useCallback(async () => {
    const term = terminalInstances.current[contextMenu.sessionKey]
    if (term) {
      const selection = selectionTextOf(term, contextMenu.sessionKey)
      if (selection) {
        await writeText(selection)
        message.success('已复制')
      } else {
        message.info('请先选择要复制的内容')
      }
    }
    hideContextMenu()
  }, [contextMenu.sessionKey, hideContextMenu, message, terminalInstances])

  // 复制选中内容（保留颜色）：写 text/html（外加纯文本兜底），粘贴到聊天 / 文档时保留终端配色
  const handleCopyWithColor = useCallback(async () => {
    const key = contextMenu.sessionKey
    const term = terminalInstances.current[key]
    const block = getBlockSelection(key)
    if (!term || (!block && !term.hasSelection())) {
      message.info('请先选择要复制的内容')
      hideContextMenu()
      return
    }
    if (block) {
      const { html, text } = buildBlockSelectionHtml(
        term.buffer.active,
        block,
        paletteFromTheme(term.options.theme),
        term.cols,
      )
      if (html) {
        try {
          await writeHtml(html, text)
          message.success('已复制（保留颜色）')
        } catch {
          await writeText(text)
          message.success('已复制为纯文本')
        }
        hideContextMenu()
        return
      }
      message.info('请先选择要复制的内容')
      hideContextMenu()
      return
    }
    const selection = term.getSelection()
    const range = term.getSelectionPosition()
    if (range && selection) {
      const { html, text } = buildSelectionHtml(
        term.buffer.active,
        range,
        paletteFromTheme(term.options.theme),
        term.cols,
      )
      if (html) {
        try {
          await writeHtml(html, text || selection)
          message.success('已复制（保留颜色）')
        } catch {
          // 系统剪贴板不支持 HTML 时退回纯文本
          await writeText(text || selection)
          message.success('已复制为纯文本')
        }
        hideContextMenu()
        return
      }
    }
    await writeText(selection)
    message.success('已复制')
    hideContextMenu()
  }, [contextMenu.sessionKey, hideContextMenu, message, terminalInstances])
  
  const handlePaste = useCallback(async () => {
    const term = terminalInstances.current[contextMenu.sessionKey]
    
    try {
      const text = await readText()
      if (text) {
        const [connId, sessId] = contextMenu.sessionKey.split('_')
        const conn = connectedConnections.find(c => c.connectionId === connId)
        if (conn) {
          const allSessions = getAllSessions(conn.rootPane)
          const sess = allSessions.find(s => s.id === sessId)
          if (sess?.shellId) {
            // 走统一写入队列，与后续按键保持 FIFO
            enqueueWriteRef.current(contextMenu.sessionKey, text)
            noteExternalWrite(contextMenu.sessionKey, text)
          }
        }
      }
      if (term) {
        term.clearSelection()
        term.focus()
      }
      clearBlockSelection(contextMenu.sessionKey)
    } catch (err) {
      console.error('粘贴失败:', err)
    }
    hideContextMenu()
  }, [contextMenu.sessionKey, connectedConnections, noteExternalWrite, hideContextMenu, enqueueWriteRef, terminalInstances])
  
  // 全选
  const handleSelectAll = useCallback(() => {
    const term = terminalInstances.current[contextMenu.sessionKey]
    clearBlockSelection(contextMenu.sessionKey)
    if (term) {
      term.selectAll()
    }
    hideContextMenu()
  }, [contextMenu.sessionKey, hideContextMenu, terminalInstances])

  const handleFindFromContextMenu = useCallback(() => {
    const term = terminalInstances.current[contextMenu.sessionKey]
    if (term) {
      const selection = selectionTextOf(term, contextMenu.sessionKey)
      if (selection) {
        setSearchText(selection)
      }
    }
    setActiveSearchSessionKey(contextMenu.sessionKey)
    hideContextMenu()
  }, [contextMenu.sessionKey, hideContextMenu, setActiveSearchSessionKey, setSearchText, terminalInstances])

  const handleAiAnalyze = useCallback(() => {
    const term = terminalInstances.current[contextMenu.sessionKey]
    const selection = term ? clipSelection(selectionTextOf(term, contextMenu.sessionKey) || '') : ''
    setAiInitialText(selection)
    setAiModalVisible(true)
    hideContextMenu()
  }, [contextMenu.sessionKey, hideContextMenu, setAiInitialText, setAiModalVisible, terminalInstances])

  // 终端右键「格式化查看」：对选中内容（JSON / 密集日志）做缩进格式化
  const handleFormatSelection = useCallback(() => {
    const term = terminalInstances.current[contextMenu.sessionKey]
    const sel = term ? selectionTextOf(term, contextMenu.sessionKey) : ''
    if (!sel.trim()) {
      message.info('请先选中需要格式化的内容')
    } else {
      setFormatViewerText(sel)
    }
    hideContextMenu()
  }, [contextMenu.sessionKey, hideContextMenu, message, setFormatViewerText, terminalInstances])

  // 终端右键「发送到 AI 对话」：取选中内容填入对话面板输入框
  const handleSendToChat = useCallback(() => {
    const term = terminalInstances.current[contextMenu.sessionKey]
    const selection = term ? clipSelection(selectionTextOf(term, contextMenu.sessionKey) || '') : ''
    // 每次都重新设置（即使为空也覆盖）。面板按文本内容触发预填，所以连续两次发同一段选区不会再次覆盖输入框
    setAiChatInitialText(selection ? `解释这段终端输出：\n\n${selection}` : '')
    setAiChatVisible(true)
    hideContextMenu()
  }, [contextMenu.sessionKey, setAiChatVisible, hideContextMenu, setAiChatInitialText, terminalInstances])

  const handleSplitHorizontalFromContextMenu = useCallback(async () => {
    const [connId, sessId] = contextMenu.sessionKey.split('_')
    const conn = connectedConnections.find(c => c.connectionId === connId)
    if (!conn) {
      hideContextMenu()
      return
    }
    const pane = findPaneBySessionId(conn.rootPane, sessId)
    if (!pane) {
      hideContextMenu()
      return
    }
    try {
      const newShellId = await invoke<string>('get_shell', { id: connId })
      const newPaneId = Date.now().toString()
      splitPane(connId, pane.id, 'horizontal', newPaneId, newShellId)
    } catch (err) {
      message.error(`分屏失败: ${err}`)
    }
    hideContextMenu()
  }, [contextMenu.sessionKey, connectedConnections, splitPane, message, hideContextMenu])

  const handleSplitVerticalFromContextMenu = useCallback(async () => {
    const [connId, sessId] = contextMenu.sessionKey.split('_')
    const conn = connectedConnections.find(c => c.connectionId === connId)
    if (!conn) {
      hideContextMenu()
      return
    }
    const pane = findPaneBySessionId(conn.rootPane, sessId)
    if (!pane) {
      hideContextMenu()
      return
    }
    try {
      const newShellId = await invoke<string>('get_shell', { id: connId })
      const newPaneId = Date.now().toString()
      splitPane(connId, pane.id, 'vertical', newPaneId, newShellId)
    } catch (err) {
      message.error(`分屏失败: ${err}`)
    }
    hideContextMenu()
  }, [contextMenu.sessionKey, connectedConnections, splitPane, message, hideContextMenu])

  const handleCloseSplitFromContextMenu = useCallback(async () => {
    const [connId, sessId] = contextMenu.sessionKey.split('_')
    const conn = connectedConnections.find(c => c.connectionId === connId)
    if (!conn || !hasSplitChildren(conn.rootPane)) {
      hideContextMenu()
      return
    }
    const pane = findPaneBySessionId(conn.rootPane, sessId)
    if (!pane) {
      hideContextMenu()
      return
    }
    for (const s of pane.sessions) {
      const key = `${connId}_${s.id}`
      await teardownSession(key, s.shellId)
    }
    closePane(connId, pane.id)
    hideContextMenu()
  }, [contextMenu.sessionKey, connectedConnections, teardownSession, closePane, hideContextMenu])

  const isContextMenuOnSplitPanel = useCallback(() => {
    const [connId, sessId] = contextMenu.sessionKey.split('_')
    const conn = connectedConnections.find(c => c.connectionId === connId)
    if (!conn || !hasSplitChildren(conn.rootPane)) return false
    const pane = findPaneBySessionId(conn.rootPane, sessId)
    return pane !== null && hasSplitChildren(conn.rootPane)
  }, [contextMenu.sessionKey, connectedConnections])
  return { isContextMenuOnSplitPanel, handleCopy, handleCopyWithColor, handlePaste, handleSelectAll, handleFindFromContextMenu, handleFormatSelection, handleAiAnalyze, handleSendToChat, handleSplitHorizontalFromContextMenu, handleSplitVerticalFromContextMenu, handleCloseSplitFromContextMenu }
}
