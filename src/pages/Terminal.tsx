import React, { useEffect, useLayoutEffect, useRef, useCallback, useState, useMemo } from 'react'
import { Tabs, App, Button, Tooltip, Input, Modal, List, Popconfirm, Spin } from 'antd'
import { createPortal } from 'react-dom'
import { useNavigate } from 'react-router-dom'
import {
  CloseOutlined,
  PlusOutlined,
  HolderOutlined,
  DisconnectOutlined,
  CopyOutlined,
  SnippetsOutlined,
  CheckCircleOutlined,
  SearchOutlined,
  BorderHorizontalOutlined,
  BorderVerticleOutlined,
  FullscreenOutlined,
  FullscreenExitOutlined,
  HistoryOutlined,
  BulbOutlined,
  CodeOutlined,
  MessageOutlined,
  LeftOutlined,
  RightOutlined,
  CloseCircleOutlined,
  MinusCircleOutlined,
  ShrinkOutlined,
  ExportOutlined,
} from '@ant-design/icons'
import { Terminal as XTerm } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon } from '@xterm/addon-search'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { WebglAddon } from '@xterm/addon-webgl'
import { invoke } from '@tauri-apps/api/core'
import { listen, UnlistenFn } from '@tauri-apps/api/event'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { readText, writeText } from '@tauri-apps/plugin-clipboard-manager'
import { DndContext, closestCenter, KeyboardSensor, PointerSensor, useSensor, useSensors, DragEndEvent, DragStartEvent } from '@dnd-kit/core'
import { SortableContext, sortableKeyboardCoordinates, horizontalListSortingStrategy } from '@dnd-kit/sortable'
import { Panel, Group, Separator } from 'react-resizable-panels'
import '@xterm/xterm/css/xterm.css'
import { useTerminalStore, DisconnectReason, SplitPane } from '../stores/terminalStore'
import { useThemeStore } from '../stores/themeStore'
import { useHistoryStore } from '../stores/historyStore'
import { useLicenseStore } from '../stores/licenseStore'
import { getTerminalColorsForAppTheme } from '../styles/themes/terminal-themes'


import { RightSidebar } from '../components/RightSidebar'
// 右侧重型面板懒加载：只有用户打开对应面板时才解析对应代码，减小启动内存。
import { lazy, Suspense } from 'react'
const MonitorPanel = lazy(() => import('../components/MonitorPanel'))
const FileManagerPanel = lazy(() => import('../components/FileManagerPanel'))
const SnippetsPanel = lazy(() => import('../components/SnippetsPanel'))
const PortForwardPanel = lazy(() => import('../components/PortForwardPanel'))
const AiChatPanel = lazy(() => import('../components/AiChatPanel'))
const FormatViewerModal = lazy(() => import('../components/FormatViewerModal'))
import { autoStartPortForwards } from '../services/portForward'
import { prefetchContainers } from '../services/docker'
const loadDockerPanel = () => import('../components/DockerPanel')
const DockerPanel = lazy(loadDockerPanel)
const AiAssistantModal = lazy(() => import('../components/AiAssistantModal'))
import type { TerminalContext } from '../services/ai'
import { useFullscreen, useContextMenu, useRightPanels } from './terminal/hooks'
import { COCKPIT_THEMES } from '../styles/themes/cockpit-themes'
import { SortableTab, LeafPane, TabContextMenu, ConnectionPaneHeader, QuickCommandBar, ConnectionUnreadBadge } from './terminal/components'
import { ConnectionDot } from '../components/ConnectionDot'
import { CockpitLayout } from './terminal/layouts/cockpit/CockpitLayout'
import type { CockpitDrawerTab } from './terminal/layouts/cockpit/ToolDrawer'
import type { TabMenuEntry } from './terminal/components'
import { ShortcutHelpModal } from './terminal/components/ShortcutHelpModal'
import { DragToNewWindowOverlay } from './terminal/components/DragToNewWindowOverlay'
import { useConnectionDragToNewWindow } from './terminal/hooks/useConnectionDrag'
import { getAllSessions, getActiveSessionInPane, findPaneBySessionId, hasSplitChildren, getVisibleSessions } from '../utils/paneUtils'
import { recordConnectionHistory } from '../services/database'
import { connectSsh, toSSHConnection, HostKeyDeclinedError } from '../services/ssh'
import { createCommandTracker, CommandTracker } from '../utils/shellOutputParser'
import { highlightTerminalChunk, isHighlightEnabled, takeHeldTableText } from '../utils/terminalHighlight'
import { type TerminalSearchResult } from '../utils/terminalSearch'
import { ensureBundledFontLoaded } from '../utils/terminalFont'
import { xtermDisplayOptions } from '../utils/terminalOptions'
import { decodeOsc52Payload, shouldAcceptOsc52 } from '../utils/terminalOsc52'
import { useTerminalActivityStore, noteSessionOutput, bottomGapOf } from '../stores/terminalActivityStore'
import { matchShortcut } from '../utils/shortcutUtils'
import { paletteShortcutLabel } from './terminal/shortcutDisplay'
import { applyXtermImePatch } from '../utils/xtermImePatch'
import { getXtermCellMetrics, isAlternateBuffer } from '../utils/xtermMetrics'
import { GhostTextEngine, layoutGhostLines } from '../utils/ghostTextEngine'
import { renderSnippet, cursorBackKeys, type RenderedSnippet } from '../utils/snippetVariables'
import { createSessionLogger } from '../services/sessionLog'
import type { SessionLogger } from '../utils/sessionLog'
import { paintGhostText, hideGhostText as hideOverlayElement } from '../components/GhostTextOverlay'
import { findSuggestions } from '../services/historyService'
import type { Connection } from '../types/shared'

interface TerminalProps {
  singleConnectionMode?: boolean
}

// 获取分组 CSS 类名（用于环境标签主题适配）
/** 片段里的 {{host}} 之类按这条连接展开 */
const snippetContextOf = (connection: Pick<Connection, 'host' | 'port' | 'username' | 'name'>) =>
  (command: string): RenderedSnippet =>
    renderSnippet(command, { host: connection.host, port: connection.port, user: connection.username, name: connection.name })

/** 所有分屏当前显示的会话 id。切换会话标签后它会变，用来驱动给新显示出来的会话补建终端 */
function activeSessionsKey(pane: SplitPane): string {
  if (pane.children && pane.children.length > 0) return pane.children.map(activeSessionsKey).join('|')
  return pane.activeSessionId ?? ''
}

/** 终端缓冲区某一行的文本 */
function readBufferLine(term: { buffer: { active: { getLine(line: number): { translateToString(trimRight?: boolean): string } | undefined } } }, line: number): string {
  try {
    return term.buffer.active.getLine(line)?.translateToString(true).trim() ?? ''
  } catch {
    return ''
  }
}

/** 交给 AI 的命令输出上限：行数与字符数 */
const AI_OUTPUT_MAX_LINES = 150
const AI_OUTPUT_MAX_CHARS = 12000

type BufferReader = { buffer: { active: { length: number; baseY: number; cursorY: number; getLine(line: number): { translateToString(trimRight?: boolean): string } | undefined } } }

/**
 * 光标在缓冲区里的绝对行号。按「滚到底时视口顶部所在的行」算，而不是当前视口顶部：
 * 用户把视口滚上去以后，当前视口顶部不再对应光标所在的屏幕行
 */
function cursorBufferLine(buf: { baseY: number; cursorY: number }): number {
  return buf.baseY + buf.cursorY
}

/**
 * 命令开始（OSC 133;C）时光标所在的位置因 shell 集成的实现而异：
 * 多数是回车之后、输出之前，光标已停在命令行下一行的行首（那一行还是空的）；
 * 也有还在命令行行尾的。两种都归一成「命令行文本」和「输出从哪一行开始」。
 */
function noteCommandStart(term: BufferReader, cursorLine: number): { command: string; outputStart: number } {
  if (readBufferLine(term, cursorLine)) {
    return { command: readBufferLine(term, cursorLine), outputStart: cursorLine + 1 }
  }
  return { command: readBufferLine(term, cursorLine - 1), outputStart: cursorLine }
}

/**
 * 读取一条命令的输出（输出起始行到光标当前位置的缓冲区内容）。
 * 输出很长时只保留最后一段，前面注明省略了多少行。
 */
function captureCommandOutput(term: BufferReader, outputStart: number): string {
  const buf = term.buffer.active
  const end = Math.min(cursorBufferLine(buf), buf.length - 1)
  const lines: string[] = []
  for (let i = outputStart; i <= end; i++) {
    lines.push(readBufferLine(term, i))
  }
  while (lines.length && !lines[0]) lines.shift()
  while (lines.length && !lines[lines.length - 1]) lines.pop()
  if (lines.length === 0) return ''
  let text = lines.slice(-AI_OUTPUT_MAX_LINES).join('\n')
  if (lines.length > AI_OUTPUT_MAX_LINES) text = `…（前面省略 ${lines.length - AI_OUTPUT_MAX_LINES} 行）\n${text}`
  if (text.length > AI_OUTPUT_MAX_CHARS) text = `${text.slice(0, AI_OUTPUT_MAX_CHARS)}\n…（已截断）`
  return text
}

function getGroupClass(group: string): string {
  const map: Record<string, string> = {
    '生产环境': 'group-accent-production',
    '开发环境': 'group-accent-development',
    '测试环境': 'group-accent-test',
  }
  return map[group] || 'group-accent-default'
}

/** 终端右键菜单项：主题化的悬停 / 键盘聚焦样式，并补齐 menu 语义（键盘导航见 useContextMenu） */
function TerminalContextMenuItem({ children, onClick }: { children: React.ReactNode; onClick: () => void }) {
  return (
    <div
      role="menuitem"
      tabIndex={-1}
      style={{ padding: '6px 12px', cursor: 'pointer', color: 'var(--color-text)', display: 'flex', alignItems: 'center', gap: 8, outline: 'none' }}
      onClick={onClick}
      onMouseEnter={e => { e.currentTarget.style.background = 'var(--color-bg-spotlight)' }}
      onMouseLeave={e => { e.currentTarget.style.background = 'transparent' }}
      onFocus={e => {
        e.currentTarget.style.background = 'var(--color-bg-spotlight)'
        e.currentTarget.style.boxShadow = 'inset 2px 0 0 var(--color-primary)'
      }}
      onBlur={e => {
        e.currentTarget.style.background = 'transparent'
        e.currentTarget.style.boxShadow = ''
      }}
    >
      {children}
    </div>
  )
}

/** shell-output 事件载荷：正常是输出文本；输出流结束时后端发 { eof: true } */
type ShellOutputPayload = string | { eof: true }

/** FitAddon.fit() 在终端未挂载到 DOM 或尺寸为 0 时会抛错；批量适配时单个失败不应影响其余终端 */
function fitQuietly(addon: FitAddon | undefined): void {
  if (!addon) return
  try {
    addon.fit()
  } catch {
    // 终端尚未挂载或容器尺寸为 0：没有可适配的尺寸，跳过
  }
}

function Terminal({ singleConnectionMode = false }: TerminalProps) {
  const { message } = App.useApp()
  const navigate = useNavigate()
  const connectedConnections = useTerminalStore(state => state.connectedConnections)
  const activeConnectionId = useTerminalStore(state => state.activeConnectionId)
  const connectionSplitIds = useTerminalStore(state => state.connectionSplitIds)
  const connectionSplitDirection = useTerminalStore(state => state.connectionSplitDirection)
  const addConnectionToSplitView = useTerminalStore(state => state.addConnectionToSplitView)
  const removeConnectionFromSplitView = useTerminalStore(state => state.removeConnectionFromSplitView)
  const clearConnectionSplitView = useTerminalStore(state => state.clearConnectionSplitView)
  const broadcastEnabled = useTerminalStore(state => state.broadcastEnabled)
  const setActiveConnection = useTerminalStore(state => state.setActiveConnection)
  const isFeatureAvailable = useLicenseStore(state => state.isFeatureAvailable)
  const snippetsEnabled = isFeatureAvailable('snippets')
  const aiEnabled = isFeatureAvailable('ai_assistant')
  const portForwardEnabled = isFeatureAvailable('port_forward')
  const [aiModalVisible, setAiModalVisible] = useState(false)
  const [aiInitialText, setAiInitialText] = useState('')
  // AI 对话面板预填文本（终端右键「发送到 AI 对话」）
  const [aiChatInitialText, setAiChatInitialText] = useState('')
  // 驾驶舱工具抽屉状态。声明在会话初始化 effect 之前：终端里的文件路径链接会直接打开它，
  // 抽屉内各面板的关闭按钮也经它关闭
  const [cockpitDrawer, setCockpitDrawer] = useState<{ open: boolean; tab: CockpitDrawerTab }>({ open: false, tab: 'monitor' })
  // 选中内容格式化查看弹窗
  const [formatViewerText, setFormatViewerText] = useState<string | null>(null)
  // Shell 集成（OSC 133）：最近一条命令的执行耗时与退出码轻提示；
  // 非零退出时留下这条命令的输出，角标上可以一键交给 AI 解释
  const cmdStartTimesRef = useRef<Record<string, number>>({})
  // 命令开始时的位置：命令行文本 + 输出起始行，用来截取这条命令的输出
  const cmdStartsRef = useRef<Record<string, { command: string; outputStart: number }>>({})
  const lastFailedRef = useRef<Record<string, { exitCode: number; command: string; output: string }>>({})
  const cmdBadgeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const closeSession = useTerminalStore(state => state.closeSession)
  const closeConnection = useTerminalStore(state => state.closeConnection)
  const removeConnectionFromStore = useTerminalStore(state => state.removeConnectionFromStore)
  const markConnectionDisconnected = useTerminalStore(state => state.markConnectionDisconnected)
  const clearConnectionDisconnected = useTerminalStore(state => state.clearConnectionDisconnected)
  const setConnectionReconnecting = useTerminalStore(state => state.setConnectionReconnecting)
  const setConnectionInitializing = useTerminalStore(state => state.setConnectionInitializing)
  const addConnection = useTerminalStore(state => state.addConnection)
  const setCurrentPath = useTerminalStore(state => state.setCurrentPath)
  const updateSessionShellId = useTerminalStore(state => state.updateSessionShellId)
  const splitPane = useTerminalStore(state => state.splitPane)
  const splitPaneWithPosition = useTerminalStore(state => state.splitPaneWithPosition)
  const moveSessionToSplitPane = useTerminalStore(state => state.moveSessionToSplitPane)
  const closePane = useTerminalStore(state => state.closePane)
  const addSessionToPane = useTerminalStore(state => state.addSessionToPane)
  const closeSessionInPane = useTerminalStore(state => state.closeSessionInPane)
  const setActiveSessionInPane = useTerminalStore(state => state.setActiveSessionInPane)
  const setSidebarCollapsed = useTerminalStore(state => state.setSidebarCollapsed)
  const fileManagerVisible = useTerminalStore(state => state.fileManagerVisible)
  const allConnections = useTerminalStore(state => state.allConnections)
  const currentPaths = useTerminalStore(state => state.currentPaths)
  const layoutMode = useTerminalStore(state => state.layoutMode)
  const cockpitTheme = useTerminalStore(state => state.cockpitTheme)
  const cockpitFontSize = useTerminalStore(state => state.cockpitFontSize)
  // 驾驶舱模式：含独立终端窗口（跟随布局设置渲染驾驶舱形态）
  const cockpitMode = layoutMode === 'cockpit'
  // 最小化窗口集合指纹：最小化/恢复时变化，驱动终端 init effect 把 xterm DOM 搬回新容器
  const cockpitWindowGeometry = useTerminalStore(state => state.cockpitWindowGeometry)
  const cockpitMinimizedKey = cockpitMode
    ? Object.keys(cockpitWindowGeometry).filter(k => cockpitWindowGeometry[k].minimized).sort().join('|')
    : ''
  const setFileManagerVisible = useTerminalStore(state => state.setFileManagerVisible)
  const terminalSettings = useTerminalStore(state => state.terminalSettings)
  const shortcutSettings = useTerminalStore(state => state.shortcutSettings)
  const reorderConnections = useTerminalStore(state => state.reorderConnections)
  const addSession = useTerminalStore(state => state.addSession)
  const setActiveSession = useTerminalStore(state => state.setActiveSession)
  const appTheme = useThemeStore(state => state.appTheme)
  const selectedTheme = useThemeStore(state => state.selectedTheme)

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  )

  const recentConnections = useTerminalStore(s => s.recentConnections)
  const refreshRecentConnections = useTerminalStore(s => s.refreshRecentConnections)

  useEffect(() => {
    void refreshRecentConnections()
  }, [refreshRecentConnections])

  const terminalRefs = useRef<{ [key: string]: HTMLDivElement | null }>({})
  const terminalInstances = useRef<{ [key: string]: XTerm }>({})
  const fitAddons = useRef<{ [key: string]: FitAddon }>({})
  const initializedRef = useRef<Set<string>>(new Set())
  const unlistenersRef = useRef<{ [key: string]: UnlistenFn }>({})
  const resizeObserversRef = useRef<{ [key: string]: ResizeObserver }>({})
  const searchAddons = useRef<{ [key: string]: SearchAddon }>({})
  const shellIdsRef = useRef<{ [key: string]: string }>({})
  // 终端写入队列状态（enqueueWrite 见下方定义，统一所有 invoke('write_shell') 走 FIFO 队列）
  const writeQueueRef = useRef<{ [key: string]: string }>({})
  const writeDrainingRef = useRef<{ [key: string]: boolean }>({})
  // 用 ref 暴露 enqueueWrite，使定义在 enqueueWrite 之前的回调（如 selectHistoryCommand）也能使用
  const enqueueWriteRef = useRef<(key: string, data: string) => void>(() => {})
  const shortcutSettingsRef = useRef(shortcutSettings)
  const terminalSettingsRef = useRef(terminalSettings)
  const connectedConnectionsRef = useRef(connectedConnections)
  // 广播状态 ref：onData 闭包里读取，避免闭包持有旧值
  const broadcastEnabledRef = useRef(broadcastEnabled)
  // 命令提示（ghost text）：每个会话一个引擎，以屏幕为准追踪命令行（见 utils/ghostTextEngine.ts）
  const ghostEnginesRef = useRef<{ [key: string]: GhostTextEngine }>({})
  const ghostTextElementsRef = useRef<{ [key: string]: HTMLDivElement | null }>({})
  // 缓存终端单元格尺寸和偏移，避免每次按键都调用 getBoundingClientRect（触发强制重排）
  const cellMetricsCacheRef = useRef<{ [key: string]: { cellWidth: number; cellHeight: number; offsetX: number; screenOffsetTop: number; cols: number; rows: number } }>({})
  const commandTrackersRef = useRef<{ [key: string]: CommandTracker }>({})
  const initializingTimeoutRef = useRef<{ [key: string]: ReturnType<typeof setTimeout> }>({})
  const xtermDomRefs = useRef<{ [key: string]: { screen: HTMLElement | null } }>({})
  // ghost text 按帧合并：同一帧内多次触发（连续按键、多个回显块）只同步/绘制一次
  const ghostRafIdRef = useRef<{ [key: string]: number | null }>({})
  const messageRef = useRef(message)
  // 会话日志：每个会话一个写入器（见 utils/sessionLog.ts），设置里开启后才建
  const sessionLoggersRef = useRef<Map<string, SessionLogger>>(new Map())
  // 监听 xterm 根节点的鼠标模式开关（vim / less / tmux 等接管鼠标时会出现提示）
  const mouseObserversRef = useRef<Record<string, MutationObserver>>({})

  /** 会话结束：释放终端实例，顺带把会话日志收尾 */
  const disposeTerminal = (key: string) => {
    mouseObserversRef.current[key]?.disconnect()
    delete mouseObserversRef.current[key]
    delete cmdStartTimesRef.current[key]
    delete cmdStartsRef.current[key]
    delete lastFailedRef.current[key]
    const activity = useTerminalActivityStore.getState()
    activity.remove(key)
    if (activity.commandStatus?.sessionKey === key) {
      activity.setCommandStatus(null)
      if (cmdBadgeTimerRef.current) clearTimeout(cmdBadgeTimerRef.current)
    }
    terminalInstances.current[key]?.dispose()
    void sessionLoggersRef.current.get(key)?.close()
    sessionLoggersRef.current.delete(key)
  }

  /** 终端输出 → 会话日志。设置里关着就不记录；文件在该会话第一条输出到达时才建 */
  const logSessionOutput = (key: string, chunk: string) => {
    const logger = sessionLoggersRef.current.get(key)
    const settings = useTerminalStore.getState().terminalSettings
    if (!settings.sessionLogEnabled) {
      // 设置刚被关掉：还开着的立即收尾
      if (logger) {
        void logger.close()
        sessionLoggersRef.current.delete(key)
      }
      return
    }
    if (logger) {
      logger.push(chunk)
      return
    }
    const [connId] = key.split('_')
    const connection = useTerminalStore.getState().connectedConnections.find(c => c.connectionId === connId)?.connection
    const created = createSessionLogger(
      settings.sessionLogDir,
      { name: connection?.name ?? connId, host: connection?.host ?? '', port: connection?.port ?? 22, user: connection?.username ?? '' },
      error => {
        console.warn('[SessionLog] 写入失败，已停止记录', error)
        messageRef.current.warning('会话日志写入失败，已停止记录，请检查日志目录')
      },
    )
    sessionLoggersRef.current.set(key, created)
    created.push(chunk)
  }
  useEffect(() => { messageRef.current = message }, [message])
  
  /** 隐藏命令提示浮层 */
  const hideGhostText = useCallback((key: string) => {
    hideOverlayElement(ghostTextElementsRef.current[key])
  }, [])

  /**
   * 把引擎的 view 画到浮层上。
   * 建议接近行尾时按终端列宽折行：浮层定位在光标处，首行从光标列起排，
   * 后续各行相对浮层左移到终端第 0 列；超出终端底部的部分已被截掉。
   */
  const renderGhostText = useCallback((key: string) => {
    const view = ghostEnginesRef.current[key]?.view
    const el = ghostTextElementsRef.current[key]
    if (!el) return
    const term = terminalInstances.current[key]
    const container = terminalRefs.current[key]
    const xtermScreen = xtermDomRefs.current[key]?.screen
    if (!view || !term || !container || !term.element || !xtermScreen) {
      hideGhostText(key)
      return
    }

    try {
      const lines = layoutGhostLines(view.text, view.col, term.cols, term.rows - view.row, view.endCol)
      if (!lines.length) {
        hideGhostText(key)
        return
      }

      // 使用缓存的单元格尺寸，仅在首次测量或尺寸变化时重新计算
      // 避免每次按键都调用 getBoundingClientRect（强制同步重排）
      const cached = cellMetricsCacheRef.current[key]
      let cellWidth: number
      let cellHeight: number
      let offsetX: number
      let screenOffsetTop: number

      if (cached && cached.cols === term.cols && cached.rows === term.rows) {
        cellWidth = cached.cellWidth
        cellHeight = cached.cellHeight
        offsetX = cached.offsetX
        screenOffsetTop = cached.screenOffsetTop
      } else {
        // offsetX / screenOffsetTop 需要容器坐标系换算；screenRect 同时复用给 fallback 的尺寸测量，
        // 精确值成功时只产生这一次 getBoundingClientRect 调用。
        const screenRect = xtermScreen.getBoundingClientRect()
        const containerRect = container.getBoundingClientRect()
        offsetX = screenRect.left - containerRect.left
        screenOffsetTop = screenRect.top - containerRect.top

        // 优先用 xterm 内部 _renderService.dimensions 的 CSS 像素精确值（与 FitAddon 同源），
        // 替代旧的 screenRect.width / cols 近似——后者会把滚动条/末端留白算进宽度，
        // 导致 cellWidth 偏大、ghost 浮层随输入长度向右漂移（用户反馈"右偏半个字符"）。
        const precise = getXtermCellMetrics(term, xtermScreen)
        if (precise) {
          cellWidth = precise.cellWidth
          cellHeight = precise.cellHeight
        } else {
          const firstRow = xtermScreen.querySelector('.xterm-row')
          if (firstRow) {
            cellHeight = (firstRow as HTMLElement).getBoundingClientRect().height
          } else {
            cellHeight = screenRect.height / (term.rows || 24)
          }
          cellWidth = screenRect.width / (term.cols || 80)
        }

        cellMetricsCacheRef.current[key] = {
          cellWidth,
          cellHeight,
          offsetX,
          screenOffsetTop,
          cols: term.cols,
          rows: term.rows,
        }
      }

      paintGhostText(el, {
        lines,
        startCol: view.col,
        top: screenOffsetTop + view.row * cellHeight,
        left: offsetX + view.col * cellWidth,
        cellWidth,
        cellHeight,
      })
    } catch {
      hideGhostText(key)
    }
  }, [hideGhostText])

  /**
   * 同步并重绘提示，按帧合并：同一帧内多次触发（连续按键、多个回显块）只做一次。
   * 引擎的读屏和候选匹配都在这里执行；onData 的按键路径只做字符串运算、不碰 DOM，
   * 避免同步重排阻塞主线程、WKWebView 在高频 keydown 中丢弃后续按键（曾表现为快速输入丢字母）。
   */
  const scheduleGhostRender = useCallback((key: string) => {
    // 设置里关掉命令提示：不读屏不算候选，顺手收掉已有的提示
    if (!terminalSettingsRef.current.commandSuggestions) {
      hideGhostText(key)
      return
    }
    if (ghostRafIdRef.current[key] !== null && ghostRafIdRef.current[key] !== undefined) return
    ghostRafIdRef.current[key] = requestAnimationFrame(() => {
      ghostRafIdRef.current[key] = null
      const engine = ghostEnginesRef.current[key]
      if (!engine) return
      try {
        engine.sync()
      } catch (err) {
        console.error('[GhostText] sync failed:', err)
      }
      renderGhostText(key)
    })
  }, [renderGhostText, hideGhostText])

  /** 命令行结束 / 会话状态不可信：清空追踪和浮层 */
  const clearGhostText = useCallback((key: string) => {
    ghostEnginesRef.current[key]?.reset()
    hideGhostText(key)
  }, [hideGhostText])

  /**
   * 有文本不经按键路径写进终端（⌘V 粘贴、历史弹窗选命令、AI/片段插入）。
   * 引擎靠按键和回显追踪命令行，这类写入要通知它等回显后重新对齐；
   * 带换行的会直接执行，等同回车。suppress：视同调出历史命令，回显后不接延伸建议。
   */
  const noteExternalWrite = useCallback((key: string, text: string, suppress = false) => {
    const engine = ghostEnginesRef.current[key]
    if (!engine) return
    if (/\r|\n/.test(text)) {
      engine.reset()
    } else {
      engine.noteExternalWrite(suppress)
    }
    scheduleGhostRender(key)
  }, [scheduleGhostRender])

  /** 在候选间切换（⌥↑ / ⌥↓） */
  const cycleGhostSuggestion = useCallback((key: string, direction: 1 | -1) => {
    const engine = ghostEnginesRef.current[key]
    if (!engine) return
    engine.cycle(direction)
    renderGhostText(key)
  }, [renderGhostText])

  const importShellHistory = useHistoryStore(state => state.importShellHistory)
  const loadHistory = useHistoryStore(state => state.loadHistory)
  const addCommand = useHistoryStore(state => state.addCommand)
  const historyCaches = useHistoryStore(state => state.caches)
  const clearConnectionHistory = useHistoryStore(state => state.clearConnectionHistory)
  
  useEffect(() => {
    shortcutSettingsRef.current = shortcutSettings
  }, [shortcutSettings])

  useEffect(() => {
    terminalSettingsRef.current = terminalSettings
  }, [terminalSettings])

  useEffect(() => {
    connectedConnectionsRef.current = connectedConnections
  }, [connectedConnections])

  useEffect(() => {
    broadcastEnabledRef.current = broadcastEnabled
  }, [broadcastEnabled])
  
  const {
    isFullscreen,
    handleToggleFullscreen,
  } = useFullscreen(setSidebarCollapsed, fitAddons)

  const [historyModalVisible, setHistoryModalVisible] = useState(false)
  const [historyModalKey, setHistoryModalKey] = useState<string | null>(null)
  const [historySearchText, setHistorySearchText] = useState('')
  const [historySelectedIndex, setHistorySelectedIndex] = useState(0)

  useEffect(() => {
    if (historyModalVisible) {
      const timer = setTimeout(() => {
        const input = document.getElementById('history-search-input') as HTMLInputElement
        if (input) {
          input.focus()
        }
      }, 100)
      return () => clearTimeout(timer)
    }
  }, [historyModalVisible])

  const showHistoryModal = useCallback((key: string) => {
    const [connId] = key.split('_')
    void loadHistory(connId)
    setHistoryModalKey(key)
    setHistoryModalVisible(true)
    setHistorySearchText('')
    setHistorySelectedIndex(0)
  }, [loadHistory])

  const hideHistoryModal = useCallback(() => {
    const key = historyModalKey
    setHistoryModalVisible(false)
    setHistoryModalKey(null)
    setHistorySearchText('')
    setHistorySelectedIndex(0)

    if (key) {
      requestAnimationFrame(() => {
        const term = terminalInstances.current[key]
        if (term) {
          term.focus()
        }
      })
    }
  }, [historyModalKey])

  // 快捷键帮助浮层
  const [shortcutHelpVisible, setShortcutHelpVisible] = useState(false)

  const toggleShortcutHelp = useCallback(() => {
    setShortcutHelpVisible(prev => !prev)
  }, [])

  const selectHistoryCommand = useCallback((command: string) => {
    if (!historyModalKey) return
    const key = historyModalKey
    if (shellIdsRef.current[key]) {
      // 走统一写入队列，保证与随后按键的顺序（避免选历史命令后立刻回车产生乱序）
      // 先发 Ctrl+U 清空当前行：弹出历史弹窗的快捷键（macOptionIsMeta 下 Option 组合键）
      // 可能在 PTY 里留下一个 dead-key 回显字符（如 ˙），直接写命令会拼到脏字符后面。
      enqueueWriteRef.current(key, '\x15')
      enqueueWriteRef.current(key, command)
      // 命令提示引擎按回显重新对齐；选中的是完整命令，回显后不接延伸建议
      noteExternalWrite(key, command, true)
    }
    hideHistoryModal()
    requestAnimationFrame(() => {
      const term = terminalInstances.current[key]
      if (term) {
        term.focus()
      }
    })
  }, [historyModalKey, hideHistoryModal, noteExternalWrite])

  useEffect(() => {
    if (!historyModalVisible || !historyModalKey) return

    const handleKeyDown = (e: KeyboardEvent) => {
      const { caches } = useHistoryStore.getState()
      const [connId] = historyModalKey.split('_')
      const cache = caches.get(connId) || []
      const filtered = historySearchText
        ? cache.filter(c => c.text.toLowerCase().includes(historySearchText.toLowerCase()))
        : cache
      const maxIndex = Math.min(filtered.length, 50) - 1

      if (e.key === 'ArrowUp') {
        e.preventDefault()
        setHistorySelectedIndex(i => i > 0 ? i - 1 : maxIndex)
      } else if (e.key === 'ArrowDown') {
        e.preventDefault()
        setHistorySelectedIndex(i => i < maxIndex ? i + 1 : 0)
      } else if (e.key === 'Enter') {
        e.preventDefault()
        const item = filtered[historySelectedIndex]
        if (item) selectHistoryCommand(item.text)
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [historyModalVisible, historyModalKey, historySearchText, historySelectedIndex, selectHistoryCommand])

  const {
    contextMenu,
    handleContextMenu,
    hideContextMenu,
  } = useContextMenu()
  // 「AI 分析选中内容」的文案取决于右键那一刻有没有选区：在事件里读终端实例并记下来，渲染时不读 ref
  const [contextMenuHasSelection, setContextMenuHasSelection] = useState(false)
  const openContextMenu = useCallback((e: React.MouseEvent, sessionKey: string) => {
    setContextMenuHasSelection(terminalInstances.current[sessionKey]?.hasSelection() ?? false)
    handleContextMenu(e, sessionKey)
  }, [handleContextMenu])

  const [searchText, setSearchText] = useState('')
  const [searchMode, setSearchMode] = useState<'normal' | 'regex' | 'wholeWord'>('normal')
  const [activeSearchSessionKey, setActiveSearchSessionKey] = useState<string | null>(null)
  // 当前一轮搜索的结果（第几个 / 共几个），由搜索插件在高亮匹配时回报
  const [searchResult, setSearchResult] = useState<TerminalSearchResult | null>(null)

  // 搜索框关掉或清空后，各终端里的匹配高亮要一并清掉；
  // 换了搜索目标时，上一个终端的高亮也清掉
  useEffect(() => {
    const keep = activeSearchSessionKey && searchText ? activeSearchSessionKey : null
    for (const [k, addon] of Object.entries(searchAddons.current)) {
      if (k !== keep) addon.clearDecorations()
    }
    if (!keep) setSearchResult(null)
  }, [activeSearchSessionKey, searchText])

  const {
    monitorVisible,
    setMonitorVisible,
    snippetsVisible,
    setSnippetsVisible,
    portForwardVisible,
    setPortForwardVisible,
    aiChatVisible,
    setAiChatVisible,
    toggleAiChat,
    dockerVisible,
    setDockerVisible,
    toggleDocker,
    toggleMonitor,
    openFileManager,
    toggleSnippets,
    togglePortForward,
  } = useRightPanels(activeConnectionId, fileManagerVisible, setFileManagerVisible)

  // 悬停 Docker 图标时预取容器列表：真正点开时先用缓存顶上，再后台刷新
  const handleDockerPrefetch = useCallback(() => {
    if (activeConnectionId) void prefetchContainers(activeConnectionId).catch(() => {})
  }, [activeConnectionId])

  // 空闲时预加载 Docker 面板 chunk，首次打开不用等懒加载
  useEffect(() => {
    const preload = () => { void loadDockerPanel() }
    if (typeof window.requestIdleCallback === 'function') {
      const id = window.requestIdleCallback(preload, { timeout: 3000 })
      return () => window.cancelIdleCallback(id)
    }
    const timer = window.setTimeout(preload, 1500)
    return () => window.clearTimeout(timer)
  }, [])

  // AI 面板 & 双栏文件管理面板可拖拽宽度
  const [aiPanelWidth, setAiPanelWidth] = useState(440)
  const [fileManagerDualPane, setFileManagerDualPane] = useState(false)
  const [fileManagerExpanded, setFileManagerExpanded] = useState(false)
  const [dualPaneWidth, setDualPaneWidth] = useState(700)
  // 拖拽中的 mousemove 读 ref；提交后同步，事件处理器读到的总是已提交的值
  const dualPaneWidthRef = useRef(dualPaneWidth)
  useLayoutEffect(() => {
    dualPaneWidthRef.current = dualPaneWidth
  }, [dualPaneWidth])

  useEffect(() => {
    const onDualPane = (e: Event) => {
      const detail = (e as CustomEvent<boolean | { dualPane: boolean; expanded: boolean }>).detail
      if (typeof detail === 'boolean') {
        setFileManagerDualPane(detail)
        if (!detail) setFileManagerExpanded(false)
      } else if (detail) {
        setFileManagerDualPane(Boolean(detail.dualPane))
        setFileManagerExpanded(Boolean(detail.expanded))
      }
    }
    window.addEventListener('iterminal:file-manager-dual-pane', onDualPane)
    return () => window.removeEventListener('iterminal:file-manager-dual-pane', onDualPane)
  }, [])
  const [aiResizing, setAiResizing] = useState(false)
  const aiResizingRef = useRef(false)
  const aiPanelWidthRef = useRef(aiPanelWidth)
  useLayoutEffect(() => {
    aiPanelWidthRef.current = aiPanelWidth
  }, [aiPanelWidth])

  const startDualPaneResize = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    aiResizingRef.current = true
    setAiResizing(true)
    const startX = e.clientX
    const startWidth = dualPaneWidthRef.current
    const onMove = (ev: MouseEvent) => {
      if (!aiResizingRef.current) return
      const delta = startX - ev.clientX
      const maxW = Math.max(600, window.innerWidth - 260)
      const newWidth = Math.max(540, Math.min(maxW, startWidth + delta))
      setDualPaneWidth(newWidth)
    }
    const onUp = () => {
      aiResizingRef.current = false
      setAiResizing(false)
      document.removeEventListener('mousemove', onMove)
      document.removeEventListener('mouseup', onUp)
    }
    document.addEventListener('mousemove', onMove)
    document.addEventListener('mouseup', onUp)
  }, [])

  const startAiResize = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    aiResizingRef.current = true
    setAiResizing(true)
    const startX = e.clientX
    const startWidth = aiPanelWidthRef.current
    const onMove = (ev: MouseEvent) => {
      if (!aiResizingRef.current) return
      const delta = startX - ev.clientX
      const newWidth = Math.max(320, Math.min(720, startWidth + delta))
      setAiPanelWidth(newWidth)
    }
    const onUp = () => {
      aiResizingRef.current = false
      setAiResizing(false)
      document.removeEventListener('mousemove', onMove)
      document.removeEventListener('mouseup', onUp)
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
    }
    document.addEventListener('mousemove', onMove)
    document.addEventListener('mouseup', onUp)
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
  }, [])

  const [draggedSession, setDraggedSession] = useState<{ sessionId: string; connectionId: string; title: string } | null>(null)
  const [dropTarget, setDropTarget] = useState<{ paneId: string; connectionId: string; direction: 'left' | 'right' | 'top' | 'bottom' } | null>(null)
  const [dragPosition, setDragPosition] = useState<{ x: number; y: number } | null>(null)
  const paneRefs = useRef<Map<string, HTMLDivElement>>(new Map())
  const draggedSessionRef = useRef<{ sessionId: string; connectionId: string; title: string } | null>(null)
  const dropTargetRef = useRef<{ paneId: string; connectionId: string; direction: 'left' | 'right' | 'top' | 'bottom' } | null>(null)
  const dragStartRef = useRef<{ sessionId: string; connectionId: string; title: string } | null>(null)
  const dragTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // 拖拽连接 tab 到新窗口功能
  const [isConnectionDragging, setIsConnectionDragging] = useState(false)
  const connectionDragIdRef = useRef<string | null>(null)
  const { isDragToNewWindow, setIsDragToNewWindow } = useConnectionDragToNewWindow(isConnectionDragging)

  useEffect(() => {
    draggedSessionRef.current = draggedSession
  }, [draggedSession])

  useEffect(() => {
    dropTargetRef.current = dropTarget
  }, [dropTarget])

useEffect(() => {
    
const handlePointerUp = () => {
      if (dragTimerRef.current) {
        clearTimeout(dragTimerRef.current)
        dragTimerRef.current = null
      }
      
      const currentDropTarget = dropTargetRef.current
      const currentDraggedSession = draggedSessionRef.current
      
      document.body.style.userSelect = ''
      draggedSessionRef.current = null
      dragStartRef.current = null
      setDraggedSession(null)
      setDropTarget(null)
      setDragPosition(null)
      
      if (currentDropTarget && currentDraggedSession) {
        const { connectionId: targetConnId, paneId: targetPaneId, direction } = currentDropTarget

        const splitDirection = direction === 'left' || direction === 'right' ? 'horizontal' : 'vertical'
        const newPosition = direction === 'left' || direction === 'top' ? 'first' : 'second'

        const conn = connectedConnections.find(c => c.connectionId === currentDraggedSession.connectionId)
        const sourcePane = conn ? findPaneBySessionId(conn.rootPane, currentDraggedSession.sessionId) : null
        
        if (sourcePane && sourcePane.sessions.length > 1) {
          moveSessionToSplitPane(
            currentDraggedSession.connectionId,
            sourcePane.id,
            currentDraggedSession.sessionId,
            targetPaneId,
            splitDirection,
            newPosition
          )
        } else {
          invoke<string>('get_shell', { id: targetConnId }).then(newShellId => {
            const newPaneId = Date.now().toString()
            splitPaneWithPosition(targetConnId, targetPaneId, splitDirection, newPaneId, newShellId, newPosition)
          }).catch(err => {
            message.error(`分屏失败: ${err}`)
          })
        }
      }
    }

    const handlePointerMove = (e: PointerEvent) => {
      const currentDraggedSession = draggedSessionRef.current
      if (!currentDraggedSession) return

      e.preventDefault()
      setDragPosition({ x: e.clientX + 10, y: e.clientY + 10 })

      const { clientX, clientY } = e

      let foundTarget: { paneId: string; connectionId: string; direction: 'left' | 'right' | 'top' | 'bottom' } | null = null

      paneRefs.current.forEach((el, paneKey) => {
        const [paneConnId, paneId] = paneKey.split('::')
        if (paneConnId !== currentDraggedSession.connectionId) return

        const rect = el.getBoundingClientRect()
        const inRect = clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom
        if (!inRect) return

        const x = clientX - rect.left
        const y = clientY - rect.top
        const width = rect.width
        const height = rect.height
        const edgeSize = Math.min(width, height) * 0.35

        let direction: 'left' | 'right' | 'top' | 'bottom' | null = null
        if (x < edgeSize) direction = 'left'
        else if (x > width - edgeSize) direction = 'right'
        else if (y < edgeSize) direction = 'top'
        else if (y > height - edgeSize) direction = 'bottom'

        if (direction) {
          foundTarget = { paneId, connectionId: paneConnId, direction }
        }
      })

      if (foundTarget) {
        setDropTarget(foundTarget)
      } else if (dropTargetRef.current) {
        setDropTarget(null)
      }
    }

    window.addEventListener('pointermove', handlePointerMove)
    window.addEventListener('pointerup', handlePointerUp)

    return () => {
      window.removeEventListener('pointermove', handlePointerMove)
      window.removeEventListener('pointerup', handlePointerUp)
      if (dragTimerRef.current) {
        clearTimeout(dragTimerRef.current)
        dragTimerRef.current = null
      }
    }
  }, [connectedConnections, splitPaneWithPosition, moveSessionToSplitPane, message])

  const currentThemeColors = useMemo(
    () => cockpitMode
      ? COCKPIT_THEMES[cockpitTheme].terminal
      : getTerminalColorsForAppTheme(selectedTheme, appTheme),
    [cockpitMode, cockpitTheme, selectedTheme, appTheme]
  )
  
  const activeConnection = connectedConnections.find(c => c.connectionId === activeConnectionId)
  // 连接分屏：分屏列表 >= 2 且包含当前活动连接时生效；否则退回单连接视图
  const connectionSplitActive = !singleConnectionMode
    && connectionSplitIds.length >= 2
    && connectionSplitIds.includes(activeConnectionId || '')
  const splitConnections = useMemo(() => {
    if (!connectionSplitActive) return []
    return connectionSplitIds
      .map(id => connectedConnections.find(c => c.connectionId === id))
      .filter((c): c is NonNullable<typeof c> => !!c)
  }, [connectionSplitActive, connectionSplitIds, connectedConnections])
  // 当前实际渲染的连接：驾驶舱 = 全部；分屏 = 分屏列表；否则 = 活动连接
  const renderedConnections = cockpitMode
    ? connectedConnections
    : connectionSplitActive && splitConnections.length >= 2
      ? splitConnections
      : (activeConnection ? [activeConnection] : [])
  const visibleSessionsKey = renderedConnections
    .flatMap(c => getVisibleSessions(c.rootPane).map(s => `${s.connectionId}_${s.id}_${s.shellId ?? ''}`))
    .join('|')
  const visibleSessions = useMemo(
    () => renderedConnections.flatMap(c => getVisibleSessions(c.rootPane)),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 故意以会话签名（连接_会话_shellId）为依赖：结果只在可见会话集合变化时才换新引用，下游的初始化 effect 不会被连接状态的其它变化反复触发
    [visibleSessionsKey]
  )
  const activeSessionsSig = useMemo(
    () => connectedConnections.map(c => activeSessionsKey(c.rootPane)).join('||'),
    [connectedConnections]
  )

  const paneStructureKey = useMemo(() => {
    if (renderedConnections.length === 0) return ''
    const getKey = (pane: SplitPane): string => {
      if (pane.children && pane.children.length > 0) {
        return `${pane.id}-[${pane.children.map(getKey).join(',')}]`
      }
      return pane.id
    }
    return renderedConnections.map(c => getKey(c.rootPane)).join('||')
    // eslint-disable-next-line react-hooks/exhaustive-deps -- renderedConnections 是每帧新建的派生数组，不能直接做依赖；它引用的连接列表 / 分屏列表 / 活动连接都已在依赖里，可见会话变化由 visibleSessionsKey 覆盖
  }, [visibleSessionsKey, connectionSplitActive, connectionSplitIds, activeConnectionId, connectedConnections])
  
  useEffect(() => {
    const instances = Object.values(terminalInstances.current)
    for (let i = 0; i < instances.length; i++) {
      const term = instances[i]
      if (term) {
        term.options.theme = { ...currentThemeColors, overviewRulerBorder: '#00000000' }
        term.refresh(0, term.rows - 1)
      }
    }
  }, [currentThemeColors])
  
  // 强制在新窗口模式下等待 store 数据
  const [storeReady, setStoreReady] = useState(false)
  useEffect(() => {
    if (singleConnectionMode && connectedConnections.length > 0 && activeConnectionId) {
      setStoreReady(true)
    }
  }, [singleConnectionMode, connectedConnections.length, activeConnectionId])

  // 切换连接 / 切换布局时重置搜索状态
  useEffect(() => {
    setActiveSearchSessionKey(null)
    setSearchText('')
  }, [activeConnectionId, cockpitMode])

  const paneStructureRef = useRef<string>('')
  useEffect(() => {
    if (!activeConnection) return
    
    const getStructureKey = (pane: SplitPane): string => {
      if (pane.children && pane.children.length > 0) {
        return `${pane.id}-[${pane.children.map(getStructureKey).join(',')}]`
      }
      return `${pane.id}-${pane.sessions.length}`
    }
    
    const structureKey = getStructureKey(activeConnection.rootPane)
    if (paneStructureRef.current && paneStructureRef.current !== structureKey) {
      const timer1 = setTimeout(() => {
        Object.values(fitAddons.current).forEach(fitQuietly)
      }, 100)
      const timer2 = setTimeout(() => {
        Object.values(fitAddons.current).forEach(fitQuietly)
      }, 300)
      return () => {
        clearTimeout(timer1)
        clearTimeout(timer2)
      }
    }
    paneStructureRef.current = structureKey
  }, [activeConnection, activeConnection?.rootPane])

  // 终端输入写入队列：保证字符严格 FIFO，避免快速输入时丢字符/乱序。
  // 根因：原来每个按键都 fire-and-forget 一次 invoke('write_shell')，Tauri 对
  // 并发触发的 async 命令不保证 FIFO（各自 tokio::spawn 后由调度器抢占），
  // 快速输入时字符会乱序甚至丢失（表现为命令少一个字母）。
  // 解决：每个 session key 一个缓冲区 + 单条串行 drain 循环，保证严格 FIFO。
  // 附带收益：同一同步执行栈内多次 enqueue（如粘贴/IME/组合键）会合并为一次 invoke。
  const enqueueWrite = useCallback((key: string, data: string) => {
    if (!data) return
    writeQueueRef.current[key] = (writeQueueRef.current[key] || '') + data
    // 已有 drain 在跑就追加等它下一轮处理，避免并发 invoke 竞态
    if (writeDrainingRef.current[key]) return
    writeDrainingRef.current[key] = true

    // 用微任务延迟一拍启动 drain，使同一同步执行栈内的连续 enqueue 合并成一次 invoke
    void Promise.resolve().then(async () => {
      try {
        // 串行 drain：上一批写完再写下一批，期间到达的输入累积进队列
        while (true) {
          const shellId = shellIdsRef.current[key]
          // shellId 未就绪（重连中）时不要取走 chunk，等下次 enqueueWrite 再触发写出
          if (!shellId) break
          const chunk = writeQueueRef.current[key]
          if (!chunk) break
          writeQueueRef.current[key] = ''
          try {
            await invoke(shellId.startsWith('local-') ? 'write_local_shell' : 'write_shell', { id: shellId, data: chunk })
          } catch (err) {
            console.error('写入终端失败:', err)
          }
        }
      } finally {
        writeDrainingRef.current[key] = false
      }
    })
  }, [])

  // 暴露给定义在 enqueueWrite 之前的回调使用（如 selectHistoryCommand）
  useEffect(() => {
    enqueueWriteRef.current = enqueueWrite
  }, [enqueueWrite])

  // ===== 断开 / 重连 =====
  // 放在会话初始化 effect 之前：终端的 onData 回调在初始化时捕获 handleReconnect，断开后按回车即调用
  const reconnectTimersRef = useRef<{ [key: string]: ReturnType<typeof setTimeout> }>({})

  const getReconnectDelay = useCallback((attempt: number): number => {
    if (attempt === 1) return 3000
    if (attempt === 2) return 10000
    if (attempt === 3) return 20000
    if (attempt === 4) return 30000
    if (attempt === 5) return 45000
    return 60000
  }, [])

  const disconnectHandledRef = useRef<Set<string>>(new Set())
  // 主机密钥没获信任的连接不再自动重连：否则每次重试都会再弹一次确认框。
  // 用户手动点重连时解除，重新给一次确认机会
  const reconnectBlockedRef = useRef<Set<string>>(new Set())

  const handleReconnect = useCallback(async (connectionId: string, isManual: boolean = true) => {
    // 从 ref 取最新的连接状态：终端的 onData 回调在会话初始化时就捕获了本函数，
    // 若闭包住 connectedConnections，断线前新开的会话不在那份快照里，回车重连时就会被漏掉
    const conn = connectedConnectionsRef.current.find(c => c.connectionId === connectionId)
    if (!conn || conn.reconnecting) return

    if (isManual) reconnectBlockedRef.current.delete(connectionId)
    setConnectionReconnecting(connectionId, true)

    const sessions = getAllSessions(conn.rootPane)
    const sessionsWithShell = sessions.filter(s => s.shellId)

    try {
      await invoke('disconnect_ssh', { id: connectionId }).catch(() => {})

      // store 里没凭据时（如 MCP 建连早期版本留下的连接对象），从保存的连接里找回，
      // 否则后端报"未提供认证信息"
      let params = toSSHConnection(conn.connection)
      if (!params.password && !params.key_file && !params.auth_method) {
        try {
          const { getConnections } = await import('../services/database')
          const all = await getConnections()
          const saved =
            all.find(c => c.id === connectionId) ||
            all.find(c => c.host === conn.connection.host && c.port === conn.connection.port && c.username === conn.connection.username)
          if (saved) params = toSSHConnection(saved)
        } catch {
          // 查询失败则按原样尝试（保持旧行为）
        }
      }

      await connectSsh(connectionId, params)

      for (const session of sessionsWithShell) {
        const key = `${connectionId}_${session.id}`

        if (unlistenersRef.current[key]) {
          unlistenersRef.current[key]()
          delete unlistenersRef.current[key]
        }
        if (session.shellId) {
          await invoke('close_shell', { id: session.shellId }).catch(() => {})
        }

        const newShellId = await invoke<string>('get_shell', { id: connectionId })
        updateSessionShellId(connectionId, session.id, newShellId)
        shellIdsRef.current[key] = newShellId

        const eventName = `shell-output-${newShellId}`
        const unlisten = await listen<ShellOutputPayload>(eventName, (event) => {
          const term = terminalInstances.current[key]
          if (term && event.payload) {
            // 对象载荷只有流结束的 { eof: true }：表格里被切开的半行还扣在着色器里，等不到下一块了，原样补发
            if (typeof event.payload === 'object') {
              const held = takeHeldTableText(term)
              if (held) term.write(held)
              return
            }

            const renderPayload =
              typeof event.payload === 'string' && isHighlightEnabled() && term.buffer.active.type !== 'alternate'
                ? highlightTerminalChunk(event.payload, undefined, term)
                : event.payload
            term.write(renderPayload)

            if (typeof event.payload === 'string') logSessionOutput(key, event.payload)
            const tracker = commandTrackersRef.current[key]
            if (tracker && typeof event.payload === 'string') {
              const result = tracker.processOutput(event.payload, term)
              if (result.command) {
                const [connId] = key.split('_')
                void addCommand(connId, result.command)
              }
              if (result.cwd) {
                const [connId] = key.split('_')
                setCurrentPath(connId, result.cwd)
              }
            }
          }
        })
        unlistenersRef.current[key] = unlisten

        await invoke('start_shell_reader', { id: newShellId })
      }

      clearConnectionDisconnected(connectionId)
      disconnectHandledRef.current.delete(connectionId)

      // 重连走了 disconnect_ssh，后端已顺带清掉这条连接的全部端口转发（cleanup_forwards）。
      // 终端实例是复用的、不会重跑 initTerminal，所以要在这里把勾了「连接时自动开启」的规则重新拉起；
      // in-flight 守卫 + 与运行中列表的去重可防止并发重连时重复启动。
      void autoStartPortForwards(connectionId)

      setTimeout(() => {
        sessionsWithShell.forEach(session => {
          const key = `${connectionId}_${session.id}`
          const addon = fitAddons.current[key]
          if (addon) {
            fitQuietly(addon)
          }
        })
      }, 100)

      setTimeout(() => {
        sessionsWithShell.forEach(session => {
          const key = `${connectionId}_${session.id}`
          const addon = fitAddons.current[key]
          if (addon) {
            fitQuietly(addon)
          }
        })
      }, 300)

      if (isManual) {
        message.success('重连成功')
      }
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err)
      if (isManual) {
        message.error(`重连失败: ${errorMsg}`)
      } else if (err instanceof HostKeyDeclinedError) {
        reconnectBlockedRef.current.add(connectionId)
        message.warning(`${conn.connection.name} 的主机密钥未获信任，已停止自动重连`)
      }
      const nextAttempt = (conn.reconnectAttempt || 1) + 1
      const nextDelay = getReconnectDelay(nextAttempt)
      setConnectionReconnecting(connectionId, false, nextAttempt, nextDelay)
    }
  }, [setConnectionReconnecting, clearConnectionDisconnected, updateSessionShellId, addCommand, setCurrentPath, message, getReconnectDelay])

  useEffect(() => {
    // 在 singleConnectionMode 下等待 store 数据准备好
    if (singleConnectionMode && !storeReady) {
      return
    }
    
    if (visibleSessions.length === 0) {
      return
    }

    const sessionsToInit = visibleSessions
    
    // setTimeout 确保 ref 回调已执行
    const timerId = setTimeout(() => {
      const checkConnectionInitialized = (connId: string) => {
        const conn = connectedConnectionsRef.current.find(c => c.connectionId === connId)
        if (!conn || !conn.initializing) return
        const allSessions = getAllSessions(conn.rootPane)
        const allDone = allSessions.every(s => {
          if (!s.shellId) return true
          if (initializedRef.current.has(`${connId}_${s.id}`)) return true
          // 藏在未激活的会话标签后面、还没建终端的，不算在「初始化中」里（见下面跳过初始化处）
          const pane = findPaneBySessionId(conn.rootPane, s.id)
          return !!pane && !!pane.activeSessionId && pane.activeSessionId !== s.id
        })
        if (allDone) {
          setConnectionInitializing(connId, false)
        }
      }

      for (const session of sessionsToInit) {
        if (!session.shellId) {
          continue
        }

        const key = `${session.connectionId}_${session.id}`
        const shellId = session.shellId
        const connId = session.connectionId

        if (initializedRef.current.has(key)) {
          // shellId 可能已在重连或恢复时更新，同步到 ref
          if (shellId && shellId !== shellIdsRef.current[key]) {
            shellIdsRef.current[key] = shellId
            // 新 shell：屏幕上的命令行与重连前的追踪无关，清掉命令提示状态
            clearGhostText(key)
          }

          const term = terminalInstances.current[key]
          const existingContainer = terminalRefs.current[key]

          if (term && existingContainer && term.element && !existingContainer.contains(term.element)) {
            existingContainer.innerHTML = ''
            existingContainer.appendChild(term.element)
            
            // 恢复 GhostTextOverlay
            const ghostOverlayElement = ghostTextElementsRef.current[key]
            if (ghostOverlayElement) {
              existingContainer.appendChild(ghostOverlayElement)
            }
            
            // 恢复 ResizeObserver
            const existingObserver = resizeObserversRef.current[key]
            if (existingObserver) {
              try { existingObserver.disconnect() } catch { /* 观察器可能已随旧容器销毁，重复断开直接忽略 */ }
              delete resizeObserversRef.current[key]
            }
            let resizeTimer: ReturnType<typeof setTimeout> | null = null
            const resizeObserver = new ResizeObserver(() => {
              if (resizeTimer) clearTimeout(resizeTimer)
              resizeTimer = setTimeout(() => {
                // 容器可能已随窗口最小化/布局切换卸载：脱离文档或 0 尺寸时跳过 fit，避免把 PTY 缩成 2×1
                const el = terminalRefs.current[key]
                if (!el || !el.isConnected || el.clientWidth === 0 || el.clientHeight === 0) return
                const addon = fitAddons.current[key]
                if (addon) {
                  fitQuietly(addon)
                }
                // 清掉缓存的单元格尺寸；命令提示引擎按新布局重新定位，定位不了就不显示
                delete cellMetricsCacheRef.current[key]
                ghostEnginesRef.current[key]?.noteResize()
                scheduleGhostRender(key)
                resizeTimer = null
              }, 100)
            })
            resizeObserver.observe(existingContainer)
            resizeObserversRef.current[key] = resizeObserver
            
            requestAnimationFrame(() => {
              try {
                fitAddons.current[key]?.fit()
                term.refresh(0, term.rows - 1)
                term.focus()
              } catch { /* 终端刚搬回新容器，尺寸未定时 fit / 聚焦会抛错；稍后的 ResizeObserver 会再适配 */ }
            })
          }
          checkConnectionInitialized(connId)
          continue
        }

        // 会话标签没被选中时容器没有尺寸，在这儿建终端只会等到超时。
        // 先跳过：切到这个标签时 activeSessionsSig 变化，这里会重跑再建
        const owner = connectedConnectionsRef.current.find(c => c.connectionId === connId)
        const ownerPane = owner ? findPaneBySessionId(owner.rootPane, session.id) : null
        if (ownerPane && ownerPane.activeSessionId && ownerPane.activeSessionId !== session.id) {
          checkConnectionInitialized(connId)
          continue
        }

        const container = terminalRefs.current[key]
        if (!container) {
          continue
        }

        const initTerminal = async () => {
          const waitForContainerSize = (): Promise<void> => {
            return new Promise((resolve, reject) => {
              let attempts = 0
              const maxAttempts = 100
              const checkSize = () => {
                const rect = container.getBoundingClientRect()
                if (rect.width > 0 && rect.height > 0) {
                  resolve()
                } else {
                  attempts++
                  if (attempts >= maxAttempts) {
                    reject(new Error(`Container size timeout: ${rect.width}x${rect.height}`))
                  } else {
                    requestAnimationFrame(checkSize)
                  }
                }
              }
              checkSize()
            })
          }

          try {
            await waitForContainerSize()
          } catch (err) {
            console.error('[Terminal] waitForContainerSize failed:', err)
            throw err
          }

          // 自带字体加载完再建终端：xterm 创建时按字体量字符格子的宽高，量早了会按回落字体的尺寸来
          await ensureBundledFontLoaded()

          const terminal = new XTerm({
            cursorBlink: terminalSettings.cursorBlink,
            fontSize: cockpitMode ? cockpitFontSize : terminalSettings.fontSize,
            // 行高用 xterm 默认值（1.0）：字体自带的行距已足够（14px 字约 18.5px 行高），
            // 再乘 1.2 会显得松散、单薄
            // 字体、字重、字距、光标样式、对比度等显示选项都在这里
            ...xtermDisplayOptions(terminalSettings),
            theme: { ...currentThemeColors, overviewRulerBorder: '#00000000' },
            convertEol: true,
            disableStdin: false,
            scrollback: terminalSettings.scrollback,
            macOptionIsMeta: true,
            // 搜索时的「高亮全部匹配」用到了 xterm 的装饰接口，它还标着 proposed，不开这个会直接抛错
            allowProposedApi: true,
            // 程序接管鼠标（vim / less / tmux 开了鼠标模式）时，按住 ⌥ 拖动仍然走普通选中。
            // 不开的话 ⌥+点击会被当成鼠标事件发给程序，这些程序里就没法用鼠标选文字
            macOptionClickForcesSelection: true,
            // fit 插件用该宽度作右侧预留（默认写死 14px）；10 与驾驶舱左侧
            // padding(.ck-term-inner .xterm) 对齐，文本区左右对称
            overviewRuler: { width: 6 },
          })

          const fitAddon = new FitAddon()
          terminal.loadAddon(fitAddon)
          // Shell 集成（OSC 133）：命令开始（C）时记下命令行所在位置，结束（D;退出码）时提示耗时。
          // 非零退出时把这条命令的输出留下来，角标上可以一键交给 AI 解释。
          // 序列由远端 shell 自己发出（precmd / preexec 钩子），这里只识别，不改远端配置
          terminal.parser.registerOscHandler(133, (data) => {
            if (!useTerminalStore.getState().terminalSettings.shellIntegration) return false
            const parts = data.split(';')
            const kind = parts[0]
            if (kind === 'C') {
              cmdStartTimesRef.current[key] = performance.now()
              const buf = terminal.buffer.active
              cmdStartsRef.current[key] = noteCommandStart(terminal, cursorBufferLine(buf))
            } else if (kind === 'D') {
              const start = cmdStartTimesRef.current[key]
              const cmdStart = cmdStartsRef.current[key]
              delete cmdStartTimesRef.current[key]
              delete cmdStartsRef.current[key]
              const durationMs = start ? Math.max(0, Math.round(performance.now() - start)) : 0
              const codeRaw = parts[1]
              const exitCode = codeRaw !== undefined && codeRaw !== '' && !Number.isNaN(Number(codeRaw)) ? Number(codeRaw) : null
              const failed = exitCode !== null && exitCode !== 0
              if (failed && cmdStart) {
                lastFailedRef.current[key] = {
                  exitCode,
                  command: cmdStart.command,
                  output: captureCommandOutput(terminal, cmdStart.outputStart),
                }
              }
              if (durationMs >= 100 || failed) {
                useTerminalActivityStore.getState().setCommandStatus({
                  sessionKey: key,
                  durationMs,
                  exitCode,
                  canAskAi: failed && !!lastFailedRef.current[key]?.output,
                })
                if (cmdBadgeTimerRef.current) clearTimeout(cmdBadgeTimerRef.current)
                // 成功的看一眼就够；失败的留久一点，来得及点「问 AI」
                cmdBadgeTimerRef.current = setTimeout(
                  () => useTerminalActivityStore.getState().setCommandStatus(null),
                  failed ? 30000 : 6000,
                )
              }
            }
            return true
          })

          // OSC 52：远端程序（tmux / vim 等）把复制的内容写进本机剪贴板。
          // 只响应写入；读取请求（负载为 "?"）不回应，不让远端程序读走本机剪贴板。
          // 只在本应用窗口处于前台、且这个终端正在接收输入时接受写入：
          // 后台标签 / 最小化窗口 / 别的分屏里跑的程序不该覆盖用户正在用的剪贴板
          terminal.parser.registerOscHandler(52, (data) => {
            if (!useTerminalStore.getState().terminalSettings.osc52Clipboard) return false
            const sep = data.indexOf(';')
            if (sep < 0) return true
            if (!shouldAcceptOsc52(terminal.element)) return true
            const text = decodeOsc52Payload(data.slice(sep + 1))
            if (text) writeText(text).catch(() => {})
            return true
          })

          // 终端链接检测：URL 自动识别，Cmd/Ctrl+点击用系统默认程序打开
          terminal.loadAddon(new WebLinksAddon())
          // 远程绝对路径检测：Cmd/Ctrl+点击直达右侧 SFTP 文件管理
          const pathRe = /(?<![\w/:])(\/(?:[\w.-]+\/)+[\w.-]+)/g
          terminal.registerLinkProvider({
            provideLinks(bufferLineNumber, callback) {
              const line = terminal.buffer.active.getLine(bufferLineNumber - 1)
              if (!line) { callback(undefined); return }
              const text = line.translateToString(true)
              const links: Array<{ range: { start: { x: number; y: number }; end: { x: number; y: number } }; text: string; activate: (e: MouseEvent, t: string) => void }> = []
              pathRe.lastIndex = 0
              let m: RegExpExecArray | null
              while ((m = pathRe.exec(text)) !== null) {
                const matched = m[1]
                const startX = m.index + 1
                const endX = m.index + matched.length
                links.push({
                  range: { start: { x: startX, y: bufferLineNumber }, end: { x: endX, y: bufferLineNumber } },
                  text: matched,
                  activate: (event, targetPath) => {
                    if (!event.metaKey && !event.ctrlKey) return
                    // 带常见文件扩展名时定位到其父目录，否则直接进入该目录
                    const lastSeg = targetPath.split('/').pop() || ''
                    const dir = /\.[a-zA-Z0-9]{1,8}$/.test(lastSeg)
                      ? targetPath.slice(0, targetPath.lastIndexOf('/')) || '/'
                      : targetPath
                    setCurrentPath(connId, dir)
                    if (useTerminalStore.getState().layoutMode === 'cockpit') {
                      setCockpitDrawer({ open: true, tab: 'files' })
                    } else {
                      setFileManagerVisible(connId, true)
                    }
                  },
                })
              }
              callback(links.length > 0 ? links : undefined)
            },
          })
          
          const ghostOverlayElement = ghostTextElementsRef.current[key]
          
          container.innerHTML = ''
          terminal.open(container)

          // 加载 WebGL 渲染器：GPU 加速，大幅降低光标闪烁/高频输出时的 CPU。
          // 必须在 open 之后加载。某些环境（远程桌面/旧 GPU）可能不支持 WebGL，
          // 失败时静默降级到默认 DOM 渲染器（不影响功能）。
          try {
            terminal.loadAddon(new WebglAddon())
          } catch (e) {
            console.warn('[Terminal] WebGL renderer unavailable, fallback to DOM renderer:', e)
          }

          // 应用 xterm IME keyCode=229 丢字符补丁（必须在 open 后，_core 已初始化）
          applyXtermImePatch(terminal)

          const xtermScreenEl = terminal.element?.querySelector('.xterm-screen') as HTMLElement | null
          if (xtermScreenEl) {
            xtermDomRefs.current[key] = { screen: xtermScreenEl }
          }

          // xterm 在程序开启 / 关闭鼠标模式时，会给根节点加上 / 去掉 enable-mouse-events。
          // 监听这个类名，驱动「鼠标已交给当前程序」的提示
          if (terminal.element) {
            const xtermRoot = terminal.element
            const syncMouse = () => {
              useTerminalActivityStore.getState().setMouseCaptured(key, xtermRoot.classList.contains('enable-mouse-events'))
            }
            const mouseObserver = new MutationObserver(syncMouse)
            mouseObserver.observe(xtermRoot, { attributes: true, attributeFilter: ['class'] })
            mouseObserversRef.current[key] = mouseObserver
            syncMouse()
          }
          
          if (ghostOverlayElement) {
            container.appendChild(ghostOverlayElement)
          }

          const textarea = terminal.element?.querySelector('textarea')
          if (textarea) {
            textarea.addEventListener('paste', (e: Event) => {
              e.preventDefault()
              e.stopPropagation()
            }, true)
          }

          // 命令提示引擎：打通所有环境的命令历史（当前连接优先，归并全环境历史与各连接导入的服务器历史）
          const ghostEngine = new GhostTextEngine(terminal, {
            getSuggestions: input => {
              const { caches, importedHistory, globalCache } = useHistoryStore.getState()
              const otherImported = Array.from(importedHistory.entries())
                .filter(([id]) => id !== connId)
                .map(([, list]) => list)
              return findSuggestions(
                input,
                caches.get(connId),
                importedHistory.get(connId),
                globalCache,
                ...otherImported,
              )
            },
          })
          ghostEnginesRef.current[key] = ghostEngine

          terminal.attachCustomKeyEventHandler(event => {
            if (event.type !== 'keydown') return true
            
            const settings = shortcutSettingsRef.current
            
            if (matchShortcut(event, settings.splitHorizontal, true)) {
              return false
            }
            if (matchShortcut(event, settings.splitVertical, true)) {
              return false
            }
            if (matchShortcut(event, settings.newSession, true)) {
              return false
            }
            if (matchShortcut(event, settings.closeSession, true)) {
              return false
            }
            if (matchShortcut(event, settings.nextSession, true)) {
              return false
            }
            if (matchShortcut(event, settings.prevSession, true)) {
              return false
            }
            if (matchShortcut(event, settings.fullscreen, true)) {
              return false
            }
            
            if (matchShortcut(event, settings.clearScreen, true)) {
              terminal.clear()
              return false
            }
            
            if (matchShortcut(event, settings.copy, true)) {
              const selection = terminal.getSelection()
              if (selection) {
                writeText(selection).catch(err => {
                  console.error('复制失败:', err)
                })
              }
              return false
            }
            
            if (matchShortcut(event, settings.paste, true)) {
              terminal.clearSelection()
              readText().then(text => {
                if (text) {
                  const currentShellId = shellIdsRef.current[key]
                  if (currentShellId) {
                    // 走统一写入队列，与后续按键保持 FIFO，避免粘贴后立即输入产生乱序
                    enqueueWrite(key, text)
                    noteExternalWrite(key, text)
                  }
                }
              }).catch(err => {
                console.error('粘贴失败:', err)
                message.error('粘贴失败')
              })
              return false
            }
            
            if (matchShortcut(event, settings.showHistory, true)) {
              showHistoryModal(key)
              return false
            }
            
            if (matchShortcut(event, settings.nextSuggestion, true)) {
              if (ghostEngine.view) cycleGhostSuggestion(key, 1)
              return false
            }
            
            if (matchShortcut(event, settings.prevSuggestion, true)) {
              if (ghostEngine.view) cycleGhostSuggestion(key, -1)
              return false
            }

            if (matchShortcut(event, settings.shortcutHelp, true)) {
              event.preventDefault()
              toggleShortcutHelp()
              return false
            }

            return true
          })

          terminal.onData(data => {
            // 人在这个终端里敲键：后台期间的未读输出自然已经看到
            useTerminalActivityStore.getState().markSeen(key)
            const [connId] = key.split('_')
            const conn = connectedConnectionsRef.current.find(c => c.connectionId === connId)

            // 输入广播：把输入同步发送到所有其它活跃终端。广播仅在 broadcast 开启时生效，
            // 且只复用 enqueueWrite（纯字符写入），ghost text/命令追踪始终只作用于源终端。
            // 只广播到「存在于 connectedConnections 且未断开/重连」的连接，
            // 避免广播到已关闭但 shellIdsRef 残留 key 的死会话。
            const broadcastData = (payload: string) => {
              if (!broadcastEnabledRef.current) return
              for (const otherKey of Object.keys(shellIdsRef.current)) {
                if (otherKey === key) continue
                const [otherConnId] = otherKey.split('_')
                const otherConn = connectedConnectionsRef.current.find(c => c.connectionId === otherConnId)
                if (!otherConn || otherConn.disconnected || otherConn.reconnecting) continue
                if (!shellIdsRef.current[otherKey]) continue
                enqueueWrite(otherKey, payload)
              }
            }

            if (conn?.disconnected && !conn.reconnecting) {
              if (data === '\r' || data === '\n') {
                void handleReconnect(connId)
              }
              return
            }

            if (conn?.reconnecting) {
              return
            }

            // 备用屏（vi/nano/less/tmux/man/top 等全屏程序）下不做命令提示：
            // 这些程序自己管理屏幕和按键，把它们的按键累积成 shell 输入会导致
            // 退出后误触发提示或在编辑器/分页器里闪现幽灵文本。
            if (isAlternateBuffer(terminal)) {
              // 仍在备用屏时清掉残留的 ghost 状态，避免回到普通屏后错位显示
              clearGhostText(key)
              enqueueWrite(key, data)
              broadcastData(data)
              return
            }

            // 命令提示引擎先处理按键（只做字符串运算）：返回 accept 时改为写入建议
            // （已输入部分 shell 那边已有，只补建议文本，且不广播）；返回 swallow 时吞掉不发给 shell。
            const action = terminalSettingsRef.current.commandSuggestions
              ? ghostEngine.handleInput(data)
              : ({ type: 'pass' } as const)
            if (action.type === 'swallow') {
              scheduleGhostRender(key)
              return
            }
            if (action.type === 'accept') {
              enqueueWrite(key, action.text)
              scheduleGhostRender(key)
              return
            }
            if (data === '\r' || data === '\n') {
              commandTrackersRef.current[key]?.clearPendingCommand()
            }

            // 提示的读屏、候选匹配和绘制都推迟到下一帧，见 scheduleGhostRender
            scheduleGhostRender(key)
            enqueueWrite(key, data)
            broadcastData(data)
          })

          terminal.onResize(({ cols, rows }) => {
            const currentShellId = shellIdsRef.current[key]
            if (currentShellId) {
              invoke(currentShellId.startsWith('local-') ? 'resize_local_shell' : 'resize_shell', { id: currentShellId, cols, rows }).catch(err => {
                console.error('调整终端大小失败:', err)
              })
            }
            // 行内容被重新折行后由 shell 重绘：提示先收起，重绘到达后再按已追踪的输入重新定位
            ghostEngine.noteResize()
            scheduleGhostRender(key)
          })

          terminal.onSelectionChange(() => {
            if (terminalSettingsRef.current.copyOnSelect && terminal.hasSelection()) {
              const selection = terminal.getSelection()
              if (selection) {
                writeText(selection).catch(err => {
                  console.error('复制失败:', err)
                })
              }
            }
          })

          terminal.onScroll(() => {
            // 是否停在底部变了（驱动「回到底部」按钮）
            useTerminalActivityStore.getState().setBottomGap(key, bottomGapOf(terminal))
            // 视口滚离底部时提示要隐藏，滚回底部后按光标位置重画
            scheduleGhostRender(key)
          })

          // xterm 6 没有焦点事件：监听它那个接收键盘输入的 textarea
          terminal.textarea?.addEventListener('focus', () => {
            useTerminalActivityStore.getState().markSeen(key)
          })

          // 缓冲区切换（normal <-> alternate）：进入 vi/nano/less/tmux 等全屏程序时
          // 主动清掉残留的 ghost 状态，避免提示浮层在编辑器/分页器里错位显示；
          // 回到 normal 时也重置输入起点，因为光标位置已变。
          // 返回的 disposable 由 terminal.dispose() 统一释放，无需手动管理。
          terminal.buffer.onBufferChange(() => {
            clearGhostText(key)
          })

          terminalInstances.current[key] = terminal
          fitAddons.current[key] = fitAddon
          shellIdsRef.current[key] = shellId
          commandTrackersRef.current[key] = createCommandTracker()

          const searchAddon = new SearchAddon()
          // 高亮全部匹配时插件会回报「第几个 / 共几个」；匹配数超过高亮上限时 index 为 -1
          searchAddon.onDidChangeResults(e => {
            setSearchResult(e.resultIndex < 0 ? null : { sessionKey: key, index: e.resultIndex, total: e.resultCount })
          })
          terminal.loadAddon(searchAddon)
          searchAddons.current[key] = searchAddon

          const eventName = `shell-output-${shellId}`
          const unlisten = await listen<ShellOutputPayload>(eventName, (event) => {
            const term = terminalInstances.current[key]
            if (term && event.payload) {
              // 对象载荷只有流结束的 { eof: true }：表格里被切开的半行还扣在着色器里，等不到下一块了，原样补发
              if (typeof event.payload === 'object') {
                const held = takeHeldTableText(term)
                if (held) term.write(held)
                return
              }

              // 回调在数据解析完成时触发，此时缓冲区已更新，可以读屏；按帧合并，见 scheduleGhostRender
              const renderPayload =
                typeof event.payload === 'string' && isHighlightEnabled() && term.buffer.active.type !== 'alternate'
                  ? highlightTerminalChunk(event.payload, undefined, term)
                  : event.payload
              // 写入前光标所在的绝对行；备用屏上不记未读
              const buf = term.buffer.active
              const cursorLineBefore = buf.type === 'normal' ? cursorBufferLine(buf) : -1
              term.write(renderPayload, () => {
                scheduleGhostRender(key)
                // 输出会把内容往下推：同步「距底部行数」，终端不可见时累计未读
                noteSessionOutput(key, term, terminalRefs.current[key], cursorLineBefore)
              })

              if (typeof event.payload === 'string') logSessionOutput(key, event.payload)
              const tracker = commandTrackersRef.current[key]
              if (tracker && typeof event.payload === 'string') {
                const result = tracker.processOutput(event.payload, term)
                if (result.command) {
                  const [connId] = key.split('_')
                  void addCommand(connId, result.command)
                }
                // OSC 7 上报了终端当前目录 → 更新 store，文件管理面板会跟随
                if (result.cwd) {
                  const [connId] = key.split('_')
                  setCurrentPath(connId, result.cwd)
                }
              }
            }
          })

          unlistenersRef.current[key] = unlisten

          let resizeTimer: ReturnType<typeof setTimeout> | null = null
          const resizeObserver = new ResizeObserver(() => {
            if (resizeTimer) {
              clearTimeout(resizeTimer)
            }
            resizeTimer = setTimeout(() => {
              // 同上：容器卸载/隐藏时跳过 fit
              const el = terminalRefs.current[key]
              if (!el || !el.isConnected || el.clientWidth === 0 || el.clientHeight === 0) return
              const addon = fitAddons.current[key]
              if (addon) {
                fitQuietly(addon)
              }
              // 同上：命令提示按新布局重新定位，定位不了就不显示
              delete cellMetricsCacheRef.current[key]
              ghostEngine.noteResize()
              scheduleGhostRender(key)
              resizeTimer = null
            }, 100)
          })
          resizeObserver.observe(container)
          resizeObserversRef.current[key] = resizeObserver

          requestAnimationFrame(() => {
            fitQuietly(fitAddon)
            try { terminal.focus() } catch { /* 终端刚打开、尚未可聚焦时忽略 */ }
          })

          initializedRef.current.add(key)

          void loadHistory(connId)
          // 导入服务器上的 shell 历史（~/.bash_history 等）作为命令提示候选，只在设置开启时
          if (useTerminalStore.getState().terminalSettings.importServerHistory) {
            void importShellHistory(connId)
          }
          // 该主机勾选了「连接时自动开启」的端口转发规则
          if (!connId.startsWith('local-')) {
            void autoStartPortForwards(connId)
          }

          try {
            if (!shellId.startsWith('local-')) {
              await invoke('start_shell_reader', { id: shellId })
            }
          } catch (err) {
            console.error('启动终端读取器失败:', err)
            messageRef.current.error('启动终端失败，请重试')
          }
        }

        initTerminal().then(() => {
            checkConnectionInitialized(connId)
          }).catch(err => {
            const errorMsg = '终端初始化失败: ' + String(err)
            console.error('[Terminal] initTerminal failed for', key, ':', err)
            messageRef.current.error(errorMsg)
            setConnectionInitializing(connId, false)
          })
      }
    }, 0)

    return () => clearTimeout(timerId)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 刻意按会话签名触发（每个会话只初始化一次）：补上里面的回调会让 effect 在每次 store 变化时重跑。回调用到的最新状态都经 ref / getState 读取
  }, [connectedConnections.length, activeConnectionId, visibleSessionsKey, paneStructureKey, storeReady, singleConnectionMode, loadHistory, cockpitMode, cockpitFontSize, cockpitMinimizedKey, activeSessionsSig])

  // initializing 超时保护：10秒后强制清除
  useEffect(() => {
    for (const conn of connectedConnections) {
      if (conn.initializing && !initializingTimeoutRef.current[conn.connectionId]) {
        initializingTimeoutRef.current[conn.connectionId] = setTimeout(() => {
          console.warn('[Terminal] initializing timeout for', conn.connectionId)
          setConnectionInitializing(conn.connectionId, false)
          delete initializingTimeoutRef.current[conn.connectionId]
        }, 10000)
      }
      if (!conn.initializing && initializingTimeoutRef.current[conn.connectionId]) {
        clearTimeout(initializingTimeoutRef.current[conn.connectionId])
        delete initializingTimeoutRef.current[conn.connectionId]
      }
    }
    const currentIds = new Set(connectedConnections.map(c => c.connectionId))
    for (const id of Object.keys(initializingTimeoutRef.current)) {
      if (!currentIds.has(id)) {
        clearTimeout(initializingTimeoutRef.current[id])
        delete initializingTimeoutRef.current[id]
      }
    }
    return () => {
      for (const id of Object.keys(initializingTimeoutRef.current)) {
        // eslint-disable-next-line react-hooks/exhaustive-deps -- cleanup 清理的是 effect 运行期间登记的定时器 id，ref 存的不是 DOM 节点，取最新值正是本意
        clearTimeout(initializingTimeoutRef.current[id])
      }
    }
  }, [connectedConnections, setConnectionInitializing])

  useEffect(() => {
    const disconnectedConns = connectedConnections.filter(c => c.disconnected && !c.reconnecting)
    
    disconnectedConns.forEach(conn => {
      if (reconnectTimersRef.current[conn.connectionId]) return
      if (reconnectBlockedRef.current.has(conn.connectionId)) return

      const attempt = conn.reconnectAttempt || 1
      const delay = conn.reconnectNextDelay || getReconnectDelay(attempt)
      
      reconnectTimersRef.current[conn.connectionId] = setTimeout(() => {
        void handleReconnect(conn.connectionId, false)
        delete reconnectTimersRef.current[conn.connectionId]
      }, delay)
    })

    const connectedIds = new Set(connectedConnections.filter(c => !c.disconnected).map(c => c.connectionId))
    Object.keys(reconnectTimersRef.current).forEach(id => {
      if (connectedIds.has(id)) {
        clearTimeout(reconnectTimersRef.current[id])
        delete reconnectTimersRef.current[id]
      }
    })

    return () => {
      Object.values(reconnectTimersRef.current).forEach(timer => clearTimeout(timer))
      reconnectTimersRef.current = {}
    }
  }, [connectedConnections, handleReconnect, getReconnectDelay])

  const disconnectListenersRef = useRef<{ [key: string]: UnlistenFn }>({})

  useEffect(() => {
    const currentIds = new Set(connectedConnections.map(c => c.connectionId))
    
    Object.keys(disconnectListenersRef.current).forEach(id => {
      if (!currentIds.has(id)) {
        disconnectListenersRef.current[id]()
        delete disconnectListenersRef.current[id]
      }
    })
    
    connectedConnections.forEach(conn => {
      const connectionId = conn.connectionId
      const eventName = `connection-disconnected-${connectionId}`
      if (!disconnectListenersRef.current[connectionId]) {
        void listen<{ reason: string; shell_id: string }>(eventName, (event) => {
          const currentConn = connectedConnectionsRef.current.find(c => c.connectionId === connectionId)
          if (!currentConn || currentConn.disconnected || disconnectHandledRef.current.has(connectionId)) return
          disconnectHandledRef.current.add(connectionId)
          
          const reason = event.payload.reason as DisconnectReason
          markConnectionDisconnected(connectionId, reason)
          message.warning(`连接 ${currentConn.connection.name} 已断开，按回车键重连`)

          const sessions = getAllSessions(currentConn.rootPane)
          sessions.forEach(s => {
            const key = `${connectionId}_${s.id}`
            const term = terminalInstances.current[key]
            if (term) {
              term.writeln('')
              term.writeln('\x1b[33m[!] 连接已断开，按回车键重连\x1b[0m')
            }
          })
        }).then(unlisten => {
          disconnectListenersRef.current[connectionId] = unlisten
        })
      }
    })

    return () => {
      Object.values(disconnectListenersRef.current).forEach(unlisten => unlisten())
      disconnectListenersRef.current = {}
    }
  }, [connectedConnections, markConnectionDisconnected, message])

  // MCP 活动监听：外部通过 iterminal-mcp-server 执行的操作（exec/文件操作）会 emit
  // mcp-activity 事件，这里把内容写到对应连接的活动终端 session，让用户能看到完整操作。
  useEffect(() => {
    const unlisten = listen<{ connectionId: string; text: string }>('mcp-activity', (event) => {
      const { connectionId, text } = event.payload
      const conn = connectedConnectionsRef.current.find(c => c.connectionId === connectionId)
      if (!conn) return
      // 写入该连接的活动 session（用户当前看到的 pane）
      const activeSess = getActiveSessionInPane(conn.rootPane)
      if (!activeSess) return
      const key = `${connectionId}_${activeSess.id}`
      const term = terminalInstances.current[key]
      if (term && text) {
        // 抑制命令追踪：MCP 写入的文本（如 "[MCP] $ cmd"）会混入终端缓冲区，
        // 紧随其后的真实 shell 提示符可能触发命令提取把 MCP 命令误存入历史。
        // 这里设置抑制标记，跳过接下来的命令提取周期。
        // （extractLastCommand 也已排除含 [MCP] 的行，这是双保险。）
        const tracker = commandTrackersRef.current[key]
        if (tracker) {
          tracker.suppressNext()
        }
        term.write(text)
      }
    })
    return () => { void unlisten.then(fn => fn()) }
  }, [])

  // 统一清理单个会话 key 持有的 ref（纯 delete + 可选 cancelAnimationFrame）。
  // 只收集「6 项会话级 ref」——这些项此前在 4 个关闭路径里重复手写，曾因漏写导致
  // handleCloseConnection 不对称清理、连接关闭后 ~118M 不释放（未取消的 rAF 持有 term 闭包）。
  // 注：terminalInstances/fitAddons/searchAddons/resizeObserversRef/unlistenersRef/initializedRef
  // 这些「需要先 dispose/unlisten/disconnect 再 delete」的项不在此处，各路径就地处理，避免掩盖副作用。
  const cleanupSessionRef = useCallback((key: string) => {
    delete commandTrackersRef.current[key]
    delete xtermDomRefs.current[key]
    delete writeQueueRef.current[key]
    delete writeDrainingRef.current[key]
    delete ghostEnginesRef.current[key]
    const ghostRafId = ghostRafIdRef.current[key]
    if (ghostRafId !== null && ghostRafId !== undefined) {
      cancelAnimationFrame(ghostRafId)
    }
    delete ghostRafIdRef.current[key]
  }, [])

  const handleCloseSession = useCallback(async (connId: string, sessId: string, paneId?: string) => {
    // 用 getState 实时读取：批量关闭（关所有/左侧/右侧/其他）时上一次关闭已改写 store，
    // 闭包里的 connectedConnections 是旧引用，会导致“最后一个会话”判断失准
    const conn = useTerminalStore.getState().connectedConnections.find(c => c.connectionId === connId)
    if (!conn) return

    const allSessions = getAllSessions(conn.rootPane)
    const sess = allSessions.find(s => s.id === sessId)
    // 目标会话已被关闭（如菜单打开期间被 agent/其他窗口关闭）时直接返回；
    // 否则下方"仅剩 1 个会话即断开连接"的分支会误杀剩下的无关会话
    if (!sess) return
    const key = `${connId}_${sessId}`

    if (unlistenersRef.current[key]) {
      unlistenersRef.current[key]()
      delete unlistenersRef.current[key]
    }

    if (sess?.shellId) {
      await invoke(sess.shellId.startsWith('local-') ? 'close_local_shell' : 'close_shell', { id: sess.shellId }).catch(() => {})
    }
    
    if (terminalInstances.current[key]) {
      disposeTerminal(key)
      delete terminalInstances.current[key]
    }
    delete fitAddons.current[key]
    delete searchAddons.current[key]
    const resizeObserver = resizeObserversRef.current[key]
    if (resizeObserver) {
      resizeObserver.disconnect()
    }
    delete resizeObserversRef.current[key]
    cleanupSessionRef(key)
    initializedRef.current.delete(key)

    if (allSessions.length === 1) {
      await invoke('disconnect_ssh', { id: connId }).catch(() => {})
      closeConnection(connId)
    } else if (paneId) {
      const pane = findPaneBySessionId(conn.rootPane, sessId)
      if (pane && pane.sessions.length === 1 && hasSplitChildren(conn.rootPane)) {
        closePane(connId, paneId)
      } else {
        closeSessionInPane(connId, paneId, sessId)
      }
    } else {
      closeSession(connId, sessId)
    }
  }, [closeSession, closeConnection, closeSessionInPane, closePane, cleanupSessionRef])

  const handleCloseConnection = useCallback(async (connId: string) => {
    const conn = useTerminalStore.getState().connectedConnections.find(c => c.connectionId === connId)
    if (!conn) return

    const allSessions = getAllSessions(conn.rootPane)
    for (const s of allSessions) {
      const key = `${connId}_${s.id}`
      
      if (unlistenersRef.current[key]) {
        unlistenersRef.current[key]()
        delete unlistenersRef.current[key]
      }
      
      if (s.shellId) await invoke(s.shellId.startsWith('local-') ? 'close_local_shell' : 'close_shell', { id: s.shellId }).catch(() => {})
      if (terminalInstances.current[key]) {
        disposeTerminal(key)
        delete terminalInstances.current[key]
      }
      delete fitAddons.current[key]
      delete searchAddons.current[key]
      const resizeObserver = resizeObserversRef.current[key]
      if (resizeObserver) {
        resizeObserver.disconnect()
      }
      delete resizeObserversRef.current[key]
      cleanupSessionRef(key)
      initializedRef.current.delete(key)
    }

    await invoke('disconnect_ssh', { id: connId }).catch(() => {})
    closeConnection(connId)
    disconnectHandledRef.current.delete(connId)
  }, [closeConnection, cleanupSessionRef])

  // ===== 连接 tab / 会话 tab 右键菜单 =====

  /** 把一段文字预填进 AI 对话面板并打开面板（两种布局各走各的入口） */
  const openAiChatWith = useCallback((text: string) => {
    setAiChatInitialText(text)
    if (useTerminalStore.getState().layoutMode === 'cockpit') {
      setCockpitDrawer({ open: true, tab: 'ai' })
    } else {
      setAiChatVisible(true)
    }
  }, [setAiChatVisible])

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
  }, [openAiChatWith])

  useEffect(() => {
    useTerminalActivityStore.getState().setAskAi(aiEnabled ? askAiAboutFailure : null)
    return () => { useTerminalActivityStore.getState().setAskAi(null) }
  }, [aiEnabled, askAiAboutFailure])

  // 离开终端页时清掉命令角标的定时器
  useEffect(() => () => {
    if (cmdBadgeTimerRef.current) clearTimeout(cmdBadgeTimerRef.current)
  }, [])

  const [tabMenu, setTabMenu] = useState<{
    visible: boolean
    x: number
    y: number
    scope: 'connection' | 'session'
    connectionId: string
    paneId?: string
    sessionId?: string
  }>({ visible: false, x: 0, y: 0, scope: 'connection', connectionId: '' })

  const hideTabMenu = useCallback(() => {
    setTabMenu(prev => (prev.visible ? { ...prev, visible: false } : prev))
  }, [])

  const handleConnectionTabContextMenu = useCallback((e: React.MouseEvent, connectionId: string) => {
    setTabMenu({ visible: true, x: e.clientX, y: e.clientY, scope: 'connection', connectionId })
  }, [])

  const handleSessionTabContextMenu = useCallback((e: React.MouseEvent, connectionId: string, paneId: string, sessionId: string) => {
    setTabMenu({ visible: true, x: e.clientX, y: e.clientY, scope: 'session', connectionId, paneId, sessionId })
  }, [])

  // 批量关闭连接（关闭所有 / 左侧 / 右侧 / 其他）
  const handleCloseConnections = useCallback(async (connIds: string[]) => {
    for (const id of connIds) {
      await handleCloseConnection(id)
    }
  }, [handleCloseConnection])

  // 批量关闭同一面板内的会话（关闭所有 / 左侧 / 右侧 / 其他）
  const handleCloseSessions = useCallback(async (connId: string, paneId: string, sessionIds: string[]) => {
    for (const sid of sessionIds) {
      // 最后一个会话关闭时连接会被整体关闭，后续迭代需感知
      const conn = useTerminalStore.getState().connectedConnections.find(c => c.connectionId === connId)
      if (!conn) break
      await handleCloseSession(connId, sid, paneId)
    }
  }, [handleCloseSession])

  // 清理所有事件监听
  useEffect(() => {
    return () => {
      // eslint-disable-next-line react-hooks/exhaustive-deps -- 卸载时清理此刻登记的全部监听，ref 存的不是 DOM 节点
      Object.values(unlistenersRef.current).forEach(unlisten => unlisten())
    }
  }, [])

  // 驾驶舱字号实时应用（独立于全局终端设置）
  useEffect(() => {
    if (!cockpitMode) return
    Object.values(terminalInstances.current).forEach(term => {
      if (term) term.options.fontSize = cockpitFontSize
    })
    Object.values(fitAddons.current).forEach(fitQuietly)
  }, [cockpitMode, cockpitFontSize])

  // 终端设置变更时应用到所有已打开终端
  useEffect(() => {
    Object.values(terminalInstances.current).forEach(term => {
      if (term) {
        Object.assign(term.options, xtermDisplayOptions(terminalSettings))
        term.options.fontSize = cockpitMode ? cockpitFontSize : terminalSettings.fontSize
        term.options.cursorBlink = terminalSettings.cursorBlink
        term.options.scrollback = terminalSettings.scrollback
      }
    })
    Object.values(fitAddons.current).forEach(fitQuietly)
    // 布局切换时字号来源变化（驾驶舱独立字号 ↔ 全局字号），需要重新应用
  }, [terminalSettings, cockpitMode, cockpitFontSize])

  // 性能：窗口失焦/切到后台时暂停所有终端的光标闪烁（用户看不到，省 CPU）
  // 窗口重新获焦时恢复（恢复后由切连接 effect 再把非活动的关掉）
  useEffect(() => {
    const applyBlink = (visible: boolean) => {
      const blink = visible && terminalSettingsRef.current.cursorBlink
      Object.values(terminalInstances.current).forEach(term => {
        if (term) term.options.cursorBlink = blink
      })
    }
    const onHide = () => applyBlink(false)
    const onShow = () => applyBlink(true)
    const onVisChange = () => applyBlink(!document.hidden)
    window.addEventListener('blur', onHide)
    window.addEventListener('focus', onShow)
    document.addEventListener('visibilitychange', onVisChange)
    return () => {
      window.removeEventListener('blur', onHide)
      window.removeEventListener('focus', onShow)
      document.removeEventListener('visibilitychange', onVisChange)
    }
  }, [])

  // 性能：切换活动连接时，只让渲染中的连接（活动/分屏/驾驶舱全部）的终端闪烁光标，其余关掉
  useEffect(() => {
    Object.entries(terminalInstances.current).forEach(([key, term]) => {
      if (!term) return
      const [connId] = key.split('_')
      const isActive = cockpitMode || connId === activeConnectionId || connectionSplitIds.includes(connId)
      term.options.cursorBlink = isActive && terminalSettingsRef.current.cursorBlink
    })
  }, [activeConnectionId, connectionSplitIds, cockpitMode])

  // 性能：焦点离开终端区域时（如点击 AI 面板输入框）关闭活动终端光标闪烁
  // 光标闪烁是 xterm 的 setInterval 驱动的持续重绘，是空闲 CPU 的大头
  useEffect(() => {
    const updateBlink = () => {
      const activeEl = document.activeElement
      // xterm 的 textarea 有类 .xterm-helper-textarea；终端容器内点击的元素 parent 是 .xterm
      const inTerminal = activeEl?.closest('.xterm') != null
      const blink = inTerminal && terminalSettingsRef.current.cursorBlink
      Object.entries(terminalInstances.current).forEach(([key, term]) => {
        if (!term) return
        const [connId] = key.split('_')
        // 非渲染中的连接始终关掉；渲染中的连接仅在焦点在终端内时闪烁
        const isActive = cockpitMode || connId === activeConnectionId || connectionSplitIds.includes(connId)
        term.options.cursorBlink = isActive && blink
      })
    }
    // 用 focusin/focusout（冒泡）检测焦点进出终端
    document.addEventListener('focusin', updateBlink)
    document.addEventListener('focusout', updateBlink)
    return () => {
      document.removeEventListener('focusin', updateBlink)
      document.removeEventListener('focusout', updateBlink)
    }
  }, [activeConnectionId, connectionSplitIds, cockpitMode])

  // 复制选中内容
  const handleCopy = useCallback(async () => {
    const term = terminalInstances.current[contextMenu.sessionKey]
    if (term) {
      const selection = term.getSelection()
      if (selection) {
        await writeText(selection)
        message.success('已复制')
      } else {
        message.info('请先选择要复制的内容')
      }
    }
    hideContextMenu()
  }, [contextMenu.sessionKey, hideContextMenu, message])
  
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
    } catch (err) {
      console.error('粘贴失败:', err)
    }
    hideContextMenu()
  }, [contextMenu.sessionKey, connectedConnections, noteExternalWrite, hideContextMenu])
  
  // 全选
  const handleSelectAll = useCallback(() => {
    const term = terminalInstances.current[contextMenu.sessionKey]
    if (term) {
      term.selectAll()
    }
    hideContextMenu()
  }, [contextMenu.sessionKey, hideContextMenu])

  const handleFindFromContextMenu = useCallback(() => {
    const term = terminalInstances.current[contextMenu.sessionKey]
    if (term) {
      const selection = term.getSelection()
      if (selection) {
        setSearchText(selection)
      }
    }
    setActiveSearchSessionKey(contextMenu.sessionKey)
    hideContextMenu()
  }, [contextMenu.sessionKey, hideContextMenu])

  const handleAiAnalyze = useCallback(() => {
    const term = terminalInstances.current[contextMenu.sessionKey]
    const selection = term ? (term.getSelection() || '') : ''
    setAiInitialText(selection)
    setAiModalVisible(true)
    hideContextMenu()
  }, [contextMenu.sessionKey, hideContextMenu])

  // 终端右键「格式化查看」：对选中内容（JSON / 密集日志）做缩进格式化
  const handleFormatSelection = useCallback(() => {
    const term = terminalInstances.current[contextMenu.sessionKey]
    const sel = term?.getSelection() || ''
    if (!sel.trim()) {
      message.info('请先选中需要格式化的内容')
    } else {
      setFormatViewerText(sel)
    }
    hideContextMenu()
  }, [contextMenu.sessionKey, hideContextMenu, message])

  // 终端右键「发送到 AI 对话」：取选中内容填入对话面板输入框
  const handleSendToChat = useCallback(() => {
    const term = terminalInstances.current[contextMenu.sessionKey]
    const selection = term ? (term.getSelection() || '') : ''
    // 每次都更新（即使为空也覆盖），用时间戳前缀强制触发 useEffect
    setAiChatInitialText(selection ? `解释这段终端输出：\n\n${selection}` : '')
    setAiChatVisible(true)
    hideContextMenu()
  }, [contextMenu.sessionKey, setAiChatVisible, hideContextMenu])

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
      if (unlistenersRef.current[key]) {
        unlistenersRef.current[key]()
        delete unlistenersRef.current[key]
      }
      if (s.shellId) await invoke(s.shellId.startsWith('local-') ? 'close_local_shell' : 'close_shell', { id: s.shellId }).catch(() => {})
      if (terminalInstances.current[key]) {
        disposeTerminal(key)
        delete terminalInstances.current[key]
      }
      delete fitAddons.current[key]
      delete searchAddons.current[key]
      const resizeObserver = resizeObserversRef.current[key]
      if (resizeObserver) {
        resizeObserver.disconnect()
      }
      delete resizeObserversRef.current[key]
      cleanupSessionRef(key)
      initializedRef.current.delete(key)
    }
    closePane(connId, pane.id)
    hideContextMenu()
  }, [contextMenu.sessionKey, connectedConnections, closePane, cleanupSessionRef, hideContextMenu])

  const isContextMenuOnSplitPanel = useCallback(() => {
    const [connId, sessId] = contextMenu.sessionKey.split('_')
    const conn = connectedConnections.find(c => c.connectionId === connId)
    if (!conn || !hasSplitChildren(conn.rootPane)) return false
    const pane = findPaneBySessionId(conn.rootPane, sessId)
    return pane !== null && hasSplitChildren(conn.rootPane)
  }, [contextMenu.sessionKey, connectedConnections])

  // 驾驶舱：Alt+←/→ 在全部会话窗口间轮换聚焦
  const cycleCockpitFocus = useCallback((dir: 1 | -1) => {
    const st = useTerminalStore.getState()
    const all = st.connectedConnections.flatMap(c =>
      getAllSessions(c.rootPane).map(sess => ({ key: `${c.connectionId}_${sess.id}`, connId: c.connectionId, sessId: sess.id }))
    )
    if (all.length === 0) return
    const current = all.findIndex(x => x.key === st.cockpitFocusKey)
    const next = all[(current + dir + all.length) % all.length]
    st.setCockpitFocusKey(next.key)
    st.setActiveSession(next.connId, next.sessId)
    terminalInstances.current[next.key]?.focus()
  }, [terminalInstances])

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (matchShortcut(e, shortcutSettings.search)) {
        e.preventDefault()
        // 这里是 window 的 capture 监听，先于 xterm 的 textarea 执行：
        // 截住事件，xterm 就不会把搜索键（Windows/Linux 上的 Ctrl+F → \x06）当成控制字符发给 shell。
        // 驾驶舱的搜索由 CockpitLayout 按焦点窗口处理（避免两边对同一状态各 toggle 一次），
        // 它自己的 capture 监听会截住事件，这里在驾驶舱模式下直接返回。
        e.stopPropagation()
        if (cockpitMode) return
        const activeConn = connectedConnections.find(c => c.connectionId === activeConnectionId)
        const activeSess = activeConn ? getActiveSessionInPane(activeConn.rootPane) : null
        if (activeSess) {
          const key = `${activeSess.connectionId}_${activeSess.id}`
          const term = terminalInstances.current[key]
          if (term && term.hasSelection()) {
            setSearchText(term.getSelection())
          }
          setActiveSearchSessionKey(prev => prev === key ? null : key)
        }
        return
      }
      
      if (matchShortcut(e, shortcutSettings.splitHorizontal)) {
        e.preventDefault()
        const activeConn = connectedConnections.find(c => c.connectionId === activeConnectionId)
        if (activeConn) {
          const activeSess = getActiveSessionInPane(activeConn.rootPane)
          const pane = findPaneBySessionId(activeConn.rootPane, activeSess?.id || '')
          if (activeSess && pane) {
            invoke<string>('get_shell', { id: activeConn.connectionId }).then(newShellId => {
              const newPaneId = Date.now().toString()
              splitPane(activeConn.connectionId, pane.id, 'horizontal', newPaneId, newShellId)
            }).catch(err => {
              message.error(`分屏失败: ${err}`)
            })
          }
        }
        return
      }
      
      if (matchShortcut(e, shortcutSettings.splitVertical)) {
        e.preventDefault()
        const activeConn = connectedConnections.find(c => c.connectionId === activeConnectionId)
        if (activeConn) {
          const activeSess = getActiveSessionInPane(activeConn.rootPane)
          const pane = findPaneBySessionId(activeConn.rootPane, activeSess?.id || '')
          if (activeSess && pane) {
            invoke<string>('get_shell', { id: activeConn.connectionId }).then(newShellId => {
              const newPaneId = Date.now().toString()
              splitPane(activeConn.connectionId, pane.id, 'vertical', newPaneId, newShellId)
            }).catch(err => {
              message.error(`分屏失败: ${err}`)
            })
          }
        }
        return
      }
      
      if (matchShortcut(e, shortcutSettings.newSession)) {
        e.preventDefault()
        const activeConn = connectedConnections.find(c => c.connectionId === activeConnectionId)
        if (activeConn) {
          const activeSess = getActiveSessionInPane(activeConn.rootPane)
          const pane = findPaneBySessionId(activeConn.rootPane, activeSess?.id || '')
          if (pane) {
            invoke<string>('get_shell', { id: activeConn.connectionId }).then(newShellId => {
              addSessionToPane(activeConn.connectionId, pane.id, newShellId)
            }).catch(err => {
              message.error(`新建会话失败: ${err}`)
            })
          }
        }
        return
      }
      
      if (matchShortcut(e, shortcutSettings.closeSession)) {
        e.preventDefault()
        const activeConn = connectedConnections.find(c => c.connectionId === activeConnectionId)
        if (activeConn) {
          const activeSess = getActiveSessionInPane(activeConn.rootPane)
          if (activeSess) {
            const pane = findPaneBySessionId(activeConn.rootPane, activeSess.id)
            void handleCloseSession(activeConn.connectionId, activeSess.id, pane?.id)
          }
        }
        return
      }
      
if (matchShortcut(e, shortcutSettings.nextSession)) {
        e.preventDefault()
        // 驾驶舱：Alt+→ 在全部浮动窗口间轮换聚焦
        if (cockpitMode) {
          cycleCockpitFocus(1)
          return
        }
        const activeConn = connectedConnections.find(c => c.connectionId === activeConnectionId)
        if (activeConn) {
          const activeSess = getActiveSessionInPane(activeConn.rootPane)
          const pane = findPaneBySessionId(activeConn.rootPane, activeSess?.id || '')
          if (pane && pane.sessions.length > 1) {
            const currentIndex = pane.sessions.findIndex(s => s.id === activeSess?.id)
            const nextIndex = (currentIndex + 1) % pane.sessions.length
            setActiveSessionInPane(activeConn.connectionId, pane.id, pane.sessions[nextIndex].id)
          }
        }
        return
      }
      
      if (matchShortcut(e, shortcutSettings.prevSession)) {
        e.preventDefault()
        if (cockpitMode) {
          cycleCockpitFocus(-1)
          return
        }
        const activeConn = connectedConnections.find(c => c.connectionId === activeConnectionId)
        if (activeConn) {
          const activeSess = getActiveSessionInPane(activeConn.rootPane)
          const pane = findPaneBySessionId(activeConn.rootPane, activeSess?.id || '')
          if (pane && pane.sessions.length > 1) {
            const currentIndex = pane.sessions.findIndex(s => s.id === activeSess?.id)
            const prevIndex = (currentIndex - 1 + pane.sessions.length) % pane.sessions.length
            setActiveSessionInPane(activeConn.connectionId, pane.id, pane.sessions[prevIndex].id)
          }
        }
        return
      }
      
      if (matchShortcut(e, shortcutSettings.fullscreen)) {
        e.preventDefault()
        void handleToggleFullscreen()
        return
      }
    }
    window.addEventListener('keydown', handleKeyDown, true)
    return () => window.removeEventListener('keydown', handleKeyDown, true)
  }, [activeConnectionId, connectedConnections, shortcutSettings, splitPane, addSessionToPane, setActiveSessionInPane, handleCloseSession, handleToggleFullscreen, message, cockpitMode, cycleCockpitFocus])

  const handleQuickConnect = useCallback(async (conn: Connection) => {
    const isConnected = connectedConnections.some(c => c.connectionId === conn.id)
    if (isConnected) {
      setActiveConnection(conn.id)
      return
    }

    message.info(`正在连接 ${conn.name}...`)

    try {
      await connectSsh(conn.id, toSSHConnection(conn))

      const shellId = await invoke<string>('get_shell', { id: conn.id })
      addConnection(conn, shellId)
      await recordConnectionHistory(conn.id)
      await refreshRecentConnections()
      message.success(`已连接到 ${conn.name}`)
    } catch (error) {
      if (!(error instanceof HostKeyDeclinedError)) message.error(`连接失败: ${error}`)
    }
  }, [connectedConnections, addConnection, setActiveConnection, message, refreshRecentConnections])

  useEffect(() => {
    if (singleConnectionMode && connectedConnections.length === 0) {
      void getCurrentWindow().close()
    }
  }, [singleConnectionMode, connectedConnections.length])

  const handleSessionDragStart = useCallback((sessionId: string, connectionId: string, title: string) => {
    if (dragTimerRef.current) clearTimeout(dragTimerRef.current)
    dragTimerRef.current = setTimeout(() => {
      document.body.style.userSelect = 'none'
      dragStartRef.current = { sessionId, connectionId, title }
      draggedSessionRef.current = { sessionId, connectionId, title }
      setDraggedSession({ sessionId, connectionId, title })
    }, 800)
  }, [])

  const handleCloseSplitPane = useCallback(async (connectionId: string, paneId: string, paneSessions: { id: string; shellId?: string }[]) => {
    for (const s of paneSessions) {
      const key = `${connectionId}_${s.id}`
      if (unlistenersRef.current[key]) {
        unlistenersRef.current[key]()
        delete unlistenersRef.current[key]
      }
      if (s.shellId) await invoke(s.shellId.startsWith('local-') ? 'close_local_shell' : 'close_shell', { id: s.shellId }).catch(() => {})
      if (terminalInstances.current[key]) {
        disposeTerminal(key)
        delete terminalInstances.current[key]
      }
      delete fitAddons.current[key]
      delete searchAddons.current[key]
      const resizeObserver = resizeObserversRef.current[key]
      if (resizeObserver) {
        resizeObserver.disconnect()
      }
      delete resizeObserversRef.current[key]
      cleanupSessionRef(key)
      initializedRef.current.delete(key)
    }
    closePane(connectionId, paneId)
  }, [closePane, cleanupSessionRef])

  const renderSplitPane = (
    pane: SplitPane,
    connectionId: string
  ): React.ReactNode => {
    if (pane.children && pane.children.length > 0) {
      const layout = pane.sizes || pane.children.map(() => 100 / pane.children!.length)
      const isHorizontal = pane.splitDirection !== 'vertical'
      return (
        <Group
          key={pane.id}
          orientation={pane.splitDirection === 'vertical' ? 'vertical' : 'horizontal'}
          style={{ height: '100%', width: '100%' }}
        >
          {pane.children.flatMap((child, index) => {
            const elements: React.ReactNode[] = []
            if (index > 0) {
              elements.push(
                <Separator
                  key={`sep-${child.id}`}
                  style={{
                    background: 'var(--color-border)',
                    width: isHorizontal ? 1 : undefined,
                    height: isHorizontal ? undefined : 1,
                  }}
                />
              )
            }
            elements.push(
              <Panel key={child.id} defaultSize={layout[index]} minSize={20} onResize={() => {
                requestAnimationFrame(() => {
                  Object.values(fitAddons.current).forEach(fitQuietly)
                })
              }}>
                {renderSplitPane(child, connectionId)}
              </Panel>
            )
            return elements
          })}
        </Group>
      )
    }

    const conn = connectedConnections.find(c => c.connectionId === connectionId)

    return (
      <LeafPane
        pane={pane}
        connectionId={connectionId}
        connection={conn}
        currentThemeColors={currentThemeColors}
        activeSearchSessionKey={activeSearchSessionKey}
        searchText={searchText}
        searchMode={searchMode}
        searchResult={searchResult}
        dropTarget={dropTarget?.connectionId === connectionId ? dropTarget : null}
        terminalRefs={terminalRefs}
        ghostTextElementsRef={ghostTextElementsRef}
        paneRefs={paneRefs}
        searchAddons={searchAddons}
        terminalInstances={terminalInstances}
        onCloseSession={handleCloseSession}
        onReconnect={handleReconnect}
        onContextMenu={openContextMenu}
        onSetActiveSearchSessionKey={setActiveSearchSessionKey}
        onSetSearchText={setSearchText}
        onSetSearchMode={setSearchMode}
        onSessionDragStart={handleSessionDragStart}
        onCloseSplitPane={handleCloseSplitPane}
        onSessionTabContextMenu={handleSessionTabContextMenu}
      />
    )
  }

  // 右键菜单条目：连接 scope 提供 分屏/关闭类操作，会话 scope 提供 关闭类操作
  const tabMenuItems: TabMenuEntry[] = useMemo(() => {
    if (!tabMenu.visible) return []

    if (tabMenu.scope === 'connection') {
      const idx = connectedConnections.findIndex(c => c.connectionId === tabMenu.connectionId)
      if (idx === -1) return []

      const splitEntries: TabMenuEntry[] = connectionSplitActive
        ? [
            { key: 'split-remove', label: '从分屏移除', icon: <MinusCircleOutlined />, onClick: () => removeConnectionFromSplitView(tabMenu.connectionId) },
            { key: 'split-exit', label: '退出连接分屏', icon: <ShrinkOutlined />, onClick: () => clearConnectionSplitView() },
          ]
        : [
            { key: 'split-h', label: '分屏显示（左右）', icon: <BorderHorizontalOutlined />, onClick: () => addConnectionToSplitView(tabMenu.connectionId, 'horizontal') },
            { key: 'split-v', label: '分屏显示（上下）', icon: <BorderVerticleOutlined />, onClick: () => addConnectionToSplitView(tabMenu.connectionId, 'vertical') },
          ]

      return [
        { key: 'close', label: '关闭', icon: <CloseOutlined />, onClick: () => handleCloseConnection(tabMenu.connectionId) },
        { separator: true },
        ...splitEntries,
        { separator: true },
        { key: 'close-left', label: '关闭左侧连接', icon: <LeftOutlined />, disabled: idx === 0, onClick: () => handleCloseConnections(connectedConnections.slice(0, idx).map(c => c.connectionId)) },
        { key: 'close-right', label: '关闭右侧连接', icon: <RightOutlined />, disabled: idx === connectedConnections.length - 1, onClick: () => handleCloseConnections(connectedConnections.slice(idx + 1).map(c => c.connectionId)) },
        { key: 'close-others', label: '关闭其他连接', icon: <CloseCircleOutlined />, disabled: connectedConnections.length <= 1, onClick: () => handleCloseConnections(connectedConnections.filter(c => c.connectionId !== tabMenu.connectionId).map(c => c.connectionId)) },
        { key: 'close-all', label: '关闭所有连接', icon: <CloseCircleOutlined />, danger: true, disabled: connectedConnections.length === 0, onClick: () => handleCloseConnections(connectedConnections.map(c => c.connectionId)) },
      ]
    }

    // session scope：作用于右键的会话所在面板
    const conn = connectedConnections.find(c => c.connectionId === tabMenu.connectionId)
    if (!conn || !tabMenu.paneId || !tabMenu.sessionId) return []
    const pane = findPaneBySessionId(conn.rootPane, tabMenu.sessionId)
    if (!pane || pane.id !== tabMenu.paneId) return []
    const sIdx = pane.sessions.findIndex(s => s.id === tabMenu.sessionId)
    if (sIdx === -1) return []
    const ids = pane.sessions.map(s => s.id)

    return [
      { key: 'close', label: '关闭', icon: <CloseOutlined />, onClick: () => handleCloseSession(tabMenu.connectionId, tabMenu.sessionId!, tabMenu.paneId) },
      { separator: true },
      { key: 'close-left', label: '关闭左侧会话', icon: <LeftOutlined />, disabled: sIdx === 0, onClick: () => handleCloseSessions(tabMenu.connectionId, tabMenu.paneId!, ids.slice(0, sIdx)) },
      { key: 'close-right', label: '关闭右侧会话', icon: <RightOutlined />, disabled: sIdx === ids.length - 1, onClick: () => handleCloseSessions(tabMenu.connectionId, tabMenu.paneId!, ids.slice(sIdx + 1)) },
      { key: 'close-others', label: '关闭其他会话', icon: <CloseCircleOutlined />, disabled: ids.length <= 1, onClick: () => handleCloseSessions(tabMenu.connectionId, tabMenu.paneId!, ids.filter(id => id !== tabMenu.sessionId)) },
      { key: 'close-all', label: '关闭所有会话', icon: <CloseCircleOutlined />, danger: true, onClick: () => handleCloseSessions(tabMenu.connectionId, tabMenu.paneId!, ids) },
    ]
  }, [tabMenu, connectedConnections, connectionSplitActive, removeConnectionFromSplitView, clearConnectionSplitView, addConnectionToSplitView, handleCloseConnection, handleCloseConnections, handleCloseSession, handleCloseSessions])

  const connectionItems = useMemo(() => connectedConnections.map(conn => {
    const customName = conn.connection.name?.trim()
    const hostLabel = `${conn.connection.username}@${conn.connection.host}`
    // 显示自定义连接名（区分同一用户下的多台主机），没有名字时退回 user@host
    const tabLabel = customName || hostLabel
    const fullTitle = `${customName ? `${customName} · ` : ''}${hostLabel}:${conn.connection.port}`
    return {
      key: conn.connectionId,
      label: (
        <SortableTab
          id={conn.connectionId}
          connectionName={conn.connection.name}
          tooltip={fullTitle}
          onContextMenu={handleConnectionTabContextMenu}
          label={
            <span className={getGroupClass(conn.connection.group)} style={{ color: conn.disconnected ? 'var(--color-error)' : 'var(--group-accent-color, var(--color-text))', fontWeight: 500, display: 'inline-flex', alignItems: 'center', gap: 6, padding: '2px 2px' }}>
              {conn.disconnected && <DisconnectOutlined style={{ fontSize: 10, flexShrink: 0 }} />}
              {conn.initializing && <Spin size="small" style={{ fontSize: 10, flexShrink: 0 }} />}
              <ConnectionDot color={conn.connection.color} size={8} />
              <span title={fullTitle} style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: 160 }}>{tabLabel}</span>
              {conn.reconnecting && <span style={{ fontSize: 10, opacity: 0.7, flexShrink: 0 }}>重连中...</span>}
              <ConnectionUnreadBadge connectionId={conn.connectionId} />
              <button
                type="button"
                className="connection-tab-close"
                aria-label={`关闭连接 ${customName || hostLabel}`}
                title="关闭连接"
                style={{ marginLeft: 4, fontSize: 10, opacity: 0.5, transition: 'opacity 0.2s', flexShrink: 0, cursor: 'pointer', background: 'transparent', border: 'none', padding: 0, color: 'inherit', display: 'inline-flex', alignItems: 'center', lineHeight: 1 }}
                onPointerDown={e => e.stopPropagation()}
                onClick={e => { e.stopPropagation(); void handleCloseConnection(conn.connectionId) }}
              >
                <CloseOutlined />
              </button>
            </span>
          }
        />
      ),
      children: <div />,
    }
  }), [connectedConnections, handleCloseConnection, handleConnectionTabContextMenu])

  /**
   * 把连接迁出为独立窗口（经典拖拽 / 驾驶舱按钮、命令面板共用）：
   * 序列化会话 → 清理本窗口终端状态 → 断开 SSH → 创建新窗口
   */
  const handleDetachConnectionToNewWindow = useCallback(async (connectionId: string) => {
    const conn = useTerminalStore.getState().connectedConnections.find(c => c.connectionId === connectionId)
    if (!conn) return
    try {
      const sessions = getAllSessions(conn.rootPane)
      const sessionsWithShell = sessions.filter(s => s.shellId)

      if (sessionsWithShell.length === 0) {
        message.warning('该连接没有活动的终端会话')
        return
      }
      const connectionData = JSON.stringify({
        connectionId: connectionId,
        connection: conn.connection,
        sessions: sessionsWithShell.map(s => ({ id: s.id, title: s.title })),
        rootPane: conn.rootPane,
      })

      for (const s of sessions) {
        const key = `${connectionId}_${s.id}`
        if (unlistenersRef.current[key]) {
          unlistenersRef.current[key]()
          delete unlistenersRef.current[key]
        }
        if (terminalInstances.current[key]) {
          disposeTerminal(key)
          delete terminalInstances.current[key]
        }
        delete fitAddons.current[key]
        delete searchAddons.current[key]
        const resizeObserver = resizeObserversRef.current[key]
        if (resizeObserver) {
          resizeObserver.disconnect()
        }
        delete resizeObserversRef.current[key]
        delete commandTrackersRef.current[key]
        delete xtermDomRefs.current[key]
        delete writeQueueRef.current[key]
        delete writeDrainingRef.current[key]
        delete ghostEnginesRef.current[key]
        const ghostRafId = ghostRafIdRef.current[key]
        if (ghostRafId !== null && ghostRafId !== undefined) {
          cancelAnimationFrame(ghostRafId)
        }
        delete ghostRafIdRef.current[key]
        initializedRef.current.delete(key)
        if (s.shellId) {
          await invoke('close_shell', { id: s.shellId }).catch(() => {})
        }
      }

      await invoke('disconnect_ssh', { id: connectionId }).catch(() => {})
      disconnectHandledRef.current.delete(connectionId)
      removeConnectionFromStore(connectionId)

      await new Promise(resolve => setTimeout(resolve, 500))

      await invoke<string>('create_terminal_window', {
        connectionId: connectionId,
        connectionName: conn.connection.name,
        username: conn.connection.username,
        host: conn.connection.host,
        connectionData: connectionData,
      })

      message.success('已在新窗口中打开')
    } catch (err) {
      message.error(`创建新窗口失败: ${err}`)
    }
  }, [removeConnectionFromStore, message])

  const handleConnectionDragStart = (event: DragStartEvent) => {
    connectionDragIdRef.current = String(event.active.id)
    setIsConnectionDragging(true)
    setIsDragToNewWindow(false)
  }

  const handleConnectionDragEnd = async (event: DragEndEvent) => {
    const { active, over } = event
    const connectionId = connectionDragIdRef.current
    
    setIsConnectionDragging(false)
    connectionDragIdRef.current = null
    
    if (isDragToNewWindow && connectionId) {
      await handleDetachConnectionToNewWindow(connectionId)
      setIsDragToNewWindow(false)
      return
    }
    
    if (over && active.id !== over.id) {
      const oldIndex = connectedConnections.findIndex(c => c.connectionId === active.id)
      const newIndex = connectedConnections.findIndex(c => c.connectionId === over.id)
      if (oldIndex !== -1 && newIndex !== -1) {
        reorderConnections(oldIndex, newIndex)
      }
    }
    
    setIsDragToNewWindow(false)
  }

  // 切换连接时清理不再渲染连接的 ResizeObserver，避免内存泄漏
  // （连接分屏中的连接即使非活动也在渲染，需保留 observer）
  useEffect(() => {
    const renderedIds = new Set<string>()
    if (cockpitMode) {
      connectedConnectionsRef.current.forEach(c => renderedIds.add(c.connectionId))
    }
    if (activeConnectionId) renderedIds.add(activeConnectionId)
    connectionSplitIds.forEach(id => renderedIds.add(id))

    Object.keys(resizeObserversRef.current).forEach(key => {
      const [connId] = key.split('_')
      if (!renderedIds.has(connId)) {
        const observer = resizeObserversRef.current[key]
        if (observer) {
          observer.disconnect()
          delete resizeObserversRef.current[key]
        }
      }
    })
  }, [activeConnectionId, connectionSplitIds, cockpitMode])

  const historyModalData = useMemo(() => {
    if (!historyModalKey) return []
    const [connId] = historyModalKey.split('_')
    const cache = historyCaches.get(connId) || []
    const filtered = historySearchText
      ? cache.filter(c => c.text.toLowerCase().includes(historySearchText.toLowerCase()))
      : cache
    return filtered.slice(0, 50)
  }, [historyModalKey, historyCaches, historySearchText])


  // ===== 驾驶舱布局 =====
  // 驾驶舱下新发起的连接：连接后聚焦新会话窗口
  const handleCockpitHostClick = useCallback(async (conn: Connection) => {
    const isConnected = connectedConnections.some(c => c.connectionId === conn.id)
    if (isConnected) {
      setActiveConnection(conn.id)
      return
    }
    message.info(`正在连接 ${conn.name}...`)
    try {
      await connectSsh(conn.id, toSSHConnection(conn))
      const shellId = await invoke<string>('get_shell', { id: conn.id })
      const sessionId = addConnection(conn, shellId)
      useTerminalStore.getState().setCockpitFocusKey(`${conn.id}_${sessionId}`)
      await recordConnectionHistory(conn.id)
      await refreshRecentConnections()
      message.success(`已连接到 ${conn.name}`)
    } catch (error) {
      if (!(error instanceof HostKeyDeclinedError)) message.error(`连接失败: ${error}`)
    }
  }, [connectedConnections, addConnection, setActiveConnection, message, refreshRecentConnections])

  // 驾驶舱下为已有连接新开会话（= 新浮动窗口）
  const handleCockpitNewSession = useCallback(async (connectionId: string) => {
    try {
      const shellId = await invoke<string>('get_shell', { id: connectionId })
      const sessionId = addSession(connectionId, shellId)
      if (sessionId) {
        useTerminalStore.getState().setCockpitFocusKey(`${connectionId}_${sessionId}`)
        setActiveSession(connectionId, sessionId)
      }
    } catch (err) {
      message.error(`创建会话失败: ${err}`)
    }
  }, [addSession, setActiveSession, message])

  // 驾驶舱工具抽屉面板：复用经典布局的面板组件，仅换宿主
  const cockpitDrawerPanels = useMemo<Partial<Record<CockpitDrawerTab, React.ReactNode>>>(() => {
    const hint = (text: string) => (
      <div style={{ padding: 16, color: 'var(--ck-t3, #5E6577)', fontSize: 12 }}>{text}</div>
    )
    const insertCb = (cmd: string) => {
      const conn = useTerminalStore.getState().connectedConnections.find(c => c.connectionId === activeConnectionId)
      if (!conn || !activeConnectionId) return
      const activeSess = getActiveSessionInPane(conn.rootPane)
      if (!activeSess) return
      const key = `${activeConnectionId}_${activeSess.id}`
      enqueueWrite(key, cmd)
      noteExternalWrite(key, cmd)
    }
    const runCb = (cmd: string) => insertCb(cmd + '\r')
    return {
      monitor: (
        <Suspense fallback={null}>
          <MonitorPanel visible connectionId={activeConnectionId || ''} onClose={() => setCockpitDrawer(d => ({ ...d, open: false }))} />
        </Suspense>
      ),
      files: activeConnectionId ? (
        <Suspense fallback={null}>
          <FileManagerPanel connectionId={activeConnectionId} visible hideCloseButton onClose={() => setCockpitDrawer(d => ({ ...d, open: false }))} />
        </Suspense>
      ) : hint(`没有活动连接，先用 ${paletteShortcutLabel()} 或连接管理连接主机`),
      docker: activeConnectionId ? (
        <Suspense fallback={null}>
          <DockerPanel
            connectionId={activeConnectionId}
            onClose={() => setCockpitDrawer(d => ({ ...d, open: false }))}
            onRunCommand={runCb}
            onSendToAi={aiEnabled ? (text) => {
              setAiChatInitialText(text)
              setCockpitDrawer({ open: true, tab: 'ai' })
            } : undefined}
          />
        </Suspense>
      ) : hint(`没有活动连接，先用 ${paletteShortcutLabel()} 或连接管理连接主机`),
      ports: !activeConnectionId
        ? hint(`没有活动连接，先用 ${paletteShortcutLabel()} 或连接管理连接主机`)
        : portForwardEnabled ? (
          <Suspense fallback={null}>
            <PortForwardPanel connectionId={activeConnectionId} onClose={() => setCockpitDrawer(d => ({ ...d, open: false }))} />
          </Suspense>
        ) : hint('端口转发当前不可用'),
      ai: aiEnabled ? (
        <Suspense fallback={null}>
          <AiChatPanel
            connectionId={activeConnectionId}
            onClose={() => setCockpitDrawer(d => ({ ...d, open: false }))}
            initialText={aiChatInitialText}
            onInsertCommand={insertCb}
            onRunCommand={runCb}
            getTerminalContext={() => {
              const conn = useTerminalStore.getState().connectedConnections.find(c => c.connectionId === activeConnectionId)
              if (!conn || !activeConnectionId) return null
              const activeSess = getActiveSessionInPane(conn.rootPane)
              if (!activeSess) return null
              const key = `${activeConnectionId}_${activeSess.id}`
              const term = terminalInstances.current[key]
              if (!term) return null
              const N = 200
              const buf = term.buffer.active
              const start = Math.max(0, buf.length - N)
              const lines: string[] = []
              for (let i = start; i < buf.length; i++) {
                lines.push(buf.getLine(i)?.translateToString(true) || '')
              }
              const recentOutput = lines.join('\n')
              const selection = term.getSelection() || ''
              const cwd = useTerminalStore.getState().currentPaths[activeConnectionId]
              const ctx: TerminalContext = {}
              if (selection.trim()) ctx.selection = selection
              const totalSize = recentOutput.length + selection.length
              if (totalSize < 8000 && recentOutput.trim()) ctx.recentOutput = recentOutput
              if (cwd) ctx.cwd = cwd
              return ctx
            }}
          />
        </Suspense>
      ) : hint('AI 助手当前不可用'),
    }
  }, [activeConnectionId, aiEnabled, portForwardEnabled, aiChatInitialText, enqueueWrite, noteExternalWrite])

  // 两布局共享的浮层：终端右键菜单 / AI 弹窗 / 历史命令 / 快捷键帮助
  const sharedOverlays = (
    <>
      {contextMenu.visible && createPortal(
        <div
          id="terminal-context-menu"
          role="menu"
          aria-label="终端右键菜单"
          style={{
            position: 'fixed',
            left: contextMenu.x,
            top: contextMenu.y,
            zIndex: 1000,
            background: 'var(--color-bg-elevated)',
            borderRadius: 4,
            boxShadow: 'var(--shadow-lg)',
            overflow: 'hidden',
            minWidth: 120,
            fontSize: 13,
          }}
          onClick={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.preventDefault()}
        >
          <TerminalContextMenuItem onClick={handleCopy}><CopyOutlined /> 复制</TerminalContextMenuItem>
          <TerminalContextMenuItem onClick={handlePaste}><SnippetsOutlined /> 粘贴</TerminalContextMenuItem>
          <TerminalContextMenuItem onClick={handleSelectAll}><CheckCircleOutlined /> 全选</TerminalContextMenuItem>
          <TerminalContextMenuItem onClick={handleFindFromContextMenu}><SearchOutlined /> 查找</TerminalContextMenuItem>
          <TerminalContextMenuItem onClick={handleFormatSelection}><CodeOutlined /> 格式化查看</TerminalContextMenuItem>
          {aiEnabled && (
            <TerminalContextMenuItem onClick={handleAiAnalyze}>
              <BulbOutlined /> AI 分析{contextMenuHasSelection ? '选中内容' : ''}
            </TerminalContextMenuItem>
          )}
          {aiEnabled && (
            <TerminalContextMenuItem onClick={handleSendToChat}><MessageOutlined /> 发送到 AI 对话</TerminalContextMenuItem>
          )}
          <div role="separator" style={{ height: 1, background: 'var(--color-border)', margin: '3px 0' }} />
          {cockpitMode ? (
            <>
              <TerminalContextMenuItem
                onClick={() => {
                  const [connId] = contextMenu.sessionKey.split('_')
                  void handleCockpitNewSession(connId)
                  hideContextMenu()
                }}
              >
                <PlusOutlined /> 新建会话窗口
              </TerminalContextMenuItem>
              <TerminalContextMenuItem
                onClick={() => {
                  const [connId] = contextMenu.sessionKey.split('_')
                  void handleDetachConnectionToNewWindow(connId)
                  hideContextMenu()
                }}
              >
                <ExportOutlined /> 在新窗口打开（迁移全部会话）
              </TerminalContextMenuItem>
            </>
          ) : isContextMenuOnSplitPanel() ? (
            <TerminalContextMenuItem onClick={handleCloseSplitFromContextMenu}><CloseOutlined /> 关闭分屏</TerminalContextMenuItem>
          ) : (
            <>
              <TerminalContextMenuItem onClick={handleSplitHorizontalFromContextMenu}><BorderHorizontalOutlined /> 水平分屏</TerminalContextMenuItem>
              <TerminalContextMenuItem onClick={handleSplitVerticalFromContextMenu}><BorderVerticleOutlined /> 垂直分屏</TerminalContextMenuItem>
            </>
          )}
        </div>,
        document.body
      )}

      {aiModalVisible && (
        <Suspense fallback={null}>
        <AiAssistantModal
          visible={aiModalVisible}
          initialText={aiInitialText}
          onClose={() => setAiModalVisible(false)}
          onInsertCommand={(cmd) => {
            const conn = connectedConnections.find(c => c.connectionId === activeConnectionId)
            if (!conn || !activeConnectionId) return
            const activeSess = getActiveSessionInPane(conn.rootPane)
            if (!activeSess) return
            const key = `${activeConnectionId}_${activeSess.id}`
            enqueueWrite(key, cmd)
            noteExternalWrite(key, cmd)
          }}
        />
        </Suspense>
      )}

      {historyModalVisible && historyModalKey && (
        <Modal
          open={true}
          onCancel={hideHistoryModal}
          footer={null}
          mask={false}
          title={
            <span>
              <HistoryOutlined style={{ marginRight: 8 }} />
              历史命令
              <Popconfirm
                title="确定清空历史命令？"
                description="此操作不可撤销"
                onConfirm={() => {
                  const [connId] = historyModalKey.split('_')
                  clearConnectionHistory(connId)
                  message.success('已清空历史命令')
                }}
                okText="确定"
                cancelText="取消"
              >
                <Button 
                  type="link" 
                  size="small" 
                  danger
                  style={{ marginLeft: 12 }}
                >
                  清空
                </Button>
              </Popconfirm>
            </span>
          }
          width={500}
          centered
        >
          <Input
            id="history-search-input"
            placeholder="搜索..."
            value={historySearchText}
            onChange={(e) => {
              setHistorySearchText(e.target.value)
              setHistorySelectedIndex(0)
            }}
            prefix={<SearchOutlined />}
            allowClear
            style={{ marginBottom: 12 }}
          />
          <List
            size="small"
            dataSource={historyModalData}
            style={{ maxHeight: 250, overflow: 'auto' }}
            renderItem={(item: { text: string; count: number }, index: number) => (
<List.Item
                  onClick={() => selectHistoryCommand(item.text)}
                  onMouseEnter={() => setHistorySelectedIndex(index)}
                  style={{
                    cursor: 'pointer',
                    background: index === historySelectedIndex ? 'var(--color-primary)' : 'transparent',
                    borderRadius: 4,
                    padding: '8px 12px',
                  }}
                >
                  <span style={{
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    color: index === historySelectedIndex ? 'var(--color-text-inverse)' : 'var(--color-text)',
                    flex: 1,
                  }}>
                    {item.text}
                  </span>
                </List.Item>
            )}
          />
        </Modal>
      )}

      <ShortcutHelpModal
        visible={shortcutHelpVisible}
        onClose={() => setShortcutHelpVisible(false)}
      />

      {formatViewerText !== null && (
        <Suspense fallback={null}>
          <FormatViewerModal
            visible={true}
            rawText={formatViewerText}
            onClose={() => setFormatViewerText(null)}
            onSendToAi={aiEnabled ? (text) => openAiChatWith(`请分析以下日志/数据并给出原因与修复建议：\n\n${text}`) : undefined}
          />
        </Suspense>
      )}
    </>
  )

  if (cockpitMode) {
    return (
      <div style={{ height: '100%', position: 'relative', overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
        <CockpitLayout
          connectedConnections={connectedConnections}
          allConnections={allConnections}
          currentPaths={currentPaths}
          currentThemeColors={currentThemeColors}
          fontFamily={terminalSettings.fontFamily}
          fontWeight={terminalSettings.fontWeight}
          letterSpacing={terminalSettings.letterSpacing}
          fontSize={cockpitFontSize}
          broadcastEnabled={broadcastEnabled}
          terminalRefs={terminalRefs}
          ghostTextElementsRef={ghostTextElementsRef}
          terminalInstances={terminalInstances}
          searchAddons={searchAddons}
          searchResult={searchResult}
          drawer={cockpitDrawer}
          onDrawerChange={setCockpitDrawer}
          enqueueWrite={enqueueWrite}
          onSessionContextMenu={openContextMenu}
          onCloseSession={(connId, sessId) => {
            // 会话可能位于经典布局分屏产生的嵌套 pane 里，找到所属 pane 再关
            const conn = useTerminalStore.getState().connectedConnections.find(c => c.connectionId === connId)
            const pane = conn ? findPaneBySessionId(conn.rootPane, sessId) : null
            void handleCloseSession(connId, sessId, pane?.id)
          }}
          onReconnect={handleReconnect}
          onHostClick={handleCockpitHostClick}
          onNewSession={handleCockpitNewSession}
          onDetachToNewWindow={handleDetachConnectionToNewWindow}
          activeSearchSessionKey={activeSearchSessionKey}
          setActiveSearchSessionKey={setActiveSearchSessionKey}
          searchText={searchText}
          setSearchText={setSearchText}
          searchMode={searchMode}
          setSearchMode={setSearchMode}
          drawerPanels={cockpitDrawerPanels}
        />
        {sharedOverlays}
      </div>
    )
  }

  return connectedConnections.length === 0 ? (
    singleConnectionMode ? null : (
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', height: '100%', background: 'var(--color-bg-container)', gap: 16 }}>
        <p style={{ color: 'var(--color-text-tertiary)', fontSize: 16 }}>没有活动的会话</p>
        {recentConnections.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxWidth: 400, width: '100%' }}>
            <p style={{ color: 'var(--color-text-quaternary)', fontSize: 12, marginBottom: 4 }}>最近连接</p>
            {recentConnections.map(conn => (
              <Button
                key={conn.id}
                type="text"
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  background: 'var(--color-bg-elevated)',
                  padding: '8px 12px',
                  borderRadius: 6,
                  width: '100%',
                }}
                onClick={() => handleQuickConnect(conn)}
              >
                <span className={getGroupClass(conn.group)} style={{ color: 'var(--group-accent-color, var(--color-text))' }}>
                  {conn.name}
                </span>
                <span style={{ color: 'var(--color-text-tertiary)', fontSize: 12 }}>
                  {conn.username}@{conn.host}
                </span>
              </Button>
            ))}
          </div>
        )}
        <Button
          type="primary"
          icon={<PlusOutlined />}
          onClick={() => navigate('/connections')}
          style={{ marginTop: 8 }}
        >
          连接管理
        </Button>
      </div>
    )
  ) : (
    <div style={{ height: '100%', position: 'relative', overflow: 'hidden', display: 'flex' }}>
      <div style={{
        flex: 1,
        minWidth: 0,
        height: '100%',
        display: (activeConnectionId && fileManagerVisible[activeConnectionId] && fileManagerDualPane && fileManagerExpanded) ? 'none' : 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
      }}>
        {!singleConnectionMode && (
          <div className="connection-tabs-bar"
            onMouseDown={(e) => {
              if (e.button !== 0) return
              const target = e.target as HTMLElement
              // 标签、按钮、输入框照常交互；落在空白处就拖动窗口
              if (target.closest('button, a, input, textarea, .ant-tabs-tab')) return
              e.preventDefault()
              // 双击最大化，和系统标题栏、顶部拖拽条（data-tauri-drag-region）的行为一致
              if (e.detail === 2) {
                void getCurrentWindow().toggleMaximize()
                return
              }
              void getCurrentWindow().startDragging()
            }}
            style={{
            display: 'flex', 
            alignItems: 'center',
            background: 'var(--color-bg-elevated)',
            padding: '0 8px',
            gap: 8,
          }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <DndContext 
                sensors={sensors} 
                collisionDetection={closestCenter} 
                onDragStart={handleConnectionDragStart}
                onDragEnd={handleConnectionDragEnd}
              >
                <SortableContext items={connectedConnections.map(c => c.connectionId)} strategy={horizontalListSortingStrategy}>
                  <Tabs
                    activeKey={activeConnectionId || undefined}
                    onChange={setActiveConnection}
                    items={connectionItems}
                    style={{ height: 32 }}
                    tabBarStyle={{ margin: 0, padding: '0 4px', background: 'transparent', minHeight: 32 }}
                    size="small"
                    destroyOnHidden={false}
                  />
                </SortableContext>
              </DndContext>
            </div>
            <Tooltip title={isFullscreen ? '退出全屏' : '全屏'}>
              <Button
                type="text"
                size="small"
                aria-label={isFullscreen ? '退出全屏' : '全屏'}
                icon={isFullscreen ? <FullscreenExitOutlined /> : <FullscreenOutlined />}
                onClick={() => handleToggleFullscreen()}
                style={{ color: 'var(--color-text-tertiary)' }}
              />
            </Tooltip>
          </div>
        )}
        <div style={{ flex: 1, overflow: 'hidden' }}>
          {connectionSplitActive && splitConnections.length >= 2 ? (
            <Group
              // key 绑定分屏成员和方向：成员变化时整体重建，保证 Panel 尺寸重新均分
              key={`csplit-${connectionSplitDirection}-${connectionSplitIds.join('|')}`}
              orientation={connectionSplitDirection === 'vertical' ? 'vertical' : 'horizontal'}
              style={{ height: '100%', width: '100%' }}
            >
              {splitConnections.flatMap((conn, index) => {
                const elements: React.ReactNode[] = []
                const isHorizontal = connectionSplitDirection !== 'vertical'
                if (index > 0) {
                  elements.push(
                    <Separator
                      key={`conn-sep-${conn.connectionId}`}
                      style={{
                        background: 'var(--color-border)',
                        width: isHorizontal ? 1 : undefined,
                        height: isHorizontal ? undefined : 1,
                      }}
                    />
                  )
                }
                elements.push(
                  <Panel
                    key={conn.connectionId}
                    defaultSize={100 / splitConnections.length}
                    minSize={20}
                    onResize={() => {
                      requestAnimationFrame(() => {
                        Object.values(fitAddons.current).forEach(fitQuietly)
                      })
                    }}
                  >
                    <div style={{ height: '100%', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
                      <ConnectionPaneHeader
                        connectionName={conn.connection.name}
                        username={conn.connection.username}
                        host={conn.connection.host}
                        isActive={activeConnectionId === conn.connectionId}
                        disconnected={conn.disconnected}
                        reconnecting={conn.reconnecting}
                        onActivate={() => setActiveConnection(conn.connectionId)}
                        onRemoveFromSplit={() => removeConnectionFromSplitView(conn.connectionId)}
                        onCloseConnection={() => handleCloseConnection(conn.connectionId)}
                      />
                      <div style={{ flex: 1, overflow: 'hidden' }}>
                        {renderSplitPane(conn.rootPane, conn.connectionId)}
                      </div>
                    </div>
                  </Panel>
                )
                return elements
              })}
            </Group>
          ) : (
            connectedConnections
              .filter(c => singleConnectionMode || activeConnectionId === c.connectionId)
              .map(conn => (
                <div
                  key={conn.connectionId}
                  style={{ height: '100%', display: 'flex', flexDirection: 'column' }}
                >
                  {renderSplitPane(conn.rootPane, conn.connectionId)}
                </div>
              ))
          )}
        </div>
        <QuickCommandBar
          activeConnectionId={activeConnectionId}
          onSend={(cmd, autoEnter) => {
            const conn = connectedConnections.find(c => c.connectionId === activeConnectionId)
            if (!conn || !activeConnectionId) return
            const activeSess = getActiveSessionInPane(conn.rootPane)
            if (!activeSess) return
            const key = `${activeConnectionId}_${activeSess.id}`
            const payload = autoEnter ? `${cmd}\r` : cmd
            enqueueWrite(key, payload)
            noteExternalWrite(key, payload)
            terminalInstances.current[key]?.focus()
          }}
        />
      </div>

      <div style={{
        width: (() => {
          const anyOpen = monitorVisible || (activeConnectionId && fileManagerVisible[activeConnectionId]) || snippetsVisible || portForwardVisible || aiChatVisible || dockerVisible
          if (!anyOpen) return 0
          // AI 面板用可拖拽宽度，双栏文件管理支持全宽/可拖拽，其他面板固定 360
          if (aiChatVisible && aiEnabled) return aiPanelWidth
          if (activeConnectionId && fileManagerVisible[activeConnectionId] && fileManagerDualPane) {
            return fileManagerExpanded ? '100%' : dualPaneWidth
          }
          return 360
        })(),
        flex: activeConnectionId && fileManagerVisible[activeConnectionId] && fileManagerDualPane && fileManagerExpanded ? 1 : undefined,
        height: '100%',
        flexShrink: 0,
        overflow: 'hidden',
        transition: aiResizing ? 'none' : 'width 0.2s ease',
        borderLeft: (monitorVisible || (activeConnectionId && fileManagerVisible[activeConnectionId]) || snippetsVisible || portForwardVisible || aiChatVisible || dockerVisible) && !fileManagerExpanded
          ? '1px solid var(--hairline-border)'
          : 'none',
        position: 'relative',
      }}>
        {/* AI 面板 / 双栏文件管理面板左侧拖拽手柄 */}
        {((aiChatVisible && aiEnabled) || (activeConnectionId && fileManagerVisible[activeConnectionId] && fileManagerDualPane && !fileManagerExpanded)) && (
          <div
            onMouseDown={aiChatVisible && aiEnabled ? startAiResize : startDualPaneResize}
            style={{
              position: 'absolute',
              left: 0,
              top: 0,
              bottom: 0,
              width: 5,
              cursor: 'col-resize',
              zIndex: 10,
            }}
            className="ai-panel-resizer"
          />
        )}
        {monitorVisible && (
          <Suspense fallback={null}>
            <MonitorPanel visible={monitorVisible} connectionId={activeConnectionId || ''} onClose={() => setMonitorVisible(false)} />
          </Suspense>
        )}
        {activeConnectionId && fileManagerVisible[activeConnectionId] && (
          <Suspense fallback={null}>
            <FileManagerPanel
              connectionId={activeConnectionId}
              visible={true}
              onClose={() => setFileManagerVisible(activeConnectionId, false)}
            />
          </Suspense>
        )}
        {snippetsVisible && snippetsEnabled && (
          <Suspense fallback={null}>
            <SnippetsPanel
            onClose={() => setSnippetsVisible(false)}
            onInsert={(cmd) => {
              // 插入到当前活动终端：拼接活动连接+活动 session 的 key
              const conn = connectedConnections.find(c => c.connectionId === activeConnectionId)
              if (!conn || !activeConnectionId) return
              const activeSess = getActiveSessionInPane(conn.rootPane)
              if (!activeSess) return
              const key = `${activeConnectionId}_${activeSess.id}`
              // 片段里的 {{host}} 之类按当前连接展开；{{cursor}} 之后的内容照常写入，再把光标退回去
              const { before, after } = snippetContextOf(conn.connection)(cmd)
              enqueueWrite(key, before + after)
              if (after) enqueueWrite(key, cursorBackKeys(after))
              noteExternalWrite(key, before + after)
            }}
            onCopy={async (cmd) => {
              const conn = connectedConnections.find(c => c.connectionId === activeConnectionId)
              if (!conn) return
              const { before, after } = snippetContextOf(conn.connection)(cmd)
              await writeText(before + after)
            }}
          />
          </Suspense>
        )}
        {portForwardVisible && portForwardEnabled && activeConnectionId && (
          <Suspense fallback={null}>
            <PortForwardPanel
              connectionId={activeConnectionId}
              onClose={() => setPortForwardVisible(false)}
            />
          </Suspense>
        )}
        {aiChatVisible && aiEnabled && (
          <Suspense fallback={null}>
          <AiChatPanel
            connectionId={activeConnectionId}
            onClose={() => setAiChatVisible(false)}
            initialText={aiChatInitialText}
            onInsertCommand={(cmd) => {
              const conn = connectedConnections.find(c => c.connectionId === activeConnectionId)
              if (!conn || !activeConnectionId) return
              const activeSess = getActiveSessionInPane(conn.rootPane)
              if (!activeSess) return
              const key = `${activeConnectionId}_${activeSess.id}`
              enqueueWrite(key, cmd)
              noteExternalWrite(key, cmd)
            }}
            onRunCommand={(cmd) => {
              const conn = connectedConnections.find(c => c.connectionId === activeConnectionId)
              if (!conn || !activeConnectionId) return
              const activeSess = getActiveSessionInPane(conn.rootPane)
              if (!activeSess) return
              const key = `${activeConnectionId}_${activeSess.id}`
              enqueueWrite(key, cmd + '\r')
              noteExternalWrite(key, cmd + '\r')
            }}
            getTerminalContext={() => {
              const conn = connectedConnections.find(c => c.connectionId === activeConnectionId)
              if (!conn || !activeConnectionId) return null
              const activeSess = getActiveSessionInPane(conn.rootPane)
              if (!activeSess) return null
              const key = `${activeConnectionId}_${activeSess.id}`
              const term = terminalInstances.current[key]
              if (!term) return null
              // 最近 200 行输出
              const N = 200
              const buf = term.buffer.active
              const start = Math.max(0, buf.length - N)
              const lines: string[] = []
              for (let i = start; i < buf.length; i++) {
                lines.push(buf.getLine(i)?.translateToString(true) || '')
              }
              const recentOutput = lines.join('\n')
              const selection = term.getSelection() || ''
              const cwd = useTerminalStore.getState().currentPaths[activeConnectionId]
              // 体积控制：整体过大时只保留选中内容，避免 token 爆炸
              const ctx: TerminalContext = {}
              if (selection.trim()) ctx.selection = selection
              const totalSize = recentOutput.length + selection.length
              if (totalSize < 8000 && recentOutput.trim()) ctx.recentOutput = recentOutput
              if (cwd) ctx.cwd = cwd
              return ctx
            }}
          />
          </Suspense>
        )}
        {dockerVisible && activeConnectionId && (
          <Suspense fallback={null}>
          <DockerPanel
            connectionId={activeConnectionId}
            onClose={() => setDockerVisible(false)}
            onRunCommand={(cmd) => {
              // 在左侧活动终端执行命令（追加回车自动运行）
              const conn = connectedConnections.find(c => c.connectionId === activeConnectionId)
              if (!conn || !activeConnectionId) return
              const activeSess = getActiveSessionInPane(conn.rootPane)
              if (!activeSess) return
              const key = `${activeConnectionId}_${activeSess.id}`
              enqueueWrite(key, cmd + '\r')
              noteExternalWrite(key, cmd + '\r')
            }}
          />
          </Suspense>
        )}
      </div>

      <RightSidebar
        connectionId={activeConnectionId}
        monitorVisible={monitorVisible}
        fileManagerVisible={activeConnectionId ? !!fileManagerVisible[activeConnectionId] : false}
        snippetsVisible={snippetsVisible}
        snippetsEnabled={snippetsEnabled}
        portForwardVisible={portForwardVisible}
        portForwardEnabled={portForwardEnabled}
        aiChatVisible={aiChatVisible}
        aiChatEnabled={aiEnabled}
        dockerVisible={dockerVisible}
        isFullscreen={isFullscreen}
        showFullscreen={singleConnectionMode}
        onFullscreenToggle={() => handleToggleFullscreen()}
        onMonitorToggle={toggleMonitor}
        onFileManagerToggle={openFileManager}
        onSnippetsToggle={toggleSnippets}
        onPortForwardToggle={togglePortForward}
        onAiChatToggle={toggleAiChat}
        onDockerToggle={toggleDocker}
        onDockerPrefetch={handleDockerPrefetch}
        />

      {createPortal(
        <TabContextMenu
          x={tabMenu.x}
          y={tabMenu.y}
          visible={tabMenu.visible && tabMenuItems.length > 0}
          items={tabMenuItems}
          onClose={hideTabMenu}
        />,
        document.body
      )}

      {sharedOverlays}
      
      {draggedSession && dragPosition ? createPortal(
        <span
          style={{
            position: 'fixed',
            left: dragPosition.x,
            top: dragPosition.y,
            fontSize: 12,
            cursor: 'grabbing',
            display: 'inline-flex',
            alignItems: 'center',
            gap: 0,
            padding: '0 6px',
            background: 'var(--color-bg-elevated)',
            border: '1px solid var(--color-border)',
            borderRadius: '4px 4px 0 0',
            boxShadow: '0 4px 12px rgba(0,0,0,0.4)',
            zIndex: 10000,
            whiteSpace: 'nowrap',
            pointerEvents: 'none',
            lineHeight: 1.4,
          }}
        >
          <HolderOutlined style={{ fontSize: 10, color: 'var(--color-text-quaternary)', marginRight: 2 }} />
          <span style={{ lineHeight: 1 }}>{draggedSession.title}</span>
          <CloseOutlined style={{ marginLeft: 4, fontSize: 9, color: 'var(--color-text-quaternary)' }} />
        </span>,
        document.body
      ) : null}
      
      <DragToNewWindowOverlay visible={!singleConnectionMode && isDragToNewWindow} />


    </div>
  )
}

export default Terminal
