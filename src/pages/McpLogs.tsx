import { useEffect, useState, useRef, useCallback, useMemo } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import {
  Button,
  Tooltip,
  Empty,
  Select,
  Input,
  App,
  Tag,
  Spin,
} from 'antd'
import {
  DownloadOutlined,
  ClearOutlined,
  CopyOutlined,
  ReloadOutlined,
  ApiOutlined,
  LinkOutlined,
  LaptopOutlined,
  CodeOutlined,
  FolderOpenOutlined,
  FileTextOutlined,
  CloudUploadOutlined,
  CloudDownloadOutlined,
  DeleteOutlined,
  EditOutlined,
  FolderAddOutlined,
  SearchOutlined,
  DashboardOutlined,
  ApiOutlined as ApiIcon,
  GlobalOutlined,
  StopOutlined,
  ScanOutlined,
  DownOutlined,
  RightOutlined,
} from '@ant-design/icons'
import { writeText } from '@tauri-apps/plugin-clipboard-manager'
import { useTerminalStore } from '../stores/terminalStore'
import type { Connection } from '../types/shared'

// ============ 类型 ============

/** 后端持久化的 MCP 日志（camelCase，来自 list_mcp_logs） */
interface McpLog {
  id: number
  operation: string
  connectionId: string | null
  details: string
  success: boolean
  error: string | null
  result: string | null
  createdAt: number
}

/** 后端 emit 的实时事件 payload（snake_case） */
interface McpOperationEvent {
  timestamp: string
  operation: string
  connection_id: string | null
  details: string
  success: boolean
  error: string | null
  result: string | null
}

interface McpLogStats {
  total: number
  success: number
  failed: number
}

// ============ 操作标签 + 颜色（补全至 22 种）============

const operationLabels: Record<string, string> = {
  connect: '连接',
  disconnect: '断开',
  quick_connect: '快速连接',
  list_saved: '列出已保存连接',
  exec: '执行命令',
  monitor: '系统监控',
  network_stats: '网络统计',
  list_processes: '进程列表',
  kill_process: '杀进程',
  list_dir: '列出目录',
  mkdir: '创建目录',
  rm: '删除文件',
  rename: '重命名',
  create_file: '创建文件',
  delete_directory: '删除目录',
  read_file: '读取文件',
  write_file: '写入文件',
  upload: '上传',
  upload_folder: '上传目录',
  download: '下载',
  compress: '压缩',
  extract: '解压',
  search_files: '搜索文件',
}

// 颜色：连接类绿、断开类黄、错误类红、文件类主色/青、监控类橙——全部走主题 token
const getOperationColor = (operation: string): string => {
  const colorMap: Record<string, string> = {
    connect: 'var(--color-success)',
    disconnect: 'var(--color-warning)',
    quick_connect: 'var(--color-success)',
    list_saved: 'var(--color-text-tertiary)',
    exec: 'var(--color-info)',
    monitor: 'var(--color-warning)',
    network_stats: 'var(--color-warning)',
    list_processes: 'var(--color-warning)',
    kill_process: 'var(--color-error)',
    list_dir: 'var(--color-primary)',
    mkdir: 'var(--color-success)',
    rm: 'var(--color-error)',
    rename: 'var(--color-warning)',
    create_file: 'var(--color-success)',
    delete_directory: 'var(--color-error)',
    read_file: 'var(--color-primary)',
    write_file: 'var(--color-primary)',
    upload: 'var(--color-success)',
    upload_folder: 'var(--color-success)',
    download: 'var(--color-info)',
    compress: 'var(--color-success)',
    extract: 'var(--color-success)',
    search_files: 'var(--color-primary)',
  }
  return colorMap[operation] || 'var(--color-text-secondary)'
}

// 操作图标映射
const getOperationIcon = (operation: string) => {
  const iconMap: Record<string, React.ReactNode> = {
    connect: <LinkOutlined />,
    disconnect: <StopOutlined />,
    quick_connect: <LinkOutlined />,
    list_saved: <LaptopOutlined />,
    exec: <CodeOutlined />,
    monitor: <DashboardOutlined />,
    network_stats: <GlobalOutlined />,
    list_processes: <ScanOutlined />,
    kill_process: <StopOutlined />,
    list_dir: <FolderOpenOutlined />,
    mkdir: <FolderAddOutlined />,
    rm: <DeleteOutlined />,
    rename: <EditOutlined />,
    create_file: <FileTextOutlined />,
    delete_directory: <DeleteOutlined />,
    read_file: <FileTextOutlined />,
    write_file: <EditOutlined />,
    upload: <CloudUploadOutlined />,
    upload_folder: <CloudUploadOutlined />,
    download: <CloudDownloadOutlined />,
    compress: <FolderOpenOutlined />,
    extract: <FolderOpenOutlined />,
    search_files: <SearchOutlined />,
  }
  return iconMap[operation] || <ApiIcon />
}

/** 毫秒时间戳 → 显示字符串 */
function formatTime(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

const PAGE_SIZE = 200
/** 筛选时自动向后翻页的最大页数（避免一次筛选把全部历史都拉下来） */
const AUTO_LOAD_PAGES = 5
/** 实时事件没有 DB id，用负数 + 自增序号生成唯一临时 id（避免同毫秒 Date.now() 撞车） */
let realtimeLogSeq = 0

function McpLogs() {
  const { message: msg, modal } = App.useApp()
  const [logs, setLogs] = useState<McpLog[]>([])
  const [stats, setStats] = useState<McpLogStats>({ total: 0, success: 0, failed: 0 })
  const [loading, setLoading] = useState(false)
  const [hasMore, setHasMore] = useState(true)
  // 每次加载完成自增：作为自动翻页 effect 的依赖，避免快速响应时 loading true→false 被批量合并后 effect 不再触发
  const [loadVersion, setLoadVersion] = useState(0)
  const [filter, setFilter] = useState<string>('all')
  const [timeRange, setTimeRange] = useState<string>('all')
  const [keyword, setKeyword] = useState('')
  // 时间范围筛选用的「现在」。渲染期不能调用 Date.now()，所以在改动日志列表 / 筛选条件的
  // 同一批更新里取样（setLogs / setTimeRange / setKeyword 旁边都要 setNow），filteredLogs 只依赖这个 state
  const [now, setNow] = useState(0)
  const unlistenRef = useRef<UnlistenFn | null>(null)
  const autoLoadRef = useRef(0)
  // 分页/并发控制：offset、是否在途、待重置都用 ref 同步维护，
  // 避免同一次 commit 里「筛选变化重置」与「自动翻页」各自基于旧 state 同时发请求。
  const offsetRef = useRef(0)
  const loadingLogsRef = useRef(false)
  const pendingResetRef = useRef(false)
  const requestSeqRef = useRef(0)
  const filterRef = useRef(filter)
  const loadLogsRef = useRef<(resetOffset?: boolean) => Promise<void>>(async () => {})
  const filterInitedRef = useRef(false)
  // 展开查看 exec 结果的日志 id 集合
  const [expandedIds, setExpandedIds] = useState<Set<number>>(new Set())

  const toggleExpand = useCallback((id: number) => {
    setExpandedIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  // 已保存的连接列表，用于把 connectionId 解析为可读的连接名称
  const allConnections = useTerminalStore(s => s.allConnections)
  // connectionId → Connection 映射，O(1) 查找
  const connMap = useMemo(() => {
    const map = new Map<string, Connection>()
    for (const c of allConnections) {
      map.set(c.id, c)
    }
    return map
  }, [allConnections])

  // ============ 加载历史日志 ============
  const loadLogs = useCallback(
    async (resetOffset: boolean = false) => {
      // 同一时刻只允许一个请求在途：在途期间收到「重置」请求先记下，
      // 等在途请求结束后丢弃其结果并从头加载（避免旧 offset / 旧筛选的页拼进新列表）
      if (loadingLogsRef.current) {
        if (resetOffset) pendingResetRef.current = true
        return
      }
      loadingLogsRef.current = true
      setLoading(true)
      const seq = ++requestSeqRef.current
      const requestFilter = filterRef.current
      const newOffset = resetOffset ? 0 : offsetRef.current
      const filterSuccess =
        requestFilter === 'success' ? true : requestFilter === 'fail' ? false : undefined

      try {
        const result = await invoke<McpLog[]>('list_mcp_logs', {
          limit: PAGE_SIZE,
          offset: newOffset,
          filterSuccess: filterSuccess ?? null,
        })

        // 结果回来前筛选已变 / 被清空 / 已排队重置 → 丢弃这批结果
        if (seq !== requestSeqRef.current || pendingResetRef.current) return
        setNow(Date.now())
        if (resetOffset) {
          setLogs(result)
          offsetRef.current = PAGE_SIZE
        } else {
          setLogs(prev => [...prev, ...result])
          offsetRef.current = newOffset + PAGE_SIZE
        }
        setHasMore(result.length === PAGE_SIZE)
      } catch (err) {
        if (seq === requestSeqRef.current) msg.error(`加载日志失败: ${err}`)
      } finally {
        if (seq === requestSeqRef.current) {
          loadingLogsRef.current = false
          setLoadVersion(v => v + 1)
          if (pendingResetRef.current) {
            pendingResetRef.current = false
            // 用最新的 loadLogs（filterRef 已是最新筛选）从头加载
            void loadLogsRef.current(true)
          } else {
            setLoading(false)
          }
        }
      }
    },
    [msg]
  )

  // 渲染期不写 ref：提交后再把最新的筛选条件和 loadLogs 同步进去。
  // 读这两个 ref 的只有 loadLogs 内部，而 loadLogs 只在 effect / 事件回调里调用，都排在本 effect 之后
  useEffect(() => {
    filterRef.current = filter
    loadLogsRef.current = loadLogs
  }, [filter, loadLogs])

  // 初次加载 + 统计
  useEffect(() => {
    void loadLogs(true)
    invoke<McpLogStats>('count_mcp_logs')
      .then(setStats)
      .catch(() => {})
  }, [loadLogs])

  // 筛选变化时重新加载
  useEffect(() => {
    // 初次挂载已有上面的一次加载，这里跳过首次触发；之后筛选变化才重置分页
    if (!filterInitedRef.current) {
      filterInitedRef.current = true
      return
    }
    void loadLogs(true)
  }, [filter, loadLogs])

  // ============ 实时监听新日志 ============
  useEffect(() => {
    const setup = async () => {
      unlistenRef.current = await listen<McpOperationEvent>('api-operation', event => {
        const e = event.payload
        // 转换为 McpLog 格式并前插
        const newLog: McpLog = {
          id: -(Date.now() * 1000 + (realtimeLogSeq++ % 1000)), // 实时事件无 DB id，用负数临时 id（同毫秒也不撞）
          operation: e.operation,
          connectionId: e.connection_id,
          details: e.details,
          success: e.success,
          error: e.error,
          result: e.result,
          createdAt: Date.now(),
        }
        setNow(Date.now())
        setLogs(prev => [newLog, ...prev].slice(0, PAGE_SIZE * 3)) // 内存上限 600
        setStats(prev => ({
          total: prev.total + 1,
          success: prev.success + (e.success ? 1 : 0),
          failed: prev.failed + (e.success ? 0 : 1),
        }))
      })
    }
    void setup()
    return () => {
      unlistenRef.current?.()
    }
  }, [])

  // ============ 前端过滤（时间范围 + 关键词）============
  const filteredLogs = useMemo(() => {
    let result = logs

    // 时间范围
    if (timeRange !== 'all') {
      const ranges: Record<string, number> = {
        today: 24 * 60 * 60 * 1000,
        '7d': 7 * 24 * 60 * 60 * 1000,
        '30d': 30 * 24 * 60 * 60 * 1000,
      }
      const threshold = now - (ranges[timeRange] || 0)
      result = result.filter(l => l.createdAt >= threshold)
    }

    // 关键词搜索
    if (keyword.trim()) {
      const kw = keyword.toLowerCase()
      result = result.filter(
        l =>
          l.operation.toLowerCase().includes(kw) ||
          l.details.toLowerCase().includes(kw) ||
          (l.connectionId || '').toLowerCase().includes(kw)
      )
    }

    return result
  }, [logs, timeRange, keyword, now])

  const filterActive = keyword.trim() !== '' || timeRange !== 'all'

  // 筛选条件变化 → 重置自动翻页计数
  useEffect(() => {
    autoLoadRef.current = 0
  }, [keyword, timeRange, filter])

  // 筛选时如果已加载的日志里一条都没匹配，自动往后翻几页（有上限），
  // 避免用户误以为「没有记录」其实只是还没加载到；之后可点「继续加载匹配日志」。
  useEffect(() => {
    if (!filterActive || !hasMore || loading || loadingLogsRef.current || filteredLogs.length > 0) return
    if (autoLoadRef.current >= AUTO_LOAD_PAGES) return
    autoLoadRef.current += 1
    void loadLogs(false)
  }, [filterActive, hasMore, loading, filteredLogs.length, loadVersion, loadLogs])

  // ============ 清空 ============
  const handleClear = useCallback(() => {
    modal.confirm({
      title: '清空全部 MCP 日志',
      content: `将永久删除 ${stats.total} 条日志记录，确定？`,
      okText: '清空',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: async () => {
        try {
          await invoke('clear_mcp_logs')
          // 递增序号让在途请求的结果作废，并复位所有分页/并发状态
          requestSeqRef.current += 1
          pendingResetRef.current = false
          loadingLogsRef.current = false
          offsetRef.current = 0
          setNow(Date.now())
          setLogs([])
          setStats({ total: 0, success: 0, failed: 0 })
          setHasMore(false)
          setLoading(false)
          msg.success('已清空')
        } catch (err) {
          msg.error(`清空失败: ${err}`)
        }
      },
    })
  }, [stats.total, modal, msg])

  // ============ 导出 TSV ============
  const handleDownload = useCallback(() => {
    if (filteredLogs.length === 0) return
    const header = '时间\t操作\t状态\t连接名称\t主机\t详情\t执行结果\t错误\t连接ID\n'
    const content = filteredLogs
      .map(l => {
        const status = l.success ? '成功' : '失败'
        const conn = l.connectionId ? connMap.get(l.connectionId) : null
        const connName = conn?.name || ''
        const host = conn?.host || ''
        const result = (l.result || '').replace(/\t/g, ' ').replace(/\n/g, '\\n')
        return `${formatTime(l.createdAt)}\t${operationLabels[l.operation] || l.operation}\t${status}\t${connName}\t${host}\t${l.details}\t${result}\t${l.error || ''}\t${l.connectionId || ''}`
      })
      .join('\n')
    const blob = new Blob([header + content], { type: 'text/plain;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `mcp-logs-${new Date().toISOString().slice(0, 10)}.txt`
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    URL.revokeObjectURL(url)
  }, [filteredLogs, connMap])

  const handleCopy = useCallback(async (text: string) => {
    try {
      await writeText(text)
      msg.success('已复制')
    } catch {
      msg.error('复制失败')
    }
  }, [msg])

  return (
    <div
      style={{
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        background: 'var(--color-bg-container)',
      }}
    >
      {/* 头部 */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '12px 20px',
          borderBottom: '1px solid var(--color-border)',
          flexShrink: 0,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 600, fontSize: 15 }}>
          <ApiOutlined style={{ color: 'var(--color-primary)' }} />
          <span>MCP 操作日志</span>
          <Tag style={{ marginLeft: 4 }}>{stats.total}</Tag>
          {stats.success > 0 && <Tag color="success">成功 {stats.success}</Tag>}
          {stats.failed > 0 && <Tag color="error">失败 {stats.failed}</Tag>}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <Tooltip title="刷新">
            <Button
              size="small"
              type="text"
              icon={<ReloadOutlined />}
              aria-label="刷新 MCP 日志"
              onClick={() => {
                void loadLogs(true)
                invoke<McpLogStats>('count_mcp_logs').then(setStats).catch(() => {})
              }}
            />
          </Tooltip>
          <Tooltip title="下载当前筛选结果（仅已加载的日志）">
            <Button
              size="small"
              type="text"
              icon={<DownloadOutlined />}
              aria-label="下载当前筛选结果（仅已加载的日志）"
              onClick={handleDownload}
              disabled={filteredLogs.length === 0}
            />
          </Tooltip>
          <Tooltip title="清空全部">
            <Button
              size="small"
              type="text"
              danger
              icon={<ClearOutlined />}
              aria-label="清空全部 MCP 日志"
              onClick={handleClear}
              disabled={stats.total === 0}
            />
          </Tooltip>
        </div>
      </div>

      {/* 筛选栏 */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          padding: '8px 20px',
          borderBottom: '1px solid var(--color-border)',
          flexShrink: 0,
          flexWrap: 'wrap',
        }}
      >
        <Input
          size="small"
          allowClear
          placeholder="搜索操作/详情/连接ID..."
          value={keyword}
          onChange={e => {
            setNow(Date.now())
            setKeyword(e.target.value)
          }}
          style={{ width: 200 }}
        />
        <Select
          size="small"
          value={filter}
          onChange={setFilter}
          options={[
            { value: 'all', label: '全部状态' },
            { value: 'success', label: '仅成功' },
            { value: 'fail', label: '仅失败' },
          ]}
          style={{ width: 100 }}
        />
        <Select
          size="small"
          value={timeRange}
          onChange={value => {
            setNow(Date.now())
            setTimeRange(value)
          }}
          options={[
            { value: 'all', label: '全部时间' },
            { value: 'today', label: '最近24小时' },
            { value: '7d', label: '最近7天' },
            { value: '30d', label: '最近30天' },
          ]}
          style={{ width: 120 }}
        />
        <span style={{ color: 'var(--color-text-tertiary)', fontSize: 12, marginLeft: 'auto' }}>
          {filterActive
            ? `已筛选已加载的 ${filteredLogs.length} / ${logs.length} 条`
            : `已加载 ${logs.length} 条`}
          {hasMore ? ` · 共 ${stats.total} 条` : ''}
        </span>
      </div>

      {/* 日志列表 */}
      <div style={{ flex: 1, overflow: 'auto', padding: '8px 20px' }}>
        {loading && logs.length === 0 ? (
          <div style={{ textAlign: 'center', padding: 60 }}>
            <Spin />
          </div>
        ) : (
          <>
            {filteredLogs.length === 0 && (
              <Empty
                description={logs.length === 0 ? '暂无操作记录' : '已加载的日志中没有匹配项，可继续加载更早的记录'}
                style={{ marginTop: 60 }}
              />
            )}
            {filteredLogs.map((log, idx) => {
              const conn = log.connectionId ? connMap.get(log.connectionId) : null
              return (
              <div
                key={`${log.id}-${idx}`}
                style={{
                  padding: '8px 12px',
                  marginBottom: 4,
                  background: 'var(--color-bg-spotlight)',
                  borderRadius: 6,
                  fontSize: 12,
                  borderLeft: `3px solid ${getOperationColor(log.operation)}`,
                }}
              >
                {/* 第一行：时间 + 操作类型 + 状态 + 连接信息 */}
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4, flexWrap: 'wrap' }}>
                  <span style={{ color: 'var(--color-text-tertiary)', fontSize: 11 }}>
                    {formatTime(log.createdAt)}
                  </span>
                  <span style={{ color: getOperationColor(log.operation), fontWeight: 500, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                    {getOperationIcon(log.operation)}
                    {operationLabels[log.operation] || log.operation}
                  </span>
                  <span
                    style={{
                      color: 'var(--color-text-inverse)',
                      fontSize: 12,
                      padding: '1px 6px',
                      borderRadius: 3,
                      background: log.success ? 'var(--color-success)' : 'var(--color-error)',
                    }}
                  >
                    {log.success ? '成功' : '失败'}
                  </span>
                  {conn && (
                    <Tooltip title={`${conn.username}@${conn.host}:${conn.port}`}>
                      <span style={{ color: 'var(--color-text-secondary)', fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                        <LinkOutlined style={{ fontSize: 12 }} />
                        {conn.name}
                        <span style={{ color: 'var(--color-text-tertiary)' }}>{conn.host}</span>
                      </span>
                    </Tooltip>
                  )}
                  {log.connectionId && !conn && (
                    <Tooltip title={log.connectionId}>
                      <span style={{ color: 'var(--color-text-tertiary)', fontSize: 12 }}>
                        [临时连接 {log.connectionId.slice(0, 8)}]
                      </span>
                    </Tooltip>
                  )}
                </div>
                {/* 第二行：详情/错误 */}
                <div
                  style={{
                    color: log.success ? 'var(--color-text-secondary)' : 'var(--color-error)',
                    whiteSpace: 'pre-wrap',
                    wordBreak: 'break-all',
                    display: 'flex',
                    alignItems: 'flex-start',
                    gap: 8,
                  }}
                >
                  <span style={{ flex: 1 }}>{log.error || log.details}</span>
                  {!log.error && log.details && (
                    <Tooltip title="复制">
                      <Button
                        size="small"
                        type="text"
                        icon={<CopyOutlined />}
                        aria-label="复制日志详情"
                        onClick={() => handleCopy(log.details)}
                        style={{ flexShrink: 0, marginTop: -4, marginRight: -8 }}
                      />
                    </Tooltip>
                  )}
                </div>
                {/* 第三行：exec 结果（可展开/收起） */}
                {log.result && (
                  <div style={{ marginTop: 4 }}>
                    <Button
                      size="small"
                      type="text"
                      icon={expandedIds.has(log.id) ? <DownOutlined /> : <RightOutlined />}
                      aria-expanded={expandedIds.has(log.id)}
                      aria-label="展开或收起执行结果"
                      onClick={() => toggleExpand(log.id)}
                      style={{ fontSize: 12, color: 'var(--color-text-tertiary)', padding: '0 4px', height: 22 }}
                    >
                      执行结果
                    </Button>
                    {expandedIds.has(log.id) && (
                      <div style={{
                        marginTop: 4,
                        padding: '6px 28px 6px 8px',
                        background: 'var(--color-fill, rgba(128,128,128,0.08))',
                        borderRadius: 4,
                        border: '1px solid var(--color-border)',
                        whiteSpace: 'pre-wrap',
                        wordBreak: 'break-all',
                        fontSize: 12,
                        fontFamily: 'Menlo, Monaco, monospace',
                        color: 'var(--color-text-secondary)',
                        maxHeight: 300,
                        overflow: 'auto',
                        position: 'relative',
                      }}>
                        <Button
                          size="small"
                          type="text"
                          icon={<CopyOutlined />}
                          aria-label="复制执行结果"
                          onClick={() => handleCopy(log.result!)}
                          style={{ position: 'absolute', top: 2, right: 2 }}
                        />
                        {log.result}
                      </div>
                    )}
                  </div>
                )}
              </div>
              )
            })}

            {/* 加载更多：筛选时也保留（搜索/时间过滤不只覆盖已加载的 200 条） */}
            {hasMore && (
              <div style={{ textAlign: 'center', padding: '12px 0' }}>
                {filterActive && (
                  <div style={{ fontSize: 12, color: 'var(--color-text-tertiary)', marginBottom: 4 }}>
                    筛选仅搜索已加载的 {logs.length} 条日志，还有更早的日志未加载
                  </div>
                )}
                <Button size="small" type="text" loading={loading} onClick={() => loadLogs(false)}>
                  {filterActive ? '继续加载匹配日志' : '加载更多'}
                </Button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}

export default McpLogs
