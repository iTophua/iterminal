import { useState, useEffect, useRef } from 'react'
import { useNavigate, useLocation } from 'react-router-dom'
import { Alert, Button, Input, Space, Tag, Modal, Form, Select, Typography, App, Checkbox, Row, Col, Radio, Dropdown } from 'antd'
import { PlusOutlined, SearchOutlined, DeleteOutlined, EditOutlined, PlayCircleOutlined, CheckCircleOutlined, CloseCircleOutlined, EnvironmentOutlined, KeyOutlined, CopyOutlined, ImportOutlined, LoadingOutlined, ExportOutlined, UploadOutlined, FolderOpenOutlined, SwapOutlined, CheckSquareOutlined, DesktopOutlined, CloudOutlined, DatabaseOutlined, ContainerOutlined, InboxOutlined, CodeOutlined, ThunderboltOutlined, FileTextOutlined, DownOutlined } from '@ant-design/icons'
import { invoke } from '@tauri-apps/api/core'
import { connectSsh, testConnection, toSSHConnection, HostKeyDeclinedError } from '../services/ssh'
import SshConfigImport from '../components/SshConfigImport'
import BatchExecModal from '../components/BatchExecModal'
import { ConnectionColorPicker, ConnectionDot } from '../components/ConnectionDot'

/** 连接表单的认证方式单选。老数据没存认证方式时，按有没有私钥文件推断 */
type AuthType = 'password' | 'key' | 'agent'
const authTypeOf = (conn: Pick<Connection, 'authMethod' | 'keyFile'>): AuthType =>
  conn.authMethod === 'agent' ? 'agent' : conn.authMethod === 'publickey' || conn.keyFile ? 'key' : 'password'
const authMethodOf = (type: AuthType): NonNullable<Connection['authMethod']> =>
  type === 'agent' ? 'agent' : type === 'key' ? 'publickey' : 'password'
import { open, save } from '@tauri-apps/plugin-dialog'
import { useTerminalStore, Connection } from '../stores/terminalStore'
import { useHistoryStore } from '../stores/historyStore'
import { PORT_CHECK_CONFIG } from '../config/constants'
import { generateUniqueId } from '../types/shared'
import { EllipsisText } from '../components/EllipsisText'
import { 
  saveConnection, 
  deleteConnection as deleteConnectionFromDb,
  importConnections,
  exportConnections,
  getConnections,
  readImportFile,
  recordConnectionHistory,
  getRecentConnections,
  updateConnectionOrder
} from '../services/database'
import { writeTextFile } from '@tauri-apps/plugin-fs'

type TestResult = 'success' | 'failed' | null

// 分组图标映射
const GROUP_ICONS: Record<string, React.ReactNode> = {
  '生产环境': <DatabaseOutlined />,
  '开发环境': <CodeOutlined />,
  '测试环境': <ContainerOutlined />,
  '默认': <CloudOutlined />,
}

// 分组强调色 - 使用 CSS 变量，卡片通过 group-accent-* 类定义 --group-accent-color
const GROUP_ACCENT_COLORS: Record<string, string> = {
  '生产环境': 'var(--group-accent-color)',
  '开发环境': 'var(--group-accent-color)',
  '测试环境': 'var(--group-accent-color)',
  '默认': 'var(--color-primary)',
}

// 服务器类型图标
function getServerIcon() {
  // 可根据主机名或标签推断，默认用桌面图标
  return <DesktopOutlined />
}

// 获取分组CSS类名
function getGroupClass(group: string): string {
  const map: Record<string, string> = {
    '生产环境': 'group-accent-production',
    '开发环境': 'group-accent-development',
    '测试环境': 'group-accent-test',
  }
  return map[group] || 'group-accent-default'
}

function Connections() {
  const navigate = useNavigate()
  const location = useLocation()
  const { modal, message } = App.useApp()
  const [searchText, setSearchText] = useState('')
  const [isModalOpen, setIsModalOpen] = useState(false)
  const [editingConnection, setEditingConnection] = useState<Connection | null>(null)
  const [form] = Form.useForm()
  const [selectedGroup, setSelectedGroup] = useState<string>('全部')
  const [testLoading, setTestLoading] = useState(false)
  const [testResult, setTestResult] = useState<TestResult>(null)
  const [testMessage, setTestMessage] = useState('')
  const [testCooldown, setTestCooldown] = useState(false)
  const [isQuickImportOpen, setIsQuickImportOpen] = useState(false)
  const [quickImportText, setQuickImportText] = useState('')
  const [quickImportGroup, setQuickImportGroup] = useState<string>('默认')
  const [recentConnections, setRecentConnections] = useState<Connection[]>([])
  const [isExportModalOpen, setIsExportModalOpen] = useState(false)
  const [selectedExportIds, setSelectedExportIds] = useState<string[]>([])
  const [exportAll, setExportAll] = useState(true)
  const [includePassword, setIncludePassword] = useState(false)
  const [sshConfigOpen, setSshConfigOpen] = useState(false)
  const [authType, setAuthType] = useState<AuthType>('password')
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [batchGroup, setBatchGroup] = useState<string>('')
  const [isBatchGroupModalOpen, setIsBatchGroupModalOpen] = useState(false)
  const [isBatchExecOpen, setIsBatchExecOpen] = useState(false)
  const [isBatchMode, setIsBatchMode] = useState(false)
  const [draggedId, setDraggedId] = useState<string | null>(null)
  const [dragOverId, setDragOverId] = useState<string | null>(null)
  const [dragPosition, setDragPosition] = useState<{ x: number; y: number } | null>(null)
  const [dropPosition, setDropPosition] = useState<'before' | 'after' | null>(null)
  const dragTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // 拖拽排序结束的那一下 click 要吞掉：pointerup 里已经把 isReorderMode 复位，
  // 随后浏览器派发的 click 拿到的是新闭包（isReorderMode=false），原来的守卫会放行，
  // 结果拖完一张卡片就直接发起 SSH 连接并跳到终端页（Chromium 系会把 click 重定向到被捕获元素）
  const suppressClickRef = useRef(false)
  const jsonFileInputRef = useRef<HTMLInputElement>(null)
  const testIdRef = useRef(0)
  const [isReorderMode, setIsReorderMode] = useState(false)
  const clearConnectionHistory = useHistoryStore(state => state.clearConnectionHistory)
  const [isDraggingActive, setIsDraggingActive] = useState(false)
  
  const connections = useTerminalStore(state => state.allConnections)
  const connectionsLoading = useTerminalStore(state => state.connectionsLoading)
  const setAllConnections = useTerminalStore(state => state.setAllConnections)
  const updateConnection = useTerminalStore(state => state.updateConnection)
  const updateConnectionStatus = useTerminalStore(state => state.updateConnectionStatus)
  const addNewConnection = useTerminalStore(state => state.addNewConnection)
  const removeConnection = useTerminalStore(state => state.removeConnection)
  const connectedConnections = useTerminalStore(state => state.connectedConnections)
  const addConnection = useTerminalStore(state => state.addConnection)
  
  const draggedConnection = draggedId ? connections.find(c => c.id === draggedId) : null

  // 使用 ref 存储最新值，避免 useEffect 依赖变化导致频繁重建
  const connectionsRef = useRef(connections)
  const connectedRef = useRef(connectedConnections)
  const checkingRef = useRef(false) // 防止并发检测

  // 同步最新值到 ref
  useEffect(() => {
    connectionsRef.current = connections
  }, [connections])

  useEffect(() => {
    connectedRef.current = connectedConnections
  }, [connectedConnections])

  const refreshRecentConnections = async () => {
    try {
      const recent = await getRecentConnections(6)
      setRecentConnections(recent)
    } catch (error) {
      console.error('[Connections] Failed to refresh recent connections:', error)
    }
  }

  // 导入 ssh config / JSON 文件后从数据库重新加载连接列表，避免要刷新页面才能看到新连接
  const refreshConnections = async () => {
    try {
      const conns = await getConnections()
      // 数据库里不存在线状态，整表替换前沿用旧状态，免得已连接/在线的卡片被打回「离线」
      const previousStatus = new Map(connectionsRef.current.map(conn => [conn.id, conn.status]))
      setAllConnections(conns.map(conn => ({ ...conn, status: previousStatus.get(conn.id) ?? conn.status })))
    } catch (error) {
      console.error('[Connections] Failed to reload connections:', error)
      message.error(`刷新连接列表失败: ${error}`)
    }
  }

  useEffect(() => {
    void refreshRecentConnections()
  }, [])

  useEffect(() => {
    return () => {
      if (dragTimerRef.current) {
        clearTimeout(dragTimerRef.current)
      }
    }
  }, [])

  useEffect(() => {
    const params = new URLSearchParams(location.search)
    const group = params.get('group')
    if (group) {
      setSelectedGroup(group)
    } else {
      setSelectedGroup('全部')
    }
  }, [location.search])


  // 端口探测 - 检测服务器在线状态（完全异步，不阻塞）
  // 优化：只在页面可见时检测，跳过已连接和正在连接的
  useEffect(() => {
    let cancelled = false
    let intervalId: ReturnType<typeof setInterval> | null = null

    const checkAllConnections = async () => {
      // 页面不可见时跳过检测
      if (document.hidden) return

      // 防止并发检测
      if (checkingRef.current) return
      checkingRef.current = true

      const conns = connectionsRef.current
      const connected = connectedRef.current

      // 过滤出需要检测的连接（跳过已连接的和正在连接中的）
      const toCheck = conns.filter(
        conn => !connected.some(c => c.connectionId === conn.id)
          && conn.status !== 'connecting'
      )

      if (toCheck.length === 0) {
        checkingRef.current = false
        return
      }

      // 并行检测所有连接
      const results = await Promise.all(
        toCheck.map(async conn => {
          try {
            const reachable = await invoke<boolean>('check_port_reachable', {
              host: conn.host,
              port: conn.port
            })
            return { id: conn.id, status: reachable ? 'online' : 'offline' } as const
          } catch (error) {
            console.error('[PortCheck] Failed:', conn.id, conn.host, error)
            return { id: conn.id, status: 'offline' } as const
          }
        })
      )

      // 批量更新状态（仅当状态真正变化时）
      if (!cancelled && results.length > 0) {
        setAllConnections(connectionsRef.current.map(c => {
          const result = results.find(r => r.id === c.id)
          if (result && result.status !== c.status) {
            return { ...c, status: result.status }
          }
          return c
        }))
      }

      checkingRef.current = false
    }

    // 页面可见性变化时检测
    const handleVisibilityChange = () => {
      if (!document.hidden) {
        void checkAllConnections()
      }
    }

    // 初始检测
    void checkAllConnections()

    // 使用配置的检测间隔
    intervalId = setInterval(() => {
      if (!document.hidden) {
        void checkAllConnections()
      }
    }, PORT_CHECK_CONFIG.CHECK_INTERVAL)

    // 监听页面可见性变化
    document.addEventListener('visibilitychange', handleVisibilityChange)

    return () => {
      cancelled = true
      if (intervalId) clearInterval(intervalId)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
  }, [setAllConnections]) // setAllConnections 是 store action，引用稳定，仍只在挂载时运行一次


  const searchQuery = searchText.trim().toLowerCase()
  const filteredConnections = connections.filter(conn => {
    const matchGroup = selectedGroup === '全部' || conn.group === selectedGroup
    const matchSearch = !searchQuery ||
      conn.name.toLowerCase().includes(searchQuery) ||
      conn.host.toLowerCase().includes(searchQuery) ||
      conn.tags.some(tag => tag.toLowerCase().includes(searchQuery))
    return matchGroup && matchSearch
  })

  const handleAdd = () => {
    setEditingConnection(null)
    form.resetFields()
    form.setFieldsValue({ group: selectedGroup === '全部' ? '默认' : selectedGroup, port: 22 })
    setAuthType('password')
    setTestResult(null)
    setTestMessage('')
    setIsModalOpen(true)
  }

  const handleEdit = (e: React.MouseEvent, conn: Connection) => {
    e.stopPropagation()
    setEditingConnection(conn)
    form.setFieldsValue(conn)
    setAuthType(authTypeOf(conn))
    setTestResult(null)
    setTestMessage('')
    setIsModalOpen(true)
  }

  const handleCopyConfig = (e: React.MouseEvent, conn: Connection) => {
    e.stopPropagation()
    setEditingConnection(null)
    form.setFieldsValue({
      ...conn,
      name: `${conn.name} (副本)`
    })
    setAuthType(authTypeOf(conn))
    setTestResult(null)
    setTestMessage('')
    setIsModalOpen(true)
  }

  const handleQuickCopy = (e: React.MouseEvent, text: string, label: string) => {
    e.stopPropagation()
    void navigator.clipboard.writeText(text)
    message.success(`已复制${label}`)
  }

  const handleDelete = async (e: React.MouseEvent, id: string, name: string) => {
    e.stopPropagation()
    modal.confirm({
      title: '确认删除',
      content: `确定要删除连接「${name}」吗？此操作不可恢复。`,
      okText: '删除',
      okType: 'danger',
      cancelText: '取消',
      onOk: async () => {
        try {
          await deleteConnectionFromDb(id)
          clearConnectionHistory(id)
          removeConnection(id)
          message.success('连接已删除')
          window.dispatchEvent(new CustomEvent('connections-updated'))
        } catch (error) {
          message.error(`删除失败: ${error}`)
        }
      }
    })
  }

  const handleBatchDelete = () => {
    if (selectedIds.length === 0) return
    
    modal.confirm({
      title: '批量删除',
      content: `确定要删除选中的 ${selectedIds.length} 个连接吗？此操作不可恢复。`,
      okText: '删除',
      okType: 'danger',
      cancelText: '取消',
      onOk: async () => {
        try {
          for (const id of selectedIds) {
            await deleteConnectionFromDb(id)
            clearConnectionHistory(id)
          }
          setAllConnections(connectionsRef.current.filter(c => !selectedIds.includes(c.id)))
          setSelectedIds([])
          message.success(`已删除 ${selectedIds.length} 个连接`)
          window.dispatchEvent(new CustomEvent('connections-updated'))
        } catch (error) {
          message.error(`删除失败: ${error}`)
        }
      }
    })
  }

  const handleBatchChangeGroup = async () => {
    if (selectedIds.length === 0 || !batchGroup) return
    
    try {
      for (const id of selectedIds) {
        const conn = connectionsRef.current.find(c => c.id === id)
        if (conn) {
          const updated = { ...conn, group: batchGroup }
          await saveConnection(updated)
        }
      }
      setAllConnections(connectionsRef.current.map(c => 
        selectedIds.includes(c.id) ? { ...c, group: batchGroup } : c
      ))
      setSelectedIds([])
      setIsBatchGroupModalOpen(false)
      setBatchGroup('')
      message.success(`已将 ${selectedIds.length} 个连接移至「${batchGroup}」`)
      window.dispatchEvent(new CustomEvent('connections-updated'))
    } catch (error) {
      message.error(`操作失败: ${error}`)
    }
  }

  const handleSelectAll = () => {
    if (selectedIds.length === filteredConnections.length) {
      setSelectedIds([])
    } else {
      setSelectedIds(filteredConnections.map(c => c.id))
    }
  }

  const handleDragStart = (connId: string) => {
    setDraggedId(connId)
  }

  const handleDragEnd = async () => {
    if (draggedId && dragOverId && dropPosition) {
      const draggedIndex = connections.findIndex(c => c.id === draggedId)
      const overIndex = connections.findIndex(c => c.id === dragOverId)
      
      if (draggedIndex !== -1 && overIndex !== -1) {
        const newConnections = [...connections]
        const [draggedItem] = newConnections.splice(draggedIndex, 1)
        
        const adjustedIndex = draggedIndex < overIndex ? overIndex - 1 : overIndex
        const insertIndex = dropPosition === 'after' ? adjustedIndex + 1 : adjustedIndex
        
        newConnections.splice(insertIndex, 0, draggedItem)
        setAllConnections(newConnections)
        
        const order = newConnections.map((conn, index) => ({
          id: conn.id,
          sortOrder: index
        }))
        await updateConnectionOrder(order)
      }
    }
    setDraggedId(null)
    setDragOverId(null)
    setDragPosition(null)
    setDropPosition(null)
  }

  const handlePointerDown = (connId: string, e: React.PointerEvent) => {
    if (e.button !== 0) return
    if (isBatchMode) return
    
    if (dragTimerRef.current) {
      clearTimeout(dragTimerRef.current)
    }
    
    setIsDraggingActive(true)
    
    ;(e.target as HTMLElement).setPointerCapture(e.pointerId)
    
    dragTimerRef.current = setTimeout(() => {
      setIsReorderMode(true)
      handleDragStart(connId)
      setDragPosition({ x: e.clientX, y: e.clientY })
    }, 500)
  }

  const handlePointerUp = (e: React.PointerEvent) => {
    if (dragTimerRef.current) {
      clearTimeout(dragTimerRef.current)
      dragTimerRef.current = null
    }
    setIsDraggingActive(false)
    if (isReorderMode) {
      suppressClickRef.current = true
      void handleDragEnd()
      setIsReorderMode(false)
    }
    try {
      ;(e.target as HTMLElement).releasePointerCapture(e.pointerId)
    } catch {
      // 指针捕获已释放或指针已失效时 releasePointerCapture 会抛错，无需处理
    }
  }

  const handlePointerMove = (e: React.PointerEvent) => {
    if (!isDraggingActive) return
    
    e.preventDefault()
    
    if (!isReorderMode || !draggedId) return
    
    setDragPosition({ x: e.clientX, y: e.clientY })
    
    const element = document.elementFromPoint(e.clientX, e.clientY)
    const card = element?.closest('[data-connection-id]')
    if (card) {
      const connId = card.getAttribute('data-connection-id')
      if (connId && connId !== draggedId) {
        const rect = (card as HTMLElement).getBoundingClientRect()
        const midY = rect.top + rect.height / 2
        setDropPosition(e.clientY < midY ? 'before' : 'after')
        setDragOverId(connId)
      } else {
        setDragOverId(null)
        setDropPosition(null)
      }
    } else {
      setDragOverId(null)
      setDropPosition(null)
    }
  }

  const handleSubmit = async (values: Partial<Connection>) => {
    const port = typeof values.port === 'string' ? parseInt(values.port, 10) || 22 : values.port || 22
    
    try {
      if (editingConnection) {
        const updated = { ...editingConnection, ...values, port, authMethod: authMethodOf(authType) }
        await saveConnection(updated)
        updateConnection(updated)
        message.success('连接已更新')
      } else {
        const newConn: Connection = {
          id: generateUniqueId(),
          name: values.name || '',
          host: values.host || '',
          port,
          username: values.username || '',
          password: values.password,
          keyFile: values.keyFile,
          keyPassphrase: values.keyPassphrase,
          authMethod: authMethodOf(authType),
          jumpHostId: values.jumpHostId,
          group: values.group || '默认',
          tags: values.tags || [],
          color: values.color,
          status: 'offline'
        }
        await saveConnection(newConn)
        addNewConnection(newConn)
        message.success('连接已添加')
      }
      setIsModalOpen(false)
      window.dispatchEvent(new CustomEvent('connections-updated'))
    } catch (error) {
      message.error(`保存失败: ${error}`)
    }
  }
  const handleTestConnection = async () => {
    if (testCooldown) return

    if (testLoading) {
      testIdRef.current += 1
      setTestLoading(false)
      setTestResult('failed')
      setTestMessage('测试已取消')
      setTestCooldown(true)
      setTimeout(() => setTestCooldown(false), 1500)
      return
    }

    const currentTestId = ++testIdRef.current

    try {
      const values = await form.validateFields(['host', 'port', 'username', 'password', 'keyFile', 'keyPassphrase', 'jumpHostId'])
      const port = typeof values.port === 'string' ? parseInt(values.port, 10) || 22 : values.port || 22

      setTestLoading(true)
      setTestResult(null)
      setTestMessage('')

      const result = await testConnection({
        host: values.host,
        port,
        username: values.username,
        password: values.password || null,
        keyFile: values.keyFile || null,
        keyPassphrase: values.keyPassphrase || null,
        authMethod: authMethodOf(authType),
        jumpHostId: values.jumpHostId || null,
      })

      if (testIdRef.current !== currentTestId) return

      if (result) {
        setTestResult('success')
        setTestMessage('连接成功')
      } else {
        setTestResult('failed')
        setTestMessage('连接失败：认证失败')
      }
    } catch (error) {
      if (testIdRef.current !== currentTestId) return
      setTestResult('failed')
      setTestMessage(error instanceof HostKeyDeclinedError ? '已取消：未信任该主机的密钥' : `连接失败：${error}`)
    } finally {
      if (testIdRef.current === currentTestId) {
        setTestLoading(false)
      }
    }
  }

  const isConnected = (connId: string) => {
    return connectedConnections.some(c => c.connectionId === connId)
  }

  const handleConnect = async (conn: Connection) => {
    if (isConnected(conn.id)) {
      void navigate('/terminal')
      return
    }

    if (conn.status === 'connecting') return

    updateConnectionStatus(conn.id, 'connecting')
    
    message.info(`正在连接 ${conn.name}...`)

    try {
      await connectSsh(conn.id, toSSHConnection(conn))

      const shellId = await invoke<string>('get_shell', { id: conn.id })

      updateConnectionStatus(conn.id, 'online')

      addConnection(conn, shellId)
      
      await recordConnectionHistory(conn.id)
      await refreshRecentConnections()

      message.success(`已连接到 ${conn.name}`)
      void navigate('/terminal')
    } catch (error) {
      console.error('[Connections] Connection failed:', error)
      updateConnectionStatus(conn.id, 'offline')
      if (error instanceof HostKeyDeclinedError) return
      message.error(`连接失败: ${error}`)
    }
  }

  // 整卡点击（鼠标便利）：批量模式切换选择，否则连接（或打开已连接会话）；键盘走卡片内原生按钮
  const handleCardActivate = (conn: Connection) => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false
      return
    }
    if (isReorderMode) return
    if (isBatchMode) {
      setSelectedIds(prev =>
        prev.includes(conn.id) ? prev.filter(id => id !== conn.id) : [...prev, conn.id]
      )
    } else if (conn.status !== 'connecting') {
      void handleConnect(conn)
    }
  }


  const groupOptions = [
    { value: '生产环境', label: '生产环境' },
    { value: '开发环境', label: '开发环境' },
    { value: '测试环境', label: '测试环境' },
    { value: '默认', label: '默认' },
  ]

  // 解析快速导入文本
  const parseQuickImportText = (text: string): Partial<Connection> | null => {
    const trimmed = text.trim()
    const result: Partial<Connection> = {}

    // 尝试解析 SSH URL 格式: ssh://user@host:port 或 user@host
    const sshUrlMatch = trimmed.match(/^ssh:\/\/([^@]+)@([^:]+)(?::(\d+))?$/)
    if (sshUrlMatch) {
      result.username = sshUrlMatch[1]
      result.host = sshUrlMatch[2]
      result.port = sshUrlMatch[3] ? parseInt(sshUrlMatch[3], 10) : 22
      result.name = result.host
      return result
    }

    // 尝试解析 user@host 格式
    const userHostMatch = trimmed.match(/^([^@]+)@([^:\s]+)(?::(\d+))?$/)
    if (userHostMatch && !trimmed.includes('\n')) {
      result.username = userHostMatch[1]
      result.host = userHostMatch[2]
      result.port = userHostMatch[3] ? parseInt(userHostMatch[3], 10) : 22
      result.name = result.host
      return result
    }

    // 尝试解析一行格式: name|host|port|user|password
    const pipeMatch = trimmed.match(/^([^|]+)\|([^|]+)\|(\d+)\|([^|]+)(?:\|(.+))?$/)
    if (pipeMatch) {
      result.name = pipeMatch[1].trim()
      result.host = pipeMatch[2].trim()
      result.port = parseInt(pipeMatch[3], 10) || 22
      result.username = pipeMatch[4].trim()
      if (pipeMatch[5]) result.password = pipeMatch[5].trim()
      return result
    }

    // 原有的键值对格式解析
    const lines = trimmed.split('\n')

    for (const line of lines) {
      const colonIndex = line.indexOf(':')
      if (colonIndex === -1) continue

      const key = line.substring(0, colonIndex).trim()
      const value = line.substring(colonIndex + 1).trim()

      switch (key) {
        case '名称':
        case 'Name':
          result.name = value
          break
        case '地址':
        case '主机':
        case 'Host':
          result.host = value
          break
        case '端口':
        case 'Port':
          result.port = parseInt(value, 10) || 22
          break
        case '用户':
        case '用户名':
        case 'User':
        case 'Username':
          result.username = value
          break
        case '密码':
        case 'Password':
          result.password = value
          break
      }
    }

    // 验证必填字段
    if (!result.name || !result.host || !result.username) {
      return null
    }

    return result
  }

  // 快速导入保存
  const handleQuickImportSave = async (shouldConnect: boolean = false) => {
    const parsed = parseQuickImportText(quickImportText)
    
    if (!parsed) {
      message.error('格式错误，请检查输入内容')
      return
    }
    
    const newConn: Connection = {
      id: generateUniqueId(),
      name: parsed.name || '',
      host: parsed.host || '',
      port: parsed.port || 22,
      username: parsed.username || '',
      password: parsed.password,
      group: quickImportGroup,
      tags: [],
      status: 'offline'
    }
    
    try {
      await saveConnection(newConn)
      addNewConnection(newConn)
      setIsQuickImportOpen(false)
      setQuickImportText('')
      setQuickImportGroup('默认')
      message.success('连接已添加')
      window.dispatchEvent(new CustomEvent('connections-updated'))

      if (shouldConnect) {
        setTimeout(() => { void handleConnect(newConn) }, 50)
      }
    } catch (error) {
      message.error(`保存失败: ${error}`)
    }
  }

  const handleExportConnections = () => {
    if (connections.length === 0) {
      message.warning('没有可导出的连接')
      return
    }
    setSelectedExportIds(connections.map(c => c.id))
    setExportAll(true)
    setIncludePassword(false)
    setIsExportModalOpen(true)
  }

  const handleExportConfirm = async () => {
    const toExport = exportAll ? connections : connections.filter(c => selectedExportIds.includes(c.id))
    
    if (toExport.length === 0) {
      message.warning('请选择要导出的连接')
      return
    }

    try {
      const filePath = await save({
        title: '导出连接',
        defaultPath: `iterminal_connections_${new Date().toISOString().slice(0, 10)}.json`,
        filters: [{ name: 'JSON', extensions: ['json'] }],
      })
      
      if (!filePath) return
      
      const ids = toExport.map(c => c.id)
      const exportData = await exportConnections(ids, includePassword)
      await writeTextFile(filePath, exportData)
      setIsExportModalOpen(false)
      message.success(
        includePassword
          ? `已导出 ${toExport.length} 个连接（含明文密码，请妥善保管文件）`
          : `已导出 ${toExport.length} 个连接（不含密码）`
      )
    } catch (error) {
      message.error(`导出失败: ${error}`)
    }
  }

  const handleImportFile = async (file: File) => {
    try {
      const jsonData = await readImportFile(file)
      const count = await importConnections(jsonData, true)
      const conns = await getConnections()
      setAllConnections(conns)
      message.success(`成功导入 ${count} 个连接`)
      window.dispatchEvent(new CustomEvent('connections-updated'))
    } catch (error) {
      message.error(`导入失败: ${error}`)
    }
    return false
  }


  const hasActiveFilters = searchText.trim().length > 0 || selectedGroup !== '全部'

  // 清空搜索与分组筛选，回到完整列表
  const clearFilters = () => {
    setSearchText('')
    if (selectedGroup !== '全部') {
      setSelectedGroup('全部')
      // 分组来自 URL 查询参数，一并清掉，刷新后筛选状态才一致
      void navigate('/connections', { replace: true })
    }
  }

  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column' }}>
      <div style={{ marginBottom: 16, display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
        <Input
          aria-label="搜索连接"
          placeholder="搜索连接..."
          prefix={<SearchOutlined />}
          value={searchText}
          onChange={e => setSearchText(e.target.value)}
          style={{ flex: '1 1 180px', minWidth: 150, maxWidth: 320 }}
          allowClear
        />
        <Button type="primary" icon={<PlusOutlined />} onClick={handleAdd}>
          新建连接
        </Button>
        <Button
          icon={<CodeOutlined />}
          onClick={async () => {
            try {
              const shellId = await invoke<string>('open_local_shell', { cols: 80, rows: 24 })
              addConnection(
                {
                  id: `local-${Date.now()}`,
                  name: '本地终端',
                  host: 'localhost',
                  port: 0,
                  username: 'local',
                  group: '本地',
                  tags: [],
                  status: 'online',
                },
                shellId
              )
              void navigate('/terminal')
            } catch (err) {
              message.error(`启动本地终端失败: ${err}`)
            }
          }}
        >
          本地终端
        </Button>
        <Dropdown
          trigger={['click']}
          menu={{
            items: [
              {
                key: 'ssh-config',
                icon: <FileTextOutlined />,
                label: '导入 ~/.ssh/config',
                onClick: () => setSshConfigOpen(true),
              },
              {
                key: 'quick-import',
                icon: <ImportOutlined />,
                label: '快速导入',
                onClick: () => setIsQuickImportOpen(true),
              },
              {
                key: 'json-file',
                icon: <UploadOutlined />,
                label: '导入 JSON 文件',
                onClick: () => jsonFileInputRef.current?.click(),
              },
            ],
          }}
        >
          <Button icon={<ImportOutlined />}>
            导入 <DownOutlined style={{ fontSize: 10 }} />
          </Button>
        </Dropdown>
        <Button icon={<ExportOutlined />} onClick={handleExportConnections}>
          导出
        </Button>
        <input
          ref={jsonFileInputRef}
          type="file"
          accept=".json,application/json"
          aria-label="选择要导入的 JSON 文件"
          style={{ display: 'none' }}
          onChange={e => {
            const file = e.target.files?.[0]
            e.target.value = ''
            if (file) void handleImportFile(file)
          }}
        />
        <Button 
          type={isBatchMode ? 'primary' : 'default'}
          icon={<CheckSquareOutlined />} 
          onClick={() => {
            setIsBatchMode(!isBatchMode)
            if (isBatchMode) {
              setSelectedIds([])
            }
          }}
          style={{ marginLeft: 'auto' }}
        >
          {isBatchMode ? '退出批管理' : '批管理'}
        </Button>
      </div>

      <SshConfigImport
        open={sshConfigOpen}
        onOpenChange={setSshConfigOpen}
        onImported={() => void refreshConnections()}
      />

      {recentConnections.length > 0 && (
        <div style={{ 
          marginBottom: 12, 
          display: 'flex', 
          alignItems: 'center', 
          gap: 8,
          flexWrap: 'wrap'
        }}>
          <span style={{ 
            fontSize: 12, 
            color: 'var(--color-text-secondary)',
            fontWeight: 500
          }}>
            最近:
          </span>
          {recentConnections.slice(0, 6).map(conn => (
            <button
              key={conn.id}
              type="button"
              className="recent-chip"
              title={`连接到 ${conn.name}`}
              aria-label={`连接到 ${conn.name}（${conn.username}@${conn.host}:${conn.port}）`}
              onClick={() => handleConnect(conn)}
              style={{
                padding: '4px 10px',
                fontSize: 12,
                cursor: 'pointer',
                color: 'var(--color-text-secondary)',
              }}
            >
              {conn.name}
            </button>
          ))}
        </div>
      )}

      <div style={{ flex: 1, overflow: 'auto' }}>
        {connectionsLoading ? (
          <div style={{ 
            display: 'flex', 
            alignItems: 'center', 
            justifyContent: 'center',
            height: '100%',
            color: 'var(--color-text-tertiary)'
          }}>
            <LoadingOutlined style={{ fontSize: 24, marginRight: 8 }} />
            加载中...
          </div>
        ) : filteredConnections.length === 0 ? (
          <div className="empty-state">
            <div className="empty-state-icon">
              <InboxOutlined style={{ fontSize: 56, color: 'var(--color-text-quaternary)' }} />
            </div>
            <div className="empty-state-title">
              {hasActiveFilters ? '未找到匹配的连接' : '暂无连接'}
            </div>
            <div className="empty-state-desc">
              {hasActiveFilters
                ? '尝试更换搜索关键词，或清除筛选条件'
                : '创建您的第一个 SSH 连接，开始管理远程服务器'
              }
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, justifyContent: 'center' }}>
              <Button
                type="primary"
                icon={hasActiveFilters ? undefined : <PlusOutlined />}
                onClick={hasActiveFilters ? clearFilters : handleAdd}
                className="btn-primary-glow"
              >
                {searchText.trim() ? '清除搜索' : (selectedGroup !== '全部' ? '查看全部连接' : '新建连接')}
              </Button>
              {connections.length === 0 && !searchText.trim() && (
                <Button icon={<FileTextOutlined />} onClick={() => setSshConfigOpen(true)}>
                  导入 ~/.ssh/config
                </Button>
              )}
            </div>
          </div>
        ) : (
          <>
            {isBatchMode && (
              <div className="batch-toolbar" style={{
                marginBottom: 12,
                padding: '10px 14px',
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                gap: 8,
              }}>
                <span style={{ color: 'var(--color-primary)', fontWeight: 500 }}>
                  已选择 {selectedIds.length} 项
                </span>
                <Button 
                  size="small" 
                  onClick={handleSelectAll}
                  disabled={selectedIds.length === filteredConnections.length}
                >
                  全选
                </Button>
                <Button 
                  size="small" 
                  onClick={() => setSelectedIds([])}
                  disabled={selectedIds.length === 0}
                >
                  取消选择
                </Button>
                <Button 
                  size="small" 
                  icon={<SwapOutlined />}
                  onClick={() => setIsBatchGroupModalOpen(true)}
                  disabled={selectedIds.length === 0}
                >
                  调整分组
                </Button>
                <Button 
                  size="small" 
                  danger 
                  icon={<DeleteOutlined />}
                  onClick={handleBatchDelete}
                  disabled={selectedIds.length === 0}
                >
                  批量删除
                </Button>
                <Button
                  size="small"
                  icon={<ThunderboltOutlined />}
                  onClick={() => setIsBatchExecOpen(true)}
                  disabled={selectedIds.length === 0}
                >
                  批量执行
                </Button>
              </div>
            )}
            <div style={{ 
              display: 'grid', 
              gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))', 
              gap: 10,
              userSelect: isDraggingActive ? 'none' : 'auto',
              WebkitUserSelect: isDraggingActive ? 'none' : 'auto',
            }}>
              {filteredConnections.map(conn => (
                <div key={conn.id} style={{ position: 'relative', display: 'flex', flexDirection: 'column' }}>
                  {dragOverId === conn.id && dropPosition === 'before' && (
                    <div style={{
                      position: 'absolute',
                      top: -2,
                      left: 0,
                      right: 0,
                      height: 4,
                      background: 'var(--color-primary)',
                      borderRadius: 2,
                      zIndex: 10
                    }} />
                  )}
                  <div
                    data-connection-id={conn.id}
                    className={`connection-card ${getGroupClass(conn.group)} ${conn.status === 'connecting' ? 'connecting' : ''} ${isBatchMode && selectedIds.includes(conn.id) ? 'selected' : ''} card-list-enter`}
                    style={{
                      cursor: isReorderMode ? 'grabbing' : 'pointer',
                      opacity: draggedId === conn.id ? 0.35 : (conn.status === 'connecting' ? 0.88 : 1),
                      animationDelay: `${(filteredConnections.indexOf(conn) % 20) * 40}ms`,
                      display: 'flex',
                      flexDirection: 'column',
                      flex: 1,
                      minWidth: 0,
                    }}
                    onPointerDown={(e) => handlePointerDown(conn.id, e)}
                    onPointerUp={handlePointerUp}
                    onPointerMove={handlePointerMove}
                    onPointerCancel={handlePointerUp}
                    onPointerLeave={() => {
                      if (!isReorderMode && dragTimerRef.current) {
                        clearTimeout(dragTimerRef.current)
                        dragTimerRef.current = null
                        setIsDraggingActive(false)
                      }
                    }}
                    onClick={() => handleCardActivate(conn)}
                  >
                    <div style={{ padding: '12px 14px', display: 'flex', flexDirection: 'column', flex: 1 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 10 }}>
                        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, flex: 1, minWidth: 0 }}>
                          {isBatchMode && (
                            <Checkbox
                              checked={selectedIds.includes(conn.id)}
                              aria-label={`选择连接 ${conn.name}`}
                              onClick={(e) => e.stopPropagation()}
                              onChange={(e) => {
                                if (e.target.checked) {
                                  setSelectedIds(prev => [...prev, conn.id])
                                } else {
                                  setSelectedIds(prev => prev.filter(id => id !== conn.id))
                                }
                              }}
                            />
                          )}
                          {/* 服务器图标 */}
                          <div style={{
                            width: 36,
                            height: 36,
                            borderRadius: 9,
                            background: `color-mix(in srgb, ${GROUP_ACCENT_COLORS[conn.group] || 'var(--color-primary)'} 12%, var(--color-bg-container))`,
                            border: `1px solid color-mix(in srgb, ${GROUP_ACCENT_COLORS[conn.group] || 'var(--color-primary)'} 20%, var(--color-border))`,
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            color: GROUP_ACCENT_COLORS[conn.group] || 'var(--color-primary)',
                            fontSize: 16,
                            flexShrink: 0,
                            marginTop: 1,
                          }}>
                            {GROUP_ICONS[conn.group] || getServerIcon()}
                          </div>
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                              <ConnectionDot color={conn.color} size={9} />
                              {/* 名称、地址过长时省略，不压到右侧的 IP / 信息按钮上；截断了才给悬停提示 */}
                              <EllipsisText
                                title={conn.name}
                                style={{
                                  color: GROUP_ACCENT_COLORS[conn.group] || 'var(--color-text)',
                                  fontWeight: 600,
                                  fontSize: 14,
                                  minWidth: 0,
                                }}
                              >{conn.name}</EllipsisText>
                              <span className={`status-dot ${conn.status === 'connecting' ? 'connecting' : (isConnected(conn.id) || conn.status === 'online' ? 'online' : 'offline')}`} style={{ flexShrink: 0 }} />
                            </div>
                            <EllipsisText
                              title={`${conn.username}@${conn.host}:${conn.port}`}
                              style={{ display: 'block', color: 'var(--color-text-secondary)', fontSize: 12, marginTop: 3, fontFamily: "'Menlo', 'Monaco', monospace", opacity: 0.85 }}
                            >
                              {conn.username}@{conn.host}:{conn.port}
                            </EllipsisText>
                            <div style={{ marginTop: 8, display: 'flex', gap: 5, flexWrap: 'wrap', alignItems: 'center' }}>
                              <Tag className="tag-enhanced" style={{ background: `color-mix(in srgb, ${GROUP_ACCENT_COLORS[conn.group] || 'var(--color-primary)'} 10%, var(--color-bg-container))`, border: `1px solid color-mix(in srgb, ${GROUP_ACCENT_COLORS[conn.group] || 'var(--color-primary)'} 18%, var(--color-border))`, color: GROUP_ACCENT_COLORS[conn.group] || 'var(--color-primary)' }}>
                                {conn.group}
                              </Tag>
                              {conn.tags.slice(0, 2).map(tag => (
                                <Tag key={tag} className="tag-enhanced" style={{ background: 'var(--color-primary)', border: 'none', color: 'var(--color-text-inverse)' }}>
                                  {tag}
                                </Tag>
                              ))}
                            </div>
                          </div>
                        </div>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 3, marginLeft: 6 }}>
                          <Button
                            type="text"
                            size="small"
                            className="card-action-btn"
                            aria-label={`复制 IP 地址 ${conn.host}`}
                            title="复制 IP 地址"
                            icon={<EnvironmentOutlined style={{ fontSize: 12 }} />}
                            onClick={(e) => handleQuickCopy(e, conn.host, 'IP')}
                            style={{ color: 'var(--color-text-secondary)', fontSize: 12, padding: '0 5px', height: 22, borderRadius: 4 }}
                          >
                            IP
                          </Button>
                          <Button
                            type="text"
                            size="small"
                            className="card-action-btn"
                            aria-label={`复制连接信息 ${conn.name}`}
                            title="复制连接信息（含密码）"
                            icon={<KeyOutlined style={{ fontSize: 12 }} />}
                            onClick={(e) => handleQuickCopy(e, `名称: ${conn.name}\n地址: ${conn.host}\n端口: ${conn.port}\n用户: ${conn.username}\n密码: ${conn.password || '无'}`, '信息')}
                            style={{ color: 'var(--color-text-secondary)', fontSize: 12, padding: '0 5px', height: 22, borderRadius: 4 }}
                          >
                            信息
                          </Button>
                        </div>
                      </div>
                      {!isBatchMode && (
                        <div style={{ marginTop: 'auto', display: 'flex', justifyContent: 'flex-end', gap: 4, borderTop: '1px solid var(--color-border-secondary)', paddingTop: 8 }}>
                          <Button
                            type="text"
                            size="small"
                            danger
                            className="card-action-btn"
                            aria-label={`删除连接 ${conn.name}`}
                            title="删除连接"
                            icon={<DeleteOutlined style={{ fontSize: 12 }} />}
                            onClick={(e) => handleDelete(e, conn.id, conn.name)}
                            style={{ padding: '0 5px', height: 24, fontSize: 12, borderRadius: 4 }}
                          />
                          <Button
                            type="text"
                            size="small"
                            className="card-action-btn"
                            aria-label={`编辑连接 ${conn.name}`}
                            title="编辑连接"
                            icon={<EditOutlined style={{ fontSize: 12 }} />}
                            onClick={(e) => handleEdit(e, conn)}
                            style={{ padding: '0 5px', height: 24, fontSize: 12, borderRadius: 4 }}
                          />
                          <Button
                            type="text"
                            size="small"
                            className="card-action-btn"
                            aria-label={`复制连接 ${conn.name}`}
                            title="复制连接（新建副本）"
                            icon={<CopyOutlined style={{ fontSize: 12 }} />}
                            onClick={(e) => handleCopyConfig(e, conn)}
                            style={{ padding: '0 5px', height: 24, fontSize: 12, borderRadius: 4 }}
                          >
                            复制
                          </Button>
                          <Button
                            type="text"
                            size="small"
                            className="card-action-btn"
                            aria-label={`${conn.status === 'connecting' ? '正在连接' : (isConnected(conn.id) ? '打开' : '连接')} ${conn.name}`}
                            title={conn.status === 'connecting' ? '正在连接' : (isConnected(conn.id) ? '打开已连接的会话' : '连接')}
                            icon={conn.status === 'connecting' ? <LoadingOutlined style={{ fontSize: 12 }} /> : <PlayCircleOutlined style={{ fontSize: 12 }} />}
                            onClick={(e) => {
                              e.stopPropagation()
                              if (conn.status !== 'connecting') void handleConnect(conn)
                            }}
                            style={{ color: conn.status === 'connecting' ? 'var(--color-info)' : 'var(--color-primary)', padding: '0 5px', height: 24, fontSize: 12, borderRadius: 4 }}
                          >
                            {conn.status === 'connecting' ? '连接中' : (isConnected(conn.id) ? '打开' : '连接')}
                          </Button>
                        </div>
                      )}
                    </div>
                    {conn.status === 'connecting' && (
                      <div className="connecting-progress-bar" />
                    )}
                  </div>
                {dragOverId === conn.id && dropPosition === 'after' && (
                  <div style={{
                    position: 'absolute',
                    bottom: -2,
                    left: 0,
                    right: 0,
                    height: 4,
                    background: 'var(--color-primary)',
                    borderRadius: 2,
                    zIndex: 10
                  }} />
                )}
              </div>
            ))}
          </div>
          </>
        )}
      </div>

      <Modal
        title={editingConnection ? '编辑连接' : '新建连接'}
        open={isModalOpen}
        onOk={form.submit}
        onCancel={() => setIsModalOpen(false)}
        width={480}
        centered
        styles={{ body: { maxHeight: 'calc(100vh - 220px)', overflowY: 'auto' } }}
        okText="确定"
        cancelText="取消"
      >
        <Form form={form} layout="vertical" onFinish={handleSubmit} size="small" style={{ marginTop: -8 }}>
          <Form.Item name="name" label="名称" rules={[{ required: true, message: '请输入连接名称' }]} style={{ marginBottom: 12 }}>
            <Input placeholder="连接名称" allowClear />
          </Form.Item>
          <Row gutter={12}>
            <Col span={18}>
              <Form.Item name="host" label="主机" rules={[{ required: true, message: '请输入主机地址' }]} style={{ marginBottom: 12 }}>
                <Input placeholder="IP 地址或主机名" allowClear />
              </Form.Item>
            </Col>
            <Col span={6}>
              <Form.Item name="port" label="端口" initialValue={22} style={{ marginBottom: 12 }}>
                <Input 
                  placeholder="22" 
                  allowClear
                  onKeyDown={(e) => {
                    if (['e', 'E', '+', '-', '.'].includes(e.key)) {
                      e.preventDefault()
                    }
                  }}
                />
              </Form.Item>
            </Col>
          </Row>
          <Form.Item name="username" label="用户名" rules={[{ required: true, message: '请输入用户名' }]} style={{ marginBottom: 12 }}>
            <Input placeholder="root" allowClear />
          </Form.Item>
          <Form.Item label="认证方式" style={{ marginBottom: 8 }}>
            <Radio.Group 
              value={authType} 
              onChange={(e) => {
                const type = e.target.value
                setAuthType(type)
                if (type !== 'key') {
                  form.setFieldsValue({ keyFile: undefined, keyPassphrase: undefined })
                }
                if (type !== 'password') {
                  form.setFieldValue('password', undefined)
                }
              }}
            >
              <Radio value="password">密码</Radio>
              <Radio value="key">私钥文件</Radio>
              <Radio value="agent">ssh-agent</Radio>
            </Radio.Group>
          </Form.Item>
          {authType === 'password' ? (
            <Form.Item name="password" label="密码" style={{ marginBottom: 12 }}>
              <Input.Password placeholder="输入密码" allowClear />
            </Form.Item>
          ) : authType === 'agent' ? (
            <Typography.Text type="secondary" style={{ display: 'block', fontSize: 12, marginBottom: 12 }}>
              用本机 ssh-agent 里的密钥登录（系统钥匙串、YubiKey、1Password 等），不用填私钥路径。
              需 agent 在运行且已加载密钥（ssh-add -L 可查看）。
            </Typography.Text>
          ) : (
            <>
            <Form.Item 
              name="keyFile" 
              label="密钥文件"
              rules={[{ required: true, message: '请选择或输入密钥文件路径' }]}
              style={{ marginBottom: 12 }}
            >
              <Input 
                placeholder="~/.ssh/id_rsa"
                allowClear
                addonAfter={
                  <FolderOpenOutlined 
                    style={{ cursor: 'pointer', fontSize: 12 }}
                    onClick={async () => {
                      const selected = await open({
                        title: '选择 SSH 密钥文件',
                        filters: [{
                          name: 'SSH Private Key',
                          extensions: ['pem', 'key', 'id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa']
                        }]
                      })
                      if (selected) {
                        form.setFieldValue('keyFile', selected)
                      }
                    }}
                  />
                }
              />
            </Form.Item>
            <Form.Item name="keyPassphrase" label="私钥口令" style={{ marginBottom: 12 }}>
              <Input.Password placeholder="私钥没设口令可留空" allowClear autoComplete="new-password" />
            </Form.Item>
            </>
          )}
          <Form.Item name="jumpHostId" label="跳板机" style={{ marginBottom: 12 }}>
            <Select
              allowClear
              placeholder="不使用"
              options={connections
                .filter(c => c.id !== editingConnection?.id)
                .map(c => ({ value: c.id, label: `${c.name}（${c.host}）` }))}
            />
          </Form.Item>
          <Row gutter={12}>
            <Col span={12}>
              <Form.Item name="group" label="分组" initialValue="默认" style={{ marginBottom: 12 }}>
                <Select options={groupOptions} />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item name="tags" label="标签" style={{ marginBottom: 12 }}>
                <Select mode="tags" placeholder="添加标签" />
              </Form.Item>
            </Col>
          </Row>
          <Form.Item name="color" label="颜色标记" style={{ marginBottom: 12 }}>
            <ConnectionColorPicker />
          </Form.Item>
          <Form.Item style={{ marginBottom: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Button
                onClick={handleTestConnection}
                size="small"
                disabled={testCooldown}
                icon={testLoading ? <LoadingOutlined /> : undefined}
              >
                {testLoading ? '取消测试' : '测试连接'}
              </Button>
              {testResult && (
                <Space size={4}>
                  {testResult === 'success' ? (
                    <CheckCircleOutlined style={{ color: 'var(--color-success)', fontSize: 14 }} />
                  ) : (
                    <CloseCircleOutlined style={{ color: 'var(--color-error)', fontSize: 14 }} />
                  )}
                  <span style={{ 
                    color: testResult === 'success' ? 'var(--color-success)' : 'var(--color-error)',
                    fontSize: 12
                  }}>
                    {testMessage}
                  </span>
                </Space>
              )}
            </div>
          </Form.Item>
        </Form>
      </Modal>

      {/* 快速导入弹窗 */}
      <Modal
        title="快速导入"
        open={isQuickImportOpen}
        onCancel={() => {
          setIsQuickImportOpen(false)
          setQuickImportText('')
          setQuickImportGroup('默认')
        }}
        footer={null}
        width={500}
      >
        <div style={{ marginBottom: 12 }}>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            支持格式：
          </Typography.Text>
          <div style={{
            background: 'var(--color-bg-elevated)',
            padding: 10,
            borderRadius: 4,
            marginTop: 8,
            fontSize: 12,
            color: 'var(--color-text-tertiary)',
            border: '1px solid var(--color-border)',
            lineHeight: 1.8
          }}>
            <div><span style={{ color: 'var(--color-primary)' }}>键值对:</span> 名称: xxx / 地址: xxx / 端口: 22 / 用户: xxx / 密码: xxx</div>
            <div><span style={{ color: 'var(--color-info)' }}>SSH URL:</span> ssh://user@host:port 或 user@host</div>
            <div><span style={{ color: 'var(--color-warning)' }}>一行式:</span> 名称|地址|端口|用户|密码</div>
          </div>
        </div>

        <Input.TextArea
          value={quickImportText}
          onChange={e => setQuickImportText(e.target.value)}
          placeholder="粘贴连接信息..."
          rows={8}
          allowClear
          style={{ marginBottom: 12 }}
        />
        
        <div style={{ marginBottom: 16 }}>
          <span style={{ marginRight: 8, color: 'var(--color-text)' }}>分组：</span>
          <Select
            value={quickImportGroup}
            onChange={setQuickImportGroup}
            options={groupOptions}
            style={{ width: 150 }}
          />
        </div>
        
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <Button onClick={() => {
            setIsQuickImportOpen(false)
            setQuickImportText('')
            setQuickImportGroup('默认')
          }}>
            取消
          </Button>
          <Button onClick={() => handleQuickImportSave(false)}>
            保存
          </Button>
          <Button type="primary" onClick={() => handleQuickImportSave(true)}>
            保存并连接
          </Button>
        </div>
      </Modal>

      <Modal
        title="导出连接"
        open={isExportModalOpen}
        onCancel={() => setIsExportModalOpen(false)}
        onOk={handleExportConfirm}
        okText="导出"
        okButtonProps={{ danger: includePassword }}
        cancelText="取消"
        width={500}
      >
        <div style={{ marginBottom: 12 }}>
          <Checkbox
            checked={exportAll}
            onChange={(e) => {
              setExportAll(e.target.checked)
              if (e.target.checked) {
                setSelectedExportIds(connections.map(c => c.id))
              }
            }}
          >
            全部导出 ({connections.length} 个连接)
          </Checkbox>
        </div>
        
        {!exportAll && (
          <>
            <div style={{ marginBottom: 8, display: 'flex', gap: 8 }}>
              <Button 
                size="small"
                onClick={() => setSelectedExportIds(connections.map(c => c.id))}
              >
                全选
              </Button>
              <Button 
                size="small"
                onClick={() => setSelectedExportIds([])}
              >
                取消全选
              </Button>
            </div>
            <div style={{ 
              maxHeight: 300, 
              overflow: 'auto', 
              border: '1px solid var(--color-border)', 
              borderRadius: 4,
              padding: 8 
            }}>
              <Checkbox.Group
                value={selectedExportIds}
                onChange={(values) => setSelectedExportIds(values.filter((v): v is string => typeof v === 'string'))}
                style={{ width: '100%' }}
              >
                <Row gutter={[8, 8]}>
                  {connections.map(conn => (
                    <Col span={24} key={conn.id}>
                      <Checkbox value={conn.id} style={{ display: 'flex', alignItems: 'center' }}>
                        <span style={{ fontSize: 13, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                          {conn.name}
                        </span>
                        <span style={{ color: 'var(--color-text-tertiary)', fontSize: 12, marginLeft: 8, whiteSpace: 'nowrap' }}>
                          ({conn.host})
                        </span>
                      </Checkbox>
                    </Col>
                  ))}
                </Row>
              </Checkbox.Group>
            </div>
          </>
        )}
        
        <div style={{ marginTop: 12, color: 'var(--color-text-secondary)', fontSize: 12 }}>
          已选择 {exportAll ? connections.length : selectedExportIds.length} 个连接
        </div>

        <div style={{ marginTop: 14, paddingTop: 12, borderTop: '1px solid var(--color-border-secondary)' }}>
          <Checkbox
            checked={includePassword}
            onChange={(e) => setIncludePassword(e.target.checked)}
          >
            包含密码与私钥口令（明文）
          </Checkbox>
          {includePassword ? (
            <Alert
              type="warning"
              showIcon
              style={{ marginTop: 8 }}
              title="导出的 JSON 将包含明文密码与私钥口令"
              description="任何拿到文件的人都能直接读取这些凭据。请只在可信设备上保存，不要通过不安全的渠道发送，用完及时删除。"
            />
          ) : (
            <Typography.Text type="secondary" style={{ display: 'block', fontSize: 12, marginTop: 6 }}>
              不勾选时导出的 JSON 不含密码与私钥口令，导入后需要重新填写。
            </Typography.Text>
          )}
        </div>
      </Modal>

      <BatchExecModal
        open={isBatchExecOpen}
        onClose={() => setIsBatchExecOpen(false)}
        targets={connections.filter(conn => selectedIds.includes(conn.id)).map(({ id, name }) => ({ id, name }))}
      />

      <Modal
        title="批量调整分组"
        open={isBatchGroupModalOpen}
        onCancel={() => {
          setIsBatchGroupModalOpen(false)
          setBatchGroup('')
        }}
        onOk={handleBatchChangeGroup}
        okText="确定"
        cancelText="取消"
        width={400}
      >
        <div style={{ marginBottom: 12 }}>
          将选中的 <strong>{selectedIds.length}</strong> 个连接移至：
        </div>
        <Select
          value={batchGroup}
          onChange={setBatchGroup}
          options={groupOptions}
          style={{ width: '100%' }}
          placeholder="选择目标分组"
        />
      </Modal>

      {isReorderMode && draggedConnection && dragPosition && (
        <div style={{
          position: 'fixed',
          left: dragPosition.x - 140,
          top: dragPosition.y - 30,
          width: 280,
          padding: '10px 12px',
          background: 'var(--color-bg-elevated)',
          border: '2px solid var(--color-primary)',
          borderRadius: 8,
          boxShadow: 'var(--shadow-lg)',
          zIndex: 1000,
          pointerEvents: 'none',
          opacity: 0.95
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span style={{ 
              color: GROUP_ACCENT_COLORS[draggedConnection.group] || 'var(--color-text)', 
              fontWeight: 500,
              fontSize: 13,
            }}>{draggedConnection.name}</span>
          </div>
          <div style={{ color: 'var(--color-text-tertiary)', fontSize: 12, marginTop: 2 }}>
            {draggedConnection.username}@{draggedConnection.host}:{draggedConnection.port}
          </div>
        </div>
      )}
    </div>
  )
}

export default Connections
