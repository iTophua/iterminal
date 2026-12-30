import React, { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AppstoreOutlined,
  BgColorsOutlined,
  CloseOutlined,
  DashboardOutlined,
  DockerOutlined,
  DownOutlined,
  ExpandOutlined,
  FileTextOutlined,
  FolderOutlined,
  LayoutOutlined,
  LinkOutlined,
  RobotOutlined,
  RocketOutlined,
  SearchOutlined,
  SettingOutlined,
  ShrinkOutlined,
  SwapOutlined,
  UpOutlined,
} from '@ant-design/icons'
import { Input, Spin } from 'antd'
import type { SearchAddon } from '@xterm/addon-search'
import type { Terminal } from '@xterm/xterm'
import {
  useTerminalStore,
  type CockpitWindowGeometry,
  type CockpitThemeName,
  type ConnectedConnection,
  type Connection,
  type TerminalFontWeight,
  type TerminalSpacing,
} from '../../../../stores/terminalStore'
import { useTerminalActivityStore } from '../../../../stores/terminalActivityStore'
import { useHistoryStore } from '../../../../stores/historyStore'
import { useLicenseStore } from '../../../../stores/licenseStore'
import { useUpdateStore } from '../../../../stores/updateStore'
import { useTransferStore } from '../../../../stores/transferStore'
import { listSnippets } from '../../../../services/snippets'
import { prefetchContainers } from '../../../../services/docker'
import { getAllSessions } from '../../../../utils/paneUtils'
import { COCKPIT_THEMES, COCKPIT_THEME_LIST, buildFollowCockpitVars } from '../../../../styles/themes/cockpit-themes'
import { themes } from '../../../../styles/themes/app-themes'
import { useThemeStore } from '../../../../stores/themeStore'
import { runTerminalSearch, formatSearchResult, ERROR_SEARCH_PATTERN, type TerminalSearchResult } from '../../../../utils/terminalSearch'
import { matchShortcut } from '../../../../utils/shortcutUtils'
import type { TerminalThemeColors } from '../../../../types/theme'
import { paletteShortcutLabel } from '../../shortcutDisplay'
import { FloatingWindow } from './FloatingWindow'
import { SessionDock, readTerminalPreview, type DockItem } from './SessionDock'
import { ToolDrawer, type CockpitDrawerTab } from './ToolDrawer'
import { CommandPalette } from './CommandPalette'
import { ConnectionsOverlay } from './ConnectionsOverlay'
import { PageOverlay } from './PageOverlay'
import { QuickCommandBar } from '../../components/QuickCommandBar'
import './cockpit.css'

export interface CockpitLayoutProps {
  connectedConnections: ConnectedConnection[]
  allConnections: Connection[]
  currentPaths: { [connectionId: string]: string }
  currentThemeColors: TerminalThemeColors
  fontFamily: string
  fontWeight?: TerminalFontWeight
  letterSpacing?: TerminalSpacing
  fontSize: number
  broadcastEnabled: boolean
  terminalRefs: React.MutableRefObject<Record<string, HTMLDivElement | null>>
  ghostTextElementsRef: React.MutableRefObject<Record<string, HTMLDivElement | null>>
  terminalInstances: React.MutableRefObject<Record<string, Terminal>>
  searchAddons: React.MutableRefObject<Record<string, SearchAddon>>
  enqueueWrite: (key: string, data: string) => void
  noteExternalWrite?: (key: string, text: string, suppress?: boolean) => void
  /** 工具抽屉状态（由 Terminal 持有，抽屉内面板的 onClose 可直接关闭） */
  drawer: { open: boolean; tab: CockpitDrawerTab }
  onDrawerChange: (d: { open: boolean; tab: CockpitDrawerTab }) => void
  onSessionContextMenu: (e: React.MouseEvent, sessionKey: string) => void
  onCloseSession: (connectionId: string, sessionId: string) => void
  onReconnect: (connectionId: string, isManual: boolean) => void
  onHostClick: (conn: Connection) => void
  onNewSession: (connectionId: string) => void
  /** 把连接拖出为独立窗口（迁移其全部会话） */
  onDetachToNewWindow: (connectionId: string) => void
  /** 终端搜索（与经典布局共享状态源） */
  activeSearchSessionKey: string | null
  setActiveSearchSessionKey: (key: string | null) => void
  searchText: string
  setSearchText: (text: string) => void
  searchMode: 'normal' | 'regex' | 'wholeWord'
  setSearchMode: (mode: 'normal' | 'regex' | 'wholeWord') => void
  /** 过滤视图（只看匹配行）是否开启 */
  searchFilter: boolean
  setSearchFilter: React.Dispatch<React.SetStateAction<boolean>>
  /** 当前一轮搜索的结果（第几个 / 共几个） */
  searchResult: TerminalSearchResult | null
  drawerPanels: Partial<Record<CockpitDrawerTab, React.ReactNode>>
}

// 传输管理 / MCP 日志是经典布局的整页组件，驾驶舱用浮层承载：
// 按需加载（首次打开浮层才拉取对应 chunk），与 App 路由的懒加载共用同一 chunk
const TransfersPage = lazy(() => import('../../../Transfers'))
const McpLogsPage = lazy(() => import('../../../McpLogs'))

/** 页面浮层种类 */
type PageOverlayKey = 'transfers' | 'logs'

function OverlaySpin() {
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: 160 }}>
      <Spin size="small" />
    </div>
  )
}

// 主机入口统一走 ⌘K 命令面板与连接管理浮层（主机墙已移除）
const RAIL_W = 66    // 右侧工具栏（46 宽 + 12 右缘 + 8 间隙）
const DOCK_H = 80    // 底部停靠栏（58 高 + 12 底缘 + 10 间隙）
const QUICK_BAR_SPACE = 32 // 快捷命令栏常显时在画布底部预留（30 高 + 2 间隙）

/** 驾驶舱布局：浮动终端窗口 + 底部停靠栏 + 右侧工具抽屉 + ⌘K 命令面板 */
export function CockpitLayout({
  connectedConnections,
  allConnections,
  currentPaths,
  currentThemeColors,
  fontFamily,
  fontWeight,
  letterSpacing,
  fontSize,
  broadcastEnabled,
  terminalRefs,
  ghostTextElementsRef,
  terminalInstances,
  searchAddons,
  enqueueWrite,
  noteExternalWrite,
  drawer,
  onDrawerChange,
  onSessionContextMenu,
  onCloseSession,
  onReconnect,
  onHostClick,
  onNewSession,
  onDetachToNewWindow,
  activeSearchSessionKey,
  setActiveSearchSessionKey,
  searchText,
  setSearchText,
  searchMode,
  setSearchMode,
  searchFilter,
  setSearchFilter,
  searchResult,
  drawerPanels,
}: CockpitLayoutProps) {
  const cockpitTheme = useTerminalStore(s => s.cockpitTheme)
  const setCockpitTheme = useTerminalStore(s => s.setCockpitTheme)
  const selectedTheme = useThemeStore(s => s.selectedTheme)
  const appTheme = useThemeStore(s => s.appTheme)
  const cockpitWindowGeometry = useTerminalStore(s => s.cockpitWindowGeometry)
  const cockpitConnectionGeometry = useTerminalStore(s => s.cockpitConnectionGeometry)
  const cockpitFocusKey = useTerminalStore(s => s.cockpitFocusKey)
  const rightSidebarAutoHide = useTerminalStore(s => s.rightSidebarAutoHide)
  const quickBarEnabled = useTerminalStore(s => s.quickBarEnabled)
  const quickBarAutoHide = useTerminalStore(s => s.quickBarAutoHide)
  const setCockpitWindowGeometry = useTerminalStore(s => s.setCockpitWindowGeometry)
  const setCockpitFocusKey = useTerminalStore(s => s.setCockpitFocusKey)
  const setActiveSession = useTerminalStore(s => s.setActiveSession)
  const setSettingsVisible = useTerminalStore(s => s.setSettingsVisible)
  const shortcutSettings = useTerminalStore(s => s.shortcutSettings)
  const transferTasks = useTerminalStore(s => s.transferTasks)
  const updateInfo = useUpdateStore(s => s.updateInfo)
  const updateStatus = useUpdateStore(s => s.status)
  const updateProgress = useUpdateStore(s => s.progress)
  const hasUpdate = Boolean(updateInfo?.has_update)

  // 点更新入口：直接下载并更新，不打开「关于」。进度和状态显示在这个入口自己身上
  const startUpdate = useCallback(() => {
    void useUpdateStore.getState().installNow()
  }, [])

  const canvasRef = useRef<HTMLDivElement>(null)
  const railRef = useRef<HTMLElement>(null)
  const railHintRef = useRef<HTMLDivElement>(null)
  const [railHovered, setRailHovered] = useState(false)
  const railHoverRef = useRef(false)
  // 右侧工具栏靠边滑出（复用外观设置「右侧图标栏鼠标靠边才滑出」）：
  // 平时收起，鼠标到窗口右边缘或已滑出的工具栏上时显示；抽屉打开时保持显示
  const railVisible = !rightSidebarAutoHide || drawer.open || railHovered
  const [canvasSize, setCanvasSize] = useState({ w: 900, h: 600 })
  const [themePopOpen, setThemePopOpen] = useState(false)
  const [snapPreview, setSnapPreview] = useState<{ x: number; y: number; w: number; h: number } | null>(null)
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [focusMode, setFocusMode] = useState(false)
  const [manageOpen, setManageOpen] = useState(false)
  // 页面浮层（传输管理 / MCP 日志）：驾驶舱没有全局侧边栏，这两个页面从这里进入
  const [pageOverlay, setPageOverlay] = useState<PageOverlayKey | null>(null)
  const transferringCount = useTransferStore(s => s.transferringCount)
  const openPage = useCallback((page: PageOverlayKey) => setPageOverlay(page), [])
  // 停靠栏缩略预览刷新节拍（读取 xterm 末行，低成本轮询）
  const [previewTick, setPreviewTick] = useState(0)
  const [snippets, setSnippets] = useState<{ title: string; command: string }[]>([])
  const toggleBroadcast = useTerminalStore(s => s.toggleBroadcast)
  const prevConnCountRef = useRef(connectedConnections.length)

  // 画布尺寸（拖拽钳制与最大化矩形依赖）
  useEffect(() => {
    const el = canvasRef.current
    if (!el) return
    const update = () => setCanvasSize({ w: el.clientWidth, h: el.clientHeight })
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // 右侧工具栏靠边滑出：移到窗口右边缘 8px 内或移到已滑出的栏上时显示
  useEffect(() => {
    if (!rightSidebarAutoHide || focusMode) {
      railHoverRef.current = false
      setRailHovered(false)
      return
    }
    const NEAR_EDGE_PX = 8
    const onMove = (e: PointerEvent) => {
      if (e.pointerType === 'touch') return
      // 拖拽中（例如拖终端滚动条）不触发
      let show = e.clientX >= window.innerWidth - NEAR_EDGE_PX && e.buttons === 0
      if (!show) {
        const el = railRef.current
        if (el) {
          const r = el.getBoundingClientRect()
          // rail 距窗口右缘 12px，右边界放宽到窗口右缘，避免从边缘移进栏的间隙时闪断
          show = e.clientX >= r.left && e.clientX <= window.innerWidth && e.clientY >= r.top && e.clientY <= r.bottom
        }
      }
      // 收起时贴在右缘的小把手也算触发区：鼠标移到把手上就滑出
      if (!show) {
        const el = railHintRef.current
        if (el) {
          const r = el.getBoundingClientRect()
          show = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom
        }
      }
      if (show !== railHoverRef.current) {
        railHoverRef.current = show
        setRailHovered(show)
      }
    }
    const hide = () => {
      railHoverRef.current = false
      setRailHovered(false)
    }
    window.addEventListener('pointermove', onMove, { passive: true })
    window.addEventListener('blur', hide)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('blur', hide)
    }
  }, [rightSidebarAutoHide, focusMode])

  const bounds = useMemo(
    () => focusMode
      ? { minX: 12, minY: 8, maxX: Math.max(340, canvasSize.w - 20), maxY: Math.max(216, canvasSize.h - 20) }
      : {
          minX: 12,
          minY: 8,
          maxX: Math.max(340, canvasSize.w - RAIL_W),
          // 快捷命令栏常显（关闭靠底自动隐藏）时在底部多留一条，避免窗口压到胶囊下面
          maxY: Math.max(216, canvasSize.h - DOCK_H - (quickBarEnabled && !quickBarAutoHide ? QUICK_BAR_SPACE : 0)),
        },
    [canvasSize, focusMode, quickBarEnabled, quickBarAutoHide]
  )

  // 全部会话（每会话一个浮动窗口）
  const sessions = useMemo(
    () => connectedConnections.flatMap(conn =>
      getAllSessions(conn.rootPane).map(sess => ({ conn, sess, key: `${conn.connectionId}_${sess.id}` }))
    ),
    [connectedConnections]
  )

  // 聚焦兜底：记录的焦点失效时回落到第一个会话
  const focusKey = useMemo(() => {
    if (cockpitFocusKey && sessions.some(s => s.key === cockpitFocusKey)) return cockpitFocusKey
    return sessions[0]?.key ?? null
  }, [cockpitFocusKey, sessions])
  const focusConnId = focusKey?.split('_')[0]

  // eslint-disable-next-line react-hooks/preserve-manual-memoization -- 聚焦回调在调用时才读 terminalInstances.current（取当时的终端实例），ref 对象恒定；依赖只能是 store 的两个 setter + ref 本身，与编译器推断的 .current 无法对齐
  const focusSession = useCallback((key: string) => {
    const [connId, sessId] = key.split('_')
    setCockpitFocusKey(key)
    // 联动活动连接：快捷键、面板、AI 上下文都跟随焦点窗口
    setActiveSession(connId, sessId)
    terminalInstances.current[key]?.focus()
  }, [setCockpitFocusKey, setActiveSession, terminalInstances])

  const commitGeometry = useCallback((key: string, geo: CockpitWindowGeometry) => {
    setCockpitWindowGeometry(key, geo)
  }, [setCockpitWindowGeometry])

  /** 平铺窗口：把未最小化的窗口按网格均分到画布可用区 */
  const tileWindows = useCallback(() => {
    const visible = sessions.filter(({ key }) => !cockpitWindowGeometry[key]?.minimized)
    const n = visible.length
    if (n === 0) return
    const availW = Math.max(320, bounds.maxX - bounds.minX)
    const availH = Math.max(180, bounds.maxY - bounds.minY)
    const cols = Math.min(n, Math.ceil(Math.sqrt(n)))
    const rows = Math.ceil(n / cols)
    const gap = 10
    const w = Math.max(160, Math.floor((availW - gap * (cols - 1)) / cols))
    const h = Math.max(120, Math.floor((availH - gap * (rows - 1)) / rows))
    visible.forEach(({ key }, idx) => {
      const col = idx % cols
      const row = Math.floor(idx / cols)
      commitGeometry(key, {
        x: bounds.minX + col * (w + gap),
        y: bounds.minY + row * (h + gap),
        w,
        h,
        zoomed: false,
        prev: undefined,
        minimized: false,
      })
    })
  }, [sessions, cockpitWindowGeometry, bounds, commitGeometry])

  // 主机墙点击：已连接 → 聚焦该连接第一个窗口；未连接 → 发起连接
  const handleHostClick = useCallback((conn: Connection) => {
    const entry = sessions.find(s => s.conn.connectionId === conn.id)
    if (entry) {
      focusSession(entry.key)
    } else {
      onHostClick(conn)
    }
  }, [sessions, focusSession, onHostClick])

  // 停靠栏数据（含传输进度、最小化窗口的未读输出）
  // 只订阅「最小化窗口的未读行数」：不能订阅整个 sessions——它随每次 bottomGap 变化换新对象，
  // 用户上滚看历史时终端每输出一块内容都会让整个驾驶舱重绘。这里选出一个字符串签名，
  // 值没变时 zustand 不会触发重绘。
  const minimizedKeys = useMemo(
    () => sessions.filter(s => cockpitWindowGeometry[s.key]?.minimized).map(s => s.key),
    [sessions, cockpitWindowGeometry],
  )
  const minimizedUnreadSig = useTerminalActivityStore(s =>
    minimizedKeys.map(k => s.sessions[k]?.unread ?? 0).join(',')
  )
  const minimizedUnread = useMemo(() => {
    const counts = minimizedUnreadSig ? minimizedUnreadSig.split(',').map(Number) : []
    const map: Record<string, number> = {}
    minimizedKeys.forEach((k, i) => { map[k] = counts[i] ?? 0 })
    return map
  }, [minimizedKeys, minimizedUnreadSig])
  const dockItems: DockItem[] = useMemo(() => sessions.map(({ conn, sess, key }) => {
    const tasks = transferTasks[conn.connectionId] ?? []
    const active = tasks.find(t => t.status === 'transferring' || t.status === 'pending')
    const progress = active && active.fileSize > 0
      ? Math.min(100, Math.round((active.transferred / active.fileSize) * 100))
      : null
    const minimized = cockpitWindowGeometry[key]?.minimized ?? false
    return {
      sessionKey: key,
      connectionId: conn.connectionId,
      sessionId: sess.id,
      title: conn.connection.name,
      sub: `${conn.connection.username}@${conn.connection.host}`,
      color: conn.connection.color,
      preview: active
        ? `${active.type === 'upload' ? '↑' : '↓'} ${active.fileName} ${progress}%`
        : readTerminalPreview(terminalInstances.current[key]),
      disconnected: conn.disconnected,
      focused: key === focusKey,
      transferProgress: progress,
      minimized,
      unread: minimized ? minimizedUnread[key] ?? 0 : 0,
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- previewTick 是停靠栏预览的刷新节拍（有会话时每 3s +1）：预览读的是 ref 里的 xterm 缓冲区，不是响应式数据，靠它强制重算
  }), [sessions, focusKey, terminalInstances, transferTasks, previewTick, cockpitWindowGeometry, minimizedUnread])

  const focusedConn = connectedConnections.find(c => c.connectionId === focusConnId)
  const focusedCwd = focusConnId ? currentPaths[focusConnId] : undefined
  // 断开(红) > 重连中(黄闪烁) > 正常(主题色)；无连接时也显示为红
  const focusedDotClass = !focusedConn
    ? ' off'
    : focusedConn.reconnecting
      ? ' warn'
      : focusedConn.disconnected
        ? ' disconnected'
        : ''
  const paletteLabel = paletteShortcutLabel()

  const appThemeDef = themes[selectedTheme] ?? themes.default
  // 跟随应用主题：由当前应用配色主题 + 明暗模式派生 --ck-* 变量；预设主题直接取自带变量
  const themeVars = useMemo(
    () => (cockpitTheme === 'follow'
      ? buildFollowCockpitVars(selectedTheme, appTheme)
      : COCKPIT_THEMES[cockpitTheme].vars) as React.CSSProperties,
    [cockpitTheme, selectedTheme, appTheme],
  )
  const followSwatch = appThemeDef.colors[appTheme]['--color-primary']

  const applyTheme = useCallback((t: CockpitThemeName) => {
    setCockpitTheme(t)
    setThemePopOpen(false)
  }, [setCockpitTheme])

  // 主题弹层点击外部关闭
  useEffect(() => {
    if (!themePopOpen) return
    const onDocClick = () => setThemePopOpen(false)
    // 延迟到当前点击事件结束后注册，避免打开动作自身立即关闭
    const timer = setTimeout(() => document.addEventListener('click', onDocClick), 0)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('click', onDocClick)
    }
  }, [themePopOpen])

  const openDrawerTab = useCallback((tab: CockpitDrawerTab) => {
    onDrawerChange(drawer.open && drawer.tab === tab ? { ...drawer, open: false } : { open: true, tab })
  }, [drawer, onDrawerChange])

  // 命令面板打开时加载片段
  useEffect(() => {
    if (!paletteOpen) return
    if (!useLicenseStore.getState().isFeatureAvailable('snippets')) {
      setSnippets([])
      return
    }
    listSnippets()
      .then(list => setSnippets(list.slice(0, 8).map(x => ({ title: x.title, command: x.command }))))
      .catch(() => setSnippets([]))
  }, [paletteOpen])

  // 有会话时每 3s 刷新停靠栏预览文本
  useEffect(() => {
    if (sessions.length === 0) return
    const t = setInterval(() => setPreviewTick(v => v + 1), 3000)
    return () => clearInterval(t)
  }, [sessions.length])

  // 连接管理浮层：出现新连接时自动关闭并让位给新窗口
  useEffect(() => {
    const prev = prevConnCountRef.current
    prevConnCountRef.current = connectedConnections.length
    if (manageOpen && connectedConnections.length > prev) {
      setManageOpen(false)
    }
  }, [connectedConnections.length, manageOpen])

  const openManage = useCallback(() => setManageOpen(true), [])

  // 关闭命令面板后把键盘焦点交还焦点终端；若这次关闭同时打开了连接管理 / 页面浮层，
  // 焦点交给浮层（浮层自己负责聚焦），不能抢回终端把浮层输入打断。
  const paletteWasOpenRef = useRef(false)
  useEffect(() => {
    const wasOpen = paletteWasOpenRef.current
    paletteWasOpenRef.current = paletteOpen
    if (!wasOpen || paletteOpen) return
    if (manageOpen || pageOverlay) return
    if (focusKey) terminalInstances.current[focusKey]?.focus()
  }, [paletteOpen, manageOpen, pageOverlay, focusKey, terminalInstances])

  // ⌘K 命令面板 / 搜索快捷键（搜索走用户配置，与经典布局一致；布局切换统一在设置中进行）
  // 必须用 capture 阶段并 stopPropagation：xterm 对它能处理的按键（Windows/Linux 上的 Ctrl+K → \x0b、
  // Ctrl+F → \x06）会在 textarea 上 preventDefault + stopPropagation，冒泡阶段的 window 监听永远收不到，
  // 结果快捷键失效、控制字符还漏给 shell。macOS 用 Cmd 键不产生 key 所以开发机上测不出来。
  // 经典布局的全局监听（Terminal.tsx）在驾驶舱模式下对搜索键直接 return，这里不会和它双触发。
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey
      const isSearchKey = matchShortcut(e, shortcutSettings.search)
      // 用户把搜索键配成了 ⌘/Ctrl+K 时与面板键撞车：以用户配置的搜索优先，面板仍可点顶栏按钮打开
      const isPaletteKey = mod && e.key.toLowerCase() === 'k' && !e.shiftKey && !isSearchKey
      if (isPaletteKey) {
        e.preventDefault()
        e.stopPropagation()
        setPaletteOpen(v => !v)
        return
      }
      if (isSearchKey) {
        e.preventDefault()
        e.stopPropagation()
        if (focusKey) {
          if (activeSearchSessionKey === focusKey) {
            // 再按一次关闭搜索并把焦点还给终端（与经典布局的 toggle 行为一致）
            setActiveSearchSessionKey(null)
            setSearchText('')
            terminalInstances.current[focusKey]?.focus()
          } else {
            // 终端里选着文字就用它当搜索词（和经典布局一致）
            const term = terminalInstances.current[focusKey]
            if (term?.hasSelection()) setSearchText((term.getSelection() || '').trim())
            setActiveSearchSessionKey(focusKey)
          }
        }
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [focusKey, activeSearchSessionKey, setActiveSearchSessionKey, setSearchText, shortcutSettings.search, terminalInstances])

  // 终端搜索浮条（作用于搜索状态指向的窗口）
  const searchTargetKey = activeSearchSessionKey && sessions.some(s => s.key === activeSearchSessionKey)
    ? activeSearchSessionKey
    : null
  const doSearch = useCallback((dir: 'next' | 'prev', textOverride?: string, modeOverride?: 'normal' | 'regex' | 'wholeWord') => {
    const text = textOverride ?? searchText
    if (!searchTargetKey) return
    runTerminalSearch(searchAddons.current[searchTargetKey], text, modeOverride ?? searchMode, dir, currentThemeColors.background)
  }, [searchTargetKey, searchText, searchMode, searchAddons, currentThemeColors.background])

  // eslint-disable-next-line react-hooks/preserve-manual-memoization -- 关闭回调在调用时才读 terminalInstances.current（把焦点还给搜索目标终端），ref 对象恒定，依赖数组写不了编译器推断的 .current
  const closeSearch = useCallback(() => {
    setActiveSearchSessionKey(null)
    setSearchText('')
    terminalInstances.current[searchTargetKey || '']?.focus()
  }, [setActiveSearchSessionKey, setSearchText, terminalInstances, searchTargetKey])

  // 命令面板：焦点连接的历史命令
  const historyCommands = useMemo(() => {
    if (!focusConnId) return []
    const cache = useHistoryStore.getState().caches.get(focusConnId)
    if (!cache) return []
    return [...cache].sort((a, b) => b.count - a.count).slice(0, 10).map(c => ({ text: c.text, count: c.count }))
    // eslint-disable-next-line react-hooks/exhaustive-deps -- paletteOpen 是强制重算的开关：历史命令经 useHistoryStore.getState() 非响应式读取，面板每次打开都要重取一次
  }, [focusConnId, paletteOpen])

  const runInFocus = useCallback((data: string) => {
    if (focusKey) enqueueWrite(focusKey, data)
  }, [focusKey, enqueueWrite])

  const isMac = typeof navigator !== 'undefined' && navigator.platform.toUpperCase().indexOf('MAC') >= 0

  return (
    <div className="ck-root" style={themeVars}>
      {/* 顶条：兼作窗口拖拽区（驾驶舱模式不渲染独立标题栏），
          macOS 红绿灯悬浮在左上角，左侧留出安全宽度 */}
      <div className="ck-top" data-tauri-drag-region style={isMac ? { paddingLeft: 78 } : undefined}>
        <div className="ck-logo">&gt;_</div>
        <div className="ck-crumb">
          <span className={`ck-dot${focusedDotClass}`} />
          {focusedCwd && <span className="cwd">{focusedCwd}</span>}
        </div>
        <button
          className="ck-cmdbtn"
          onClick={() => setPaletteOpen(true)}
          aria-label={`打开命令面板（${paletteLabel}）：搜索主机、跳转会话、运行命令`}
        >
          <SearchOutlined style={{ fontSize: 12 }} />
          <span>搜索主机、跳转会话、运行命令…</span>
          <span className="ck-kbd">{paletteLabel}</span>
        </button>
        <div className="ck-top-right">
          <button
            className="ck-icon-btn"
            title="平铺窗口（网格排列未最小化的窗口）"
            aria-label="平铺窗口"
            onClick={tileWindows}
          >
            <LayoutOutlined style={{ fontSize: 14 }} />
          </button>
          <button
            className={`ck-icon-btn${focusMode ? ' on' : ''}`}
            title={focusMode ? '退出专注模式' : '专注模式（隐藏停靠栏与工具栏）'}
            aria-label={focusMode ? '退出专注模式' : '专注模式'}
            aria-pressed={focusMode}
            onClick={() => setFocusMode(v => !v)}
          >
            {focusMode ? <ShrinkOutlined style={{ fontSize: 14 }} /> : <ExpandOutlined style={{ fontSize: 14 }} />}
          </button>
          <button className="ck-icon-btn" title="连接管理" aria-label="连接管理" onClick={openManage}>
            <AppstoreOutlined style={{ fontSize: 14 }} />
          </button>
          {hasUpdate && updateInfo && (
            <button
              className="ck-icon-btn on"
              title={
                updateStatus === 'installing'
                  ? '正在安装更新，应用马上重启'
                  : updateStatus === 'downloading'
                    ? '正在下载更新'
                    : updateStatus === 'ready'
                      ? `v${updateInfo.latest_version} 已下载，点击立即更新`
                      : `发现新版本 v${updateInfo.latest_version}，点击直接下载并更新`
              }
              onClick={startUpdate}
              style={{ width: 'auto', padding: '0 8px', gap: 5, fontSize: 11, fontWeight: 500 }}
            >
              <RocketOutlined style={{ fontSize: 12 }} />
              <span>
                {updateStatus === 'installing'
                  ? '正在更新'
                  : updateStatus === 'downloading'
                    ? `下载中 ${updateProgress?.percent ?? 0}%`
                    : updateStatus === 'ready'
                      ? '更新就绪'
                      : `v${updateInfo.latest_version}`}
              </span>
            </button>
          )}
          <button className="ck-icon-btn" title="设置" aria-label="设置" onClick={() => setSettingsVisible(true)}>
            <SettingOutlined style={{ fontSize: 14 }} />
          </button>
          <div style={{ position: 'relative' }}>
            <button
              className={`ck-icon-btn${themePopOpen ? ' on' : ''}`}
              title="驾驶舱主题"
              aria-label="驾驶舱主题"
              aria-expanded={themePopOpen}
              onClick={e => { e.stopPropagation(); setThemePopOpen(v => !v) }}
            >
              <BgColorsOutlined style={{ fontSize: 14 }} />
            </button>
            {themePopOpen && (
              <div className="ck-themepop" onClick={e => e.stopPropagation()}>
                <div className="ck-tp-h">驾驶舱主题</div>
                <button
                  className={`ck-tp-item${cockpitTheme === 'follow' ? ' on' : ''}`}
                  onClick={() => applyTheme('follow')}
                >
                  <span className="sw" style={{ background: followSwatch, boxShadow: `0 0 8px ${followSwatch}80` }} />
                  <span>
                    <span className="n">跟随应用主题<b>默认</b></span>
                    <span className="d">{appThemeDef.name} · {appTheme === 'dark' ? '深色' : '浅色'}</span>
                  </span>
                </button>
                {COCKPIT_THEME_LIST.map(t => (
                  <button
                    key={t.id}
                    className={`ck-tp-item${t.id === cockpitTheme ? ' on' : ''}`}
                    onClick={() => applyTheme(t.id)}
                  >
                    <span className="sw" style={{ background: t.swatch, boxShadow: `0 0 8px ${t.swatch}80` }} />
                    <span>
                      <span className="n">{t.name}</span>
                      <span className="d">{t.desc}</span>
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* 画布 */}
      <div className="ck-canvas" ref={canvasRef}>
        {sessions.length === 0 && (
          <div className="ck-empty">
            <b>驾驶舱</b>
            <span>按 <span className="ck-kbd">{paletteLabel}</span> 搜索主机连接，或点击右上 <b>连接管理</b> 选择主机。</span>
            <span>每个会话都会变成一个可自由拖动的浮动窗口。</span>
          </div>
        )}

        {/* 拖到画布边缘时的吸附预览 */}
        {snapPreview && (
          <div
            className="ck-snap-preview"
            style={{ left: snapPreview.x, top: snapPreview.y, width: snapPreview.w, height: snapPreview.h }}
          />
        )}

        {sessions.map(({ conn, sess, key }, i) => {
          const remembered = cockpitConnectionGeometry[conn.connectionId]
          const geo = cockpitWindowGeometry[key] || (remembered ? { ...remembered } : defaultGeometry(i, sessions.length, bounds))
          // 最小化：窗口隐藏（会话与输出保留），从停靠栏点击还原
          if (geo.minimized) return null
          const clamped = clampGeometry(geo, bounds)
          return (
            <FloatingWindow
              key={key}
              sessionKey={key}
              title={conn.connection.name}
              color={conn.connection.color}
              sub={
                `${conn.connection.username}@${conn.connection.host} · ${sess.title}` +
                (currentPaths[conn.connectionId] ? ` · ${currentPaths[conn.connectionId]}` : '')
              }
              focused={key === focusKey}
              // 层级梯子：窗口 ≤300，预览卡 480 / 抽屉 470 / 搜索条 500 / 命令面板 600 / 连接管理 700
              zIndex={key === focusKey ? 300 : 20 + Math.min(i, 260)}
              geometry={clamped}
              disconnected={conn.disconnected}
              reconnecting={conn.reconnecting}
              reconnectAttempt={conn.reconnectAttempt}
              initializing={conn.initializing}
              broadcastEnabled={broadcastEnabled}
              fontFamily={fontFamily}
              fontWeight={fontWeight}
              letterSpacing={letterSpacing}
              fontSize={fontSize}
              terminalRefs={terminalRefs}
              ghostTextElementsRef={ghostTextElementsRef}
              themeColors={currentThemeColors}
              terminalInstances={terminalInstances}
              bounds={bounds}
              onFocus={() => {
                // 已聚焦的窗口也要 focus 终端：键盘焦点可能已被停靠栏/搜索框等抢走
                if (key !== focusKey) focusSession(key)
                else terminalInstances.current[key]?.focus()
              }}
              onGeometryCommit={g => commitGeometry(key, g)}
              onSnapPreview={setSnapPreview}
              onMinimize={() => {
                commitGeometry(key, { ...geo, minimized: true, zoomed: false, prev: undefined })
                const next = sessions.find(s2 => s2.key !== key && !cockpitWindowGeometry[s2.key]?.minimized)
                if (next) focusSession(next.key)
              }}
              onClose={() => onCloseSession(conn.connectionId, sess.id)}
              onReconnect={() => onReconnect(conn.connectionId, true)}
              onContextMenu={onSessionContextMenu}
            />
          )
        })}

        {/* 状态 pill */}
        {!focusMode && focusedConn && (
          <div className="ck-pill">
            <span className={`ck-dot${focusedDotClass}`} />
            <span>{focusedConn.connection.username}@{focusedConn.connection.host}</span>
            {focusedCwd && <span style={{ color: 'var(--ck-t3)' }}>{focusedCwd}</span>}
          </div>
        )}

        {/* 工具抽屉 */}
        {!focusMode && drawer.open && (
          <ToolDrawer
            activeTab={drawer.tab}
            onTabChange={tab => onDrawerChange({ open: true, tab })}
            onClose={() => onDrawerChange({ ...drawer, open: false })}
          >
            {drawerPanels[drawer.tab] ?? <div style={{ padding: 16, color: 'var(--ck-t3, #5E6577)', fontSize: 12 }}>暂无内容</div>}
          </ToolDrawer>
        )}

        {/* 右侧工具栏收起时贴在窗口右缘的小把手 */}
        {!focusMode && (
          <div
            ref={railHintRef}
            className="ck-rail-hint"
            data-hidden={railVisible ? 'true' : undefined}
            aria-hidden="true"
          >
            <span className="ck-rail-hint-arrow" />
          </div>
        )}

        {/* 右侧工具栏 */}
        {!focusMode && (
          <nav
            ref={railRef}
            className="ck-rail"
            data-auto-hide={rightSidebarAutoHide ? 'true' : undefined}
            data-rail-hidden={rightSidebarAutoHide && !railVisible ? 'true' : undefined}
          >
            {([
              ['monitor', '系统监控', <DashboardOutlined key="i" />],
              ['files', '文件管理', <FolderOutlined key="i" />],
              ['docker', 'Docker 管理', <DockerOutlined key="i" />],
              ['ports', '端口转发', <LinkOutlined key="i" />],
              ['ai', 'AI 对话', <RobotOutlined key="i" />],
            ] as const).map(([tab, label, icon]) => (
              <button
                key={tab}
                className={`ck-icon-btn${drawer.open && drawer.tab === tab ? ' on' : ''}`}
                title={label}
                aria-label={label}
                aria-pressed={drawer.open && drawer.tab === tab}
                onClick={() => openDrawerTab(tab)}
                onMouseEnter={tab === 'docker' && focusConnId ? () => { void prefetchContainers(focusConnId).catch(() => {}) } : undefined}
              >
                {icon}
              </button>
            ))}
            <div className="ck-rail-sep" />
            <button
              className={`ck-icon-btn${pageOverlay === 'transfers' ? ' on' : ''}`}
              title="传输管理"
              aria-label="传输管理"
              aria-pressed={pageOverlay === 'transfers'}
              onClick={() => setPageOverlay(v => (v === 'transfers' ? null : 'transfers'))}
            >
              <SwapOutlined style={{ fontSize: 14 }} />
              {transferringCount > 0 && (
                <span className="ck-rail-badge">{transferringCount > 99 ? '99+' : transferringCount}</span>
              )}
            </button>
            <button
              className={`ck-icon-btn${pageOverlay === 'logs' ? ' on' : ''}`}
              title="MCP 日志"
              aria-label="MCP 日志"
              aria-pressed={pageOverlay === 'logs'}
              onClick={() => setPageOverlay(v => (v === 'logs' ? null : 'logs'))}
            >
              <FileTextOutlined style={{ fontSize: 14 }} />
            </button>
          </nav>
        )}

        {!focusMode && (
          <SessionDock
            items={dockItems}
            onFocus={key => {
              const geo = cockpitWindowGeometry[key]
              if (geo?.minimized) {
                commitGeometry(key, { ...geo, minimized: false })
              }
              focusSession(key)
            }}
            onClose={sessionId => {
              const item = dockItems.find(d => d.sessionId === sessionId)
              if (item) onCloseSession(item.connectionId, sessionId)
            }}
            onCloseMany={closeItems => {
              for (const item of closeItems) onCloseSession(item.connectionId, item.sessionId)
            }}
            onNew={() => (focusConnId ? onNewSession(focusConnId) : openManage())}
          />
        )}

        {/* 终端搜索浮条（作用于搜索状态指向的窗口） */}
        {searchTargetKey && (
          <div className="ck-searchbar">
            <SearchOutlined style={{ color: 'var(--ck-t3)', fontSize: 12 }} />
            <Input
              autoFocus
              size="small"
              variant="borderless"
              placeholder="搜索…"
              value={searchText}
              onChange={e => { setSearchText(e.target.value); requestAnimationFrame(() => doSearch('next', e.target.value)) }}
              onPressEnter={() => doSearch('next')}
              onKeyDown={e => {
                if (e.key === 'Escape') closeSearch()
                if (e.key === 'Enter' && e.shiftKey) doSearch('prev')
              }}
              style={{ width: 170, color: 'var(--ck-t1)' }}
            />
            <button className={`ck-smode${searchMode === 'normal' ? ' on' : ''}`} onClick={() => { setSearchMode('normal'); requestAnimationFrame(() => doSearch('next', undefined, 'normal')) }}>文本</button>
            <button className={`ck-smode${searchMode === 'regex' ? ' on' : ''}`} onClick={() => { setSearchMode('regex'); requestAnimationFrame(() => doSearch('next', undefined, 'regex')) }}>正则</button>
            <button className={`ck-smode${searchMode === 'wholeWord' ? ' on' : ''}`} onClick={() => { setSearchMode('wholeWord'); requestAnimationFrame(() => doSearch('next', undefined, 'wholeWord')) }}>整词</button>
            <button
              className="ck-smode"
              style={{ color: 'var(--ck-danger, #F4576C)', fontWeight: 600 }}
              title="一键定位报错（ERROR / FAILED / PANIC / CRASH）"
              onClick={() => {
                setSearchMode('regex')
                setSearchText(ERROR_SEARCH_PATTERN)
                doSearch('next', ERROR_SEARCH_PATTERN, 'regex')
              }}
            >
              报错
            </button>
            <button
              className={`ck-smode${searchFilter ? ' on' : ''}`}
              aria-label="只看匹配行（过滤视图）"
              aria-pressed={searchFilter}
              title={searchFilter ? '过滤视图已开启：只显示匹配行，再点返回终端' : '只看匹配行（过滤视图）'}
              onClick={() => setSearchFilter(v => !v)}
            >
              过滤
            </button>
            <span
              className="ck-scount"
              title="当前第几个 / 共多少个匹配"
              style={{ opacity: searchResult?.sessionKey === searchTargetKey ? 1 : 0.5 }}
            >
              {formatSearchResult(searchResult, searchTargetKey ?? undefined)}
            </span>
            <button className="ck-snav" title="上一个（Shift+Enter）" aria-label="上一个匹配" onClick={() => doSearch('prev')}><UpOutlined style={{ fontSize: 10 }} /></button>
            <button className="ck-snav" title="下一个（Enter）" aria-label="下一个匹配" onClick={() => doSearch('next')}><DownOutlined style={{ fontSize: 10 }} /></button>
            <button className="ck-snav" title="关闭（Esc）" aria-label="关闭搜索" onClick={closeSearch}><CloseOutlined style={{ fontSize: 10 }} /></button>
          </div>
        )}
      </div>

      {/* 驾驶舱底部快捷命令栏：复用经典布局的同一组件/命令列表/靠底显示设置，发到当前焦点窗口 */}
      {!focusMode && focusKey && quickBarEnabled && (
        <div className="ck-quickbar-host">
          <QuickCommandBar
            activeConnectionId={focusConnId}
            onSend={(cmd, autoEnter) => {
              const payload = autoEnter ? `${cmd}\r` : cmd
              enqueueWrite(focusKey, payload)
              noteExternalWrite?.(focusKey, payload)
              terminalInstances.current[focusKey]?.focus()
            }}
          />
        </div>
      )}

      {/* 连接管理浮层（驾驶舱原生，不回经典页面布局） */}
      {manageOpen && (
        <ConnectionsOverlay
          connectedConnections={connectedConnections}
          onConnect={handleHostClick}
          onClose={() => setManageOpen(false)}
        />
      )}

      {/* 传输管理 / MCP 日志浮层：经典侧栏页面在驾驶舱内的入口（专注模式下仍可用，⌘K 可打开） */}
      {pageOverlay === 'transfers' && (
        <PageOverlay title="传输管理" onClose={() => setPageOverlay(null)}>
          <Suspense fallback={<OverlaySpin />}>
            <TransfersPage />
          </Suspense>
        </PageOverlay>
      )}
      {pageOverlay === 'logs' && (
        <PageOverlay title="MCP 日志" onClose={() => setPageOverlay(null)}>
          <Suspense fallback={<OverlaySpin />}>
            <McpLogsPage />
          </Suspense>
        </PageOverlay>
      )}

      {/* ⌘K 命令面板 */}
      <CommandPalette
        visible={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        allConnections={allConnections}
        connectedConnections={connectedConnections}
        onJumpSession={focusSession}
        onConnectHost={onHostClick}
        onRunCommand={runInFocus}
        historyCommands={historyCommands}
        onToggleDrawer={t => openDrawerTab(t)}
        onOpenConnections={openManage}
        onOpenPage={openPage}
        broadcastEnabled={broadcastEnabled}
        onToggleBroadcast={toggleBroadcast}
        snippets={snippets}
        onDetachToNewWindow={onDetachToNewWindow}
      />
    </div>
  )
}

function defaultGeometry(index: number, total: number, bounds: { minX: number; minY: number; maxX: number; maxY: number }): CockpitWindowGeometry {
  const availW = bounds.maxX - bounds.minX
  const availH = bounds.maxY - bounds.minY
  // 只有一个会话时窗口默认占画布约 70%，水平居中、垂直偏上（画布大时窗口不再缩在左上角）
  if (total <= 1) {
    const w = Math.max(360, Math.round(availW * 0.7))
    const h = Math.max(240, Math.round(availH * 0.7))
    return {
      x: bounds.minX + Math.round((availW - w) / 2),
      y: bounds.minY + Math.max(12, Math.round((availH - h) * 0.25)),
      w,
      h,
    }
  }
  const n = index % 5
  // 多会话：默认尺寸按可用区自适应，上限 620x400，下限 360x240，逐个层叠错开
  const w = Math.max(360, Math.min(620, Math.round(availW * 0.62)))
  const h = Math.max(240, Math.min(400, Math.round(availH * 0.62)))
  return {
    x: bounds.minX + 16 + n * 40,
    y: bounds.minY + 12 + n * 34,
    w,
    h,
  }
}

function clampGeometry(geo: CockpitWindowGeometry, bounds: { minX: number; minY: number; maxX: number; maxY: number }): CockpitWindowGeometry {
  // 尺寸也要钳制：换小屏幕后历史几何可能超出当前可用区
  const w = Math.max(320, Math.min(geo.w, bounds.maxX - bounds.minX))
  const h = Math.max(180, Math.min(geo.h, bounds.maxY - bounds.minY))
  const x = Math.max(bounds.minX, Math.min(geo.x, Math.max(bounds.minX, bounds.maxX - w)))
  const y = Math.max(bounds.minY, Math.min(geo.y, Math.max(bounds.minY, bounds.maxY - h)))
  if (x === geo.x && y === geo.y && w === geo.w && h === geo.h) return geo
  return { ...geo, x, y, w, h }
}
