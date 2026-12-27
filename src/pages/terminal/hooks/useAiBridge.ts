/** AI 面板与终端之间的桥接：定位活动终端、把命令写入活动会话、读取交给 AI 的终端上下文、预填文本并打开面板。从 Terminal.tsx 原样抽出 */
import type { TerminalContext } from '../../../services/ai'
import { useTerminalActivityStore } from '../../../stores/terminalActivityStore'
import { useTerminalStore } from '../../../stores/terminalStore'
import { getActiveSessionInPane } from '../../../utils/paneUtils'
import type { CockpitDrawerTab } from '../layouts/cockpit/ToolDrawer'
import { readTerminalContext } from '../terminalHelpers'
import type { Terminal as XTerm } from '@xterm/xterm'
import type React from 'react'
import { useCallback, useEffect } from 'react'

/** useAiBridge 需要的、由组件每次渲染提供的值（类型取自 Terminal.tsx 里原声明的类型）。名字与原组件里一致，函数体逐字保留 */
export interface AiBridgeDeps {
  activeConnectionId: string | null
  enqueueWrite: (key: string, data: string) => void
  noteExternalWrite: (key: string, text: string, suppress?: boolean) => void
  terminalInstances: React.RefObject<{ [key: string]: XTerm; }>
  setAiChatInitialText: (value: React.SetStateAction<string>) => void
  setCockpitDrawer: (value: React.SetStateAction<{ open: boolean; tab: CockpitDrawerTab; }>) => void
  setAiChatVisible: (value: React.SetStateAction<boolean>) => void
  lastFailedRef: React.RefObject<Record<string, { exitCode: number; command: string; output: string; }>>
  aiEnabled: boolean
  cmdBadgeTimerRef: React.RefObject<NodeJS.Timeout | null>
}

export function useAiBridge({
  activeConnectionId,
  enqueueWrite,
  noteExternalWrite,
  terminalInstances,
  setAiChatInitialText,
  setCockpitDrawer,
  setAiChatVisible,
  lastFailedRef,
  aiEnabled,
  cmdBadgeTimerRef,
}: AiBridgeDeps) {
  /** 活动连接、活动会话的终端实例 key；没有活动连接 / 会话 / 实例时为 null */
  const activeTerminalKey = useCallback((): string | null => {
    const conn = useTerminalStore.getState().connectedConnections.find(c => c.connectionId === activeConnectionId)
    if (!conn || !activeConnectionId) return null
    const activeSess = getActiveSessionInPane(conn.rootPane)
    return activeSess ? `${activeConnectionId}_${activeSess.id}` : null
  }, [activeConnectionId])

  /** 把一段文本写进活动会话的终端（AI 面板「插入命令」、Docker 面板「运行命令」共用） */
  const insertIntoActiveSession = useCallback((cmd: string) => {
    const key = activeTerminalKey()
    if (!key) return
    enqueueWrite(key, cmd)
    noteExternalWrite(key, cmd)
  }, [activeTerminalKey, enqueueWrite, noteExternalWrite])

  /** 交给 AI 的终端上下文：活动会话的选区、最近输出与当前目录 */
  const readActiveTerminalContext = useCallback((): TerminalContext | null => {
    const key = activeTerminalKey()
    if (!key || !activeConnectionId) return null
    const term = terminalInstances.current[key]
    if (!term) return null
    return readTerminalContext(term, useTerminalStore.getState().currentPaths[activeConnectionId])
  }, [activeTerminalKey, activeConnectionId, terminalInstances])

  /** 把一段文字预填进 AI 对话面板并打开面板（两种布局各走各的入口） */
  const openAiChatWith = useCallback((text: string) => {
    setAiChatInitialText(text)
    if (useTerminalStore.getState().layoutMode === 'cockpit') {
      setCockpitDrawer({ open: true, tab: 'ai' })
    } else {
      setAiChatVisible(true)
    }
  }, [setAiChatVisible, setAiChatInitialText, setCockpitDrawer])

  /** 角标上的「问 AI」：带上刚失败的那条命令和它的输出 */
  const askAiAboutFailure = useCallback(() => {
    const status = useTerminalActivityStore.getState().commandStatus
    if (!status) return
    const failed = lastFailedRef.current[status.sessionKey]
    if (!failed?.output) return
    const lines = [`这条命令以退出码 ${failed.exitCode} 结束，请分析失败原因并给出修复建议。`]
    if (failed.command) lines.push('', `$ ${failed.command}`)
    lines.push('', '输出：', failed.output)
    openAiChatWith(lines.join('\n'))
  }, [openAiChatWith, lastFailedRef])

  useEffect(() => {
    useTerminalActivityStore.getState().setAskAi(aiEnabled ? askAiAboutFailure : null)
    return () => { useTerminalActivityStore.getState().setAskAi(null) }
  }, [aiEnabled, askAiAboutFailure])

  // 离开终端页时清掉命令角标的定时器
  useEffect(() => () => {
    if (cmdBadgeTimerRef.current) clearTimeout(cmdBadgeTimerRef.current)
  }, [cmdBadgeTimerRef])
  return { insertIntoActiveSession, readActiveTerminalContext, openAiChatWith }
}
