import { HashRouter, Routes, Route, Navigate, useLocation, useNavigate } from 'react-router-dom'
import { Layout, Modal, Button, Space, Spin, Tooltip, message } from 'antd'
import { MenuUnfoldOutlined } from '@ant-design/icons'
import Sidebar from './components/Sidebar'
// Connections 是首屏页面，保持静态 import；其余页面懒加载以减小启动 bundle。
import Connections from './pages/Connections'
import { lazy, Suspense, useEffect, useState, useRef } from 'react'
// 非首屏页面：按需加载（首次访问对应路由才解析、挂载）。
// 主 bundle 里因此不再包含 xterm.js、antd Panel、各页面组件。
const Terminal = lazy(() => import('./pages/Terminal'))
const Transfers = lazy(() => import('./pages/Transfers'))
const McpLogs = lazy(() => import('./pages/McpLogs'))
const TerminalWindowPage = lazy(() => import('./pages/TerminalWindow'))
import { useTerminalStore, type SplitPane } from './stores/terminalStore'
import { useUpdateStore } from './stores/updateStore'
import { ZmodemHandler } from './components/ZmodemHandler'
// 设置弹窗提升到全局层：驾驶舱布局隐藏侧边栏后仍可打开设置
const SettingsPanel = lazy(() => import('./components/SettingsPanel'))
import { invoke } from '@tauri-apps/api/core'
import { connectSsh, toSSHConnection } from './services/ssh'
import AuthQuestionListener from './components/AuthQuestionListener'
import { listen } from '@tauri-apps/api/event'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { readText as readClipboardText } from '@tauri-apps/plugin-clipboard-manager'
import './styles/global.css'

const { Content } = Layout

const SESSION_STORAGE_KEY = 'iterminal_saved_sessions'

interface SavedSession {
  connectionId: string
  rootPane: SplitPane
  savedAt: number
}

function MenuActionHandler() {
  const navigate = useNavigate()
  const setSettingsVisible = useTerminalStore(s => s.setSettingsVisible)
  const [aboutVisible, setAboutVisible] = useState(false)

  useEffect(() => {
    const unlisten = listen<string>('menu-action', (event) => {
      const action = event.payload
      switch (action) {
        case 'new-connection':
          navigate('/connections')
          break
        case 'import-connections':
          window.dispatchEvent(new CustomEvent('import-connections'))
          break
        case 'export-connections':
          window.dispatchEvent(new CustomEvent('export-connections'))
          break
        case 'open-settings':
          setSettingsVisible(true)
          break
        case 'copy':
          document.execCommand('copy')
          break
        case 'paste': {
            const activeElement = document.activeElement
            // xterm 终端有自己的粘贴处理（attachCustomKeyEventHandler），
            // 菜单加速键不要再重复处理，否则会导致内容粘贴两次
            if (activeElement && activeElement.classList.contains('xterm-helper-textarea')) {
              break
            }
            const isEditable = activeElement && (
              activeElement.tagName === 'INPUT' ||
              activeElement.tagName === 'TEXTAREA' ||
              (activeElement as HTMLElement).isContentEditable
            )
            if (isEditable) {
              readClipboardText().then(text => {
                if (text) {
                  document.execCommand('insertText', false, text)
                }
              }).catch(() => {})
            } else {
              document.execCommand('paste')
            }
            break
          }
        case 'select-all':
          document.execCommand('selectAll')
          break
        case 'toggle-fullscreen':
          getCurrentWindow().toggleMaximize()
          break
        case 'show-about':
          setAboutVisible(true)
          break
      }
    })

    return () => {
      unlisten.then(fn => fn())
    }
  }, [navigate, setSettingsVisible])

  if (!aboutVisible) return null

  return (
    <Modal
      open={aboutVisible}
      title="关于 iTerminal"
      onCancel={() => setAboutVisible(false)}
      footer={<Button onClick={() => setAboutVisible(false)}>关闭</Button>}
      width={400}
    >
      <div style={{ textAlign: 'center', padding: '16px 0' }}>
        <div style={{ fontSize: 48, marginBottom: 12 }}>🖥️</div>
        <div style={{ fontSize: 20, fontWeight: 'bold', marginBottom: 8 }}>iTerminal</div>
        <div style={{ color: 'var(--color-text-secondary)', marginBottom: 16 }}>
          SSH 连接管理器
        </div>
        <div style={{ color: 'var(--color-text-tertiary)', fontSize: 12 }}>
          一款现代化的 SSH 终端管理工具
        </div>
      </div>
    </Modal>
  )
}

/**
 * 从已保存的连接里找回凭据。connection-opened 事件不带密码（MCP 建连），
 * 但断线重连时需要凭据，缺失会报"未提供认证信息"。
 * 匹配顺序：id 精确匹配 → host+port+username 匹配。
 */
async function findSavedCredentials(conn: {
  id: string
  host: string
  port: number
  username: string
}): Promise<{ password?: string; keyFile?: string; group?: string; tags?: string[] } | undefined> {
  try {
    const { getConnections } = await import('./services/database')
    const all = await getConnections()
    return (
      all.find(c => c.id === conn.id) ||
      all.find(c => c.host === conn.host && c.port === conn.port && c.username === conn.username)
    )
  } catch {
    return undefined
  }
}

/**
 * 监听 MCP/API 发来的 connection-opened 事件，自动在 UI 中打开终端。
 *
 * 当外部 AI 通过 HTTP API 建立连接时，后端 emit 此事件，前端收到后：
 * 1. 若已存在则仅激活（避免重复）
 * 2. 若不存在则 get_shell → addConnection → 跳转终端页
 */
function McpConnectionHandler() {
  const navigate = useNavigate()
  const connectedConnections = useTerminalStore(s => s.connectedConnections)
  const addConnection = useTerminalStore(s => s.addConnection)
  const setActiveConnection = useTerminalStore(s => s.setActiveConnection)

  useEffect(() => {
    const unlisten = listen<{ connectionId: string; connection: { id: string; name: string; host: string; port: number; username: string } }>(
      'connection-opened',
      async (event) => {
        const { connectionId, connection: conn } = event.payload

        // 防重复：store 中已有则仅激活
        const existing = connectedConnections.find(c => c.connectionId === connectionId)
        if (existing) {
          setActiveConnection(connectionId)
          navigate('/terminal')
          return
        }

        try {
          // AI 建立的连接已有 SSH session 但没 shell，补创建
          const shellId = await invoke<string>('get_shell', { id: connectionId })
          // 从保存的连接里找回凭据，断线重连要用（事件本身不带密码）
          const saved = await findSavedCredentials(conn)
          addConnection({
            id: conn.id,
            name: conn.name,
            host: conn.host,
            port: conn.port,
            username: conn.username,
            password: saved?.password,
            keyFile: saved?.keyFile,
            group: saved?.group || '',
            tags: saved?.tags || [],
            status: 'online',
          }, shellId)
          navigate('/terminal')
        } catch (e) {
          console.error('[MCP] Failed to auto-open terminal:', e)
        }
      }
    )

    return () => { unlisten.then(fn => fn()) }
  }, [navigate, connectedConnections, addConnection, setActiveConnection])

  // MCP 后台保存的连接（iter_save_connection）直接写 DB，前端 store 不知情；
  // 收到 connections-changed 后从 DB 重载，连接管理页实时显示
  useEffect(() => {
    const unlisten = listen('connections-changed', async () => {
      try {
        const { getConnections } = await import('./services/database')
        const list = await getConnections()
        const prev = useTerminalStore.getState().allConnections
        // 保留既有在线状态（DB 里不存 status），避免连接中的卡片闪烁成离线
        useTerminalStore.getState().setAllConnections(
          list.map(c => {
            const p = prev.find(x => x.id === c.id)
            return p ? { ...c, status: p.status } : c
          })
        )
      } catch (e) {
        console.error('[MCP] Failed to reload connections:', e)
      }
    })
    return () => { unlisten.then(fn => fn()) }
  }, [])

  return null
}

function SessionRestorer() {
  const [savedSessions, setSavedSessions] = useState<SavedSession[]>([])
  const [restoreModalVisible, setRestoreModalVisible] = useState(false)
  const [restoring, setRestoring] = useState(false)
  const restoreConnection = useTerminalStore(s => s.restoreConnection)
  const allConnections = useTerminalStore(s => s.allConnections)
  const connectedConnections = useTerminalStore(s => s.connectedConnections)

  useEffect(() => {
    const saved = localStorage.getItem(SESSION_STORAGE_KEY)
    if (saved) {
      try {
        const sessions: SavedSession[] = JSON.parse(saved)
        const recentSessions = sessions.filter(s => Date.now() - s.savedAt < 24 * 60 * 60 * 1000)
        if (recentSessions.length > 0) {
          setSavedSessions(recentSessions)
          setRestoreModalVisible(true)
        } else {
          // 所有会话都已过期，清除 localStorage 避免下次启动再次读取
          localStorage.removeItem(SESSION_STORAGE_KEY)
        }
      } catch {
        localStorage.removeItem(SESSION_STORAGE_KEY)
      }
    }
  }, [])

  const handleRestore = async () => {
    setRestoring(true)
    let restored = 0
    for (const session of savedSessions) {
      try {
        // 校验该连接是否已在连接 tab 中
        if (connectedConnections.some(c => c.connectionId === session.connectionId)) {
          message.warning(`连接 "${session.connectionId}" 已在标签页中，跳过恢复`)
          continue
        }

        const conn = allConnections.find(c => c.id === session.connectionId)
        if (!conn) {
          console.error(`恢复连接失败: 未找到连接 ${session.connectionId}`)
          continue
        }

        await connectSsh(conn.id, toSSHConnection(conn))

        // 先获取所有新的 shellId，再 restoreConnection，避免 Terminal 初始化时用到旧的 shellId
        const sessions = getAllSessionsFromPane(session.rootPane)
        const shellIdMap: Record<string, string> = {}
        for (const s of sessions) {
          const newShellId = await invoke<string>('get_shell', { id: conn.id })
          shellIdMap[s.id] = newShellId
        }

        const updatePaneShellIds = (pane: SplitPane): SplitPane => ({
          ...pane,
          sessions: pane.sessions.map(s => ({
            ...s,
            shellId: shellIdMap[s.id] || s.shellId,
          })),
          children: pane.children?.map(updatePaneShellIds),
        })
        const updatedRootPane = updatePaneShellIds(session.rootPane)

        restoreConnection(conn, updatedRootPane)

        restored++
      } catch (err) {
        console.error(`恢复连接失败:`, err)
      }
    }
    setRestoring(false)
    setRestoreModalVisible(false)
    localStorage.removeItem(SESSION_STORAGE_KEY)
    if (restored > 0) {
      message.success(`已恢复 ${restored} 个连接`)
    }
  }

  const handleSkip = () => {
    setRestoreModalVisible(false)
    localStorage.removeItem(SESSION_STORAGE_KEY)
  }

  if (!restoreModalVisible) return null

  return (
    <Modal
      open={restoreModalVisible}
      title="恢复上次会话"
      onCancel={handleSkip}
      footer={
        <Space>
          <Button onClick={handleSkip}>跳过</Button>
          <Button type="primary" loading={restoring} onClick={handleRestore}>
            恢复连接
          </Button>
        </Space>
      }
      width={500}
    >
      <p style={{ marginBottom: 16 }}>检测到上次未关闭的连接，是否重新连接？</p>
      <div style={{ maxHeight: 300, overflow: 'auto' }}>
        {savedSessions.map(s => {
          const conn = allConnections.find(c => c.id === s.connectionId)
          const alreadyConnected = connectedConnections.some(c => c.connectionId === s.connectionId)
          return (
            <div key={s.connectionId} style={{ padding: '8px 12px', background: 'var(--color-bg-container)', borderRadius: 4, marginBottom: 8, opacity: alreadyConnected ? 0.5 : 1 }}>
              <div style={{ fontWeight: 500, display: 'flex', alignItems: 'center', gap: 8 }}>
                {conn?.name || s.connectionId}
                {alreadyConnected && <span style={{ fontSize: 11, color: 'var(--color-primary)', border: '1px solid var(--color-primary)', padding: '0 6px', borderRadius: 4 }}>已连接</span>}
              </div>
              <div style={{ fontSize: 12, color: 'var(--color-text-tertiary)' }}>
                {conn ? `${conn.username}@${conn.host}:${conn.port}` : '连接信息缺失'}
              </div>
            </div>
          )
        })}
      </div>
    </Modal>
  )
}

function getAllSessionsFromPane(pane: SplitPane): Array<{ id: string; connectionId: string }> {
  const sessions: Array<{ id: string; connectionId: string }> = []
  const traverse = (p: SplitPane) => {
    for (const s of p.sessions) {
      sessions.push({ id: s.id, connectionId: s.connectionId })
    }
    if (p.children) {
      p.children.forEach(traverse)
    }
  }
  traverse(pane)
  return sessions
}

function SessionSaver() {
  const connectedConnections = useTerminalStore(s => s.connectedConnections)
  const savedRef = useRef(false)
  const isClosing = useRef(false)

  useEffect(() => {
    const appWindow = getCurrentWindow()
    let unlisten: (() => void) | null = null

    // 使用 onCloseRequested 阻止默认关闭行为，确保异步清理完成后再关闭窗口
    appWindow.onCloseRequested(async (event) => {
      event.preventDefault()
      if (isClosing.current) return
      isClosing.current = true
      
      if (connectedConnections.length > 0 && !savedRef.current) {
        // 保存前清除 shellId，避免恢复时用到已失效的后端 shell 标识
        const clearShellIds = (pane: SplitPane): SplitPane => ({
          ...pane,
          sessions: pane.sessions.map(s => ({ ...s, shellId: '' })),
          children: pane.children?.map(clearShellIds),
        })
        const sessions: SavedSession[] = connectedConnections.map(conn => ({
          connectionId: conn.connectionId,
          rootPane: clearShellIds(conn.rootPane),
          savedAt: Date.now(),
        }))
        localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(sessions))
        savedRef.current = true
      }
      
      for (const conn of connectedConnections) {
        await invoke('disconnect_ssh', { id: conn.connectionId }).catch(() => {})
      }
      
      await appWindow.destroy().catch(() => {})
    }).then(fn => {
      unlisten = fn
    })

    return () => {
      if (unlisten) unlisten()
    }
  }, [connectedConnections])

  return null
}

// 页面切换动画包装组件
function AnimatedPage({ show, children, padding = false }: { show: boolean; children: React.ReactNode; padding?: boolean }) {
  return (
    <div
      className={padding ? 'classic-padded-page' : undefined}
      style={{
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        display: 'flex',
        flexDirection: 'column',
        padding: padding ? 16 : 0,
        overflow: padding ? 'auto' : 'hidden',
        opacity: show ? 1 : 0,
        transform: show ? 'translateY(0) scale(1)' : 'translateY(10px) scale(0.995)',
        transition: 'opacity 0.3s cubic-bezier(0.4, 0, 0.2, 1), transform 0.3s cubic-bezier(0.4, 0, 0.2, 1)',
        pointerEvents: show ? 'auto' : 'none',
        zIndex: show ? 1 : 0,
      }}
    >
      {/* 顶部留白（16px，侧栏收起时 40px）用作窗口拖拽区，见 global.css .classic-top-drag-strip */}
      {padding && <div className="classic-top-drag-strip" data-tauri-drag-region />}
      {children}
    </div>
  )
}

// 页面懒加载时的占位（居中 Spin）。
function PageSpin() {
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%' }}>
      <Spin />
    </div>
  )
}

// 主内容组件 - 处理终端的持久化
// 采用 mount-on-first-visit：首次访问某路由才挂载对应页面，之后保持挂载（用 CSS 显隐）。
// 这样启动停在连接列表页时不会解析 xterm/面板等重型代码，显著降低启动内存；
// 一旦访问过终端页即保持挂载，之后切换不会重连，体验与改动前一致。
function MainContent() {
  const location = useLocation()
  const layoutMode = useTerminalStore(s => s.layoutMode)
  const [visited, setVisited] = useState<Set<string>>(new Set(['/connections']))

  useEffect(() => {
    setVisited(prev => prev.has(location.pathname)
      ? prev
      : new Set(prev).add(location.pathname))
  }, [location.pathname])

  return (
    <Content style={{
      margin: 0,
      padding: 0,
      background: 'var(--color-bg-container)',
      overflow: 'hidden',
      flex: 1,
      display: 'flex',
      flexDirection: 'column',
      position: 'relative'
    }}>
      {/* 终端组件：首次进入 /terminal 才挂载，之后保持挂载，用 CSS 控制显示/隐藏 */}
      {visited.has('/terminal') && (
        <AnimatedPage show={location.pathname === '/terminal'}>
          <Suspense fallback={<PageSpin />}>
            <Terminal />
          </Suspense>
        </AnimatedPage>
      )}

      {/* 连接管理组件始终挂载（首屏），用 CSS 控制显示/隐藏 */}
      <AnimatedPage show={location.pathname === '/connections'} padding>
        <Connections />
      </AnimatedPage>

      {visited.has('/transfers') && (
        <AnimatedPage show={location.pathname === '/transfers'} padding>
          <Suspense fallback={<PageSpin />}>
            <Transfers />
          </Suspense>
        </AnimatedPage>
      )}

      {visited.has('/logs') && (
        <AnimatedPage show={location.pathname === '/logs'} padding>
          <Suspense fallback={<PageSpin />}>
            <McpLogs />
          </Suspense>
        </AnimatedPage>
      )}

      {/* 路由仅用于 URL 导航 */}
      <Routes>
        {/* 启动页跟随布局设置：驾驶舱直接进入终端页（驾驶舱即整个工作区） */}
        <Route path="/" element={<Navigate to={layoutMode === 'cockpit' ? '/terminal' : '/connections'} replace />} />
        <Route path="/connections" element={null} />
        <Route path="/transfers" element={null} />
        <Route path="/logs" element={null} />
        <Route path="/terminal" element={null} />
      </Routes>

    </Content>
  )
}

function App() {
  return (
    <HashRouter>
      <Routes>
        <Route path="/terminal-window" element={
          <Suspense fallback={<PageSpin />}>
            <TerminalWindowPage />
          </Suspense>
        } />
        <Route path="/*" element={<MainApp />} />
      </Routes>
    </HashRouter>
  )
}

function MainApp() {
  // 驾驶舱布局：终端页时驾驶舱接管整个窗口（隐藏全局侧边栏/底栏，保留窗口标题栏）
  const layoutMode = useTerminalStore(s => s.layoutMode)
  const settingsVisible = useTerminalStore(s => s.settingsVisible)
  const sidebarCollapsed = useTerminalStore(s => s.sidebarCollapsed)
  const setSidebarCollapsed = useTerminalStore(s => s.setSidebarCollapsed)
  const location = useLocation()
  const cockpitTakesOver = layoutMode === 'cockpit' && location.pathname === '/terminal'
  const isMac = typeof navigator !== 'undefined' && navigator.platform.toUpperCase().indexOf('MAC') >= 0

  useEffect(() => {
    void useUpdateStore.getState().initOnStartup()
  }, [])

  return (
    <>
      <SessionRestorer />
      <AuthQuestionListener />
      <SessionSaver />
      <MenuActionHandler />
      <McpConnectionHandler />
      <ZmodemHandler />
      <Suspense fallback={null}>
        <SettingsPanel visible={settingsVisible} onClose={() => useTerminalStore.getState().setSettingsVisible(false)} />
      </Suspense>
      <Layout
        className={cockpitTakesOver ? undefined : 'classic-shell'}
        style={{
          height: '100vh',
          background: cockpitTakesOver ? 'var(--color-bg-container)' : undefined,
          position: 'relative',
          zIndex: 1,
          display: 'flex',
          flexDirection: 'row',
          overflow: 'hidden',
        }}
      >
        {!cockpitTakesOver && <Sidebar />}

        <div
          className={
            cockpitTakesOver
              ? undefined
              : `classic-main-card${sidebarCollapsed ? ' classic-main-card--collapsed' : ''}${isMac ? ' classic-main-card--mac' : ''}`
          }
          style={
            cockpitTakesOver
              ? { flex: 1, minWidth: 0, height: '100%', display: 'flex', flexDirection: 'column', overflow: 'hidden' }
              : undefined
          }
        >
          {!cockpitTakesOver && sidebarCollapsed && (
            <Tooltip title="展开侧栏" placement="right">
              <button
                type="button"
                className="classic-sidebar-toggle classic-floating-expand-btn"
                onClick={() => setSidebarCollapsed(false)}
              >
                <MenuUnfoldOutlined style={{ fontSize: 14 }} />
              </button>
            </Tooltip>
          )}
          <MainContent />
        </div>
      </Layout>
    </>
  )
}

export default App