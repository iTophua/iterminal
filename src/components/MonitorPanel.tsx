import { useEffect, useState, useCallback, useRef } from 'react'
import { Progress, Spin, Empty, Select, Button, Tooltip, Tabs, App, InputNumber, Switch, Badge, Radio } from 'antd'
import type { TabsProps } from 'antd'
import {
  CloseOutlined,
  ReloadOutlined,
  DashboardOutlined,
  PauseCircleOutlined,
  PlayCircleOutlined,
  WifiOutlined,
  AppstoreOutlined,
  StopOutlined,
  SettingOutlined,
  AlertOutlined,
  DesktopOutlined,
  ThunderboltOutlined,
  DatabaseOutlined,
  HddOutlined,
  ExclamationCircleOutlined,
} from '@ant-design/icons'
import { invoke } from '@tauri-apps/api/core'

interface SystemInfo {
  hostname: string
  os: string
  kernel: string
  uptime: string
}

interface CpuInfo {
  usage: number
  cores: number
  load_avg: string
  per_core_usage: number[]
}

interface MemoryInfo {
  total: number
  used: number
  free: number
  usage_percent: number
  swap_total: number
  swap_used: number
}

interface DiskInfo {
  filesystem: string
  mount_point: string
  total: number
  used: number
  available: number
  usage_percent: number
}

interface MonitorData {
  system: SystemInfo
  cpu: CpuInfo
  memory: MemoryInfo
  disks: DiskInfo[]
}

interface NetworkInterface {
  name: string
  rx_bytes: number
  rx_packets: number
  rx_errors: number
  tx_bytes: number
  tx_packets: number
  tx_errors: number
}

interface NetworkStats {
  interfaces: NetworkInterface[]
}

interface ProcessInfo {
  pid: number
  user: string
  cpu: number
  mem: number
  vsz: number
  rss: number
  command: string
}

interface HistoryPoint {
  time: number
  cpu: number
  memory: number
}

interface AlertThresholds {
  cpu: number
  memory: number
  disk: number
  enabled: boolean
}

interface MonitorPanelProps {
  visible: boolean
  connectionId: string
  onClose: () => void
}

const MAX_HISTORY_POINTS = 60
/** 进程页自动刷新间隔（ps aux 比 CPU/内存采集重，单独低频轮询） */
const PROCESS_REFRESH_MS = 10_000

const formatMemory = (mb: number): string => {
  if (mb >= 1024) {
    return `${(mb / 1024).toFixed(1)} GB`
  }
  return `${mb} MB`
}

const formatBytes = (bytes: number): string => {
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
  }
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(2)} KB`
  }
  return `${bytes} B`
}

const MonitorCard = ({ title, icon, children, alert }: { title: string; icon: React.ReactNode; children: React.ReactNode; alert?: boolean }) => (
  <div
    style={{
      background: alert ? 'color-mix(in srgb, var(--color-error) 10%, transparent)' : 'var(--color-bg-spotlight)',
      borderRadius: 8,
      padding: 12,
      marginBottom: 12,
      border: alert ? '1px solid var(--color-error)' : 'none',
    }}
  >
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 6,
        marginBottom: 10,
        color: alert ? 'var(--color-error)' : 'var(--color-text-secondary)',
        fontSize: 13,
      }}
    >
      {icon}
      <span style={{ fontWeight: 500 }}>{title}</span>
      {alert && <AlertOutlined style={{ marginLeft: 'auto' }} />}
    </div>
    {children}
  </div>
)

const InfoRow = ({ label, value, valueColor }: { label: string; value: string; valueColor?: string }) => (
  <div style={{ display: 'flex', justifyContent: 'space-between', padding: '4px 0', fontSize: 12 }}>
    <span style={{ color: 'var(--color-text-tertiary)' }}>{label}</span>
    <span style={{ color: valueColor || 'var(--color-text)' }}>{value}</span>
  </div>
)

/**
 * 极简折线图：带 100% / 50% / 0 的 Y 轴刻度和网格线；
 * viewBox 里留 2 的内边距，当前值圆点落在 98% 处不会被裁掉。
 */
const SimpleChart = ({ data, color, height = 44 }: { data: number[]; color: string; height?: number }) => {
  if (data.length < 2) return null

  const max = Math.max(...data, 100)
  const width = 100
  const inset = 2
  const points = data.map((value, index) => {
    const x = inset + (index / (data.length - 1)) * (width - inset * 2)
    const y = (height - inset) - (value / max) * (height - inset * 2)
    return `${x},${y}`
  })
  const [lastX, lastY] = points[points.length - 1].split(',').map(Number)

  return (
    <div style={{ display: 'flex', gap: 6, alignItems: 'stretch' }}>
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'space-between',
          height,
          width: 34,
          flexShrink: 0,
          fontSize: 12,
          lineHeight: 1,
          color: 'var(--color-text-quaternary)',
          fontVariantNumeric: 'tabular-nums',
        }}
      >
        <span>100%</span>
        <span>50%</span>
        <span>0</span>
      </div>
      <div style={{ flex: 1, minWidth: 0 }}>
        <svg width="100%" height={height} viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" style={{ display: 'block' }}>
          {[0, 0.5, 1].map(ratio => (
            <line
              key={ratio}
              x1={inset}
              x2={width - inset}
              y1={inset + ratio * (height - inset * 2)}
              y2={inset + ratio * (height - inset * 2)}
              stroke="var(--color-border)"
              strokeWidth={0.5}
              vectorEffect="non-scaling-stroke"
            />
          ))}
          <polyline
            fill="none"
            stroke={color}
            strokeWidth="1.5"
            points={points.join(' ')}
            vectorEffect="non-scaling-stroke"
          />
          <circle cx={lastX} cy={lastY} r="2" fill={color} vectorEffect="non-scaling-stroke" />
        </svg>
      </div>
    </div>
  )
}

function MonitorPanel({ visible, connectionId, onClose }: MonitorPanelProps) {
  const { message, modal } = App.useApp()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [data, setData] = useState<MonitorData | null>(null)
  const [networkStats, setNetworkStats] = useState<NetworkStats | null>(null)
  const [processes, setProcesses] = useState<ProcessInfo[]>([])
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const [refreshInterval, setRefreshInterval] = useState(3000)
  const [paused, setPaused] = useState(false)
  const [lastUpdateTime, setLastUpdateTime] = useState<Date | null>(null)
  const [activeTab, setActiveTab] = useState('system')
  const [processLoading, setProcessLoading] = useState(false)
  // 换连接后，旧连接在途请求的迟到结果不能落到新连接的卡片上；每次 connectionId 变化递增
  const requestSeqRef = useRef(0)
  // 换连接的代号：只在 connectionId 变化时递增。requestSeqRef 每次拉进程都会自增，
  // 系统信息 / 网络统计只能和这个比，否则同连接内的正常返回也会被误丢
  const connectionEpochRef = useRef(0)
  // 始终指向最新的 connectionId：终止确认弹窗是异步的，onOk 时要和发起时的目标做比对
  // （提交后同步即可：只在用户点确认按钮时读）
  const latestConnectionIdRef = useRef(connectionId)
  useEffect(() => {
    latestConnectionIdRef.current = connectionId
  }, [connectionId])

  // CPU / 内存趋势历史：渲染图表要用，所以放 state（只在采集回调里追加，见 fetchMonitorData）
  const [history, setHistory] = useState<HistoryPoint[]>([])
  const prevNetworkRef = useRef<Map<string, { rx: number; tx: number; time: number }>>(new Map())
  const [networkSpeed, setNetworkSpeed] = useState<Map<string, { rxSpeed: number; txSpeed: number }>>(new Map())

  const [thresholds, setThresholds] = useState<AlertThresholds>(() => {
    const saved = localStorage.getItem('iterminal_alert_thresholds')
    if (saved) {
      try {
        return JSON.parse(saved)
      } catch {
        return { cpu: 90, memory: 90, disk: 90, enabled: true }
      }
    }
    return { cpu: 90, memory: 90, disk: 90, enabled: true }
  })

  const [alerts, setAlerts] = useState<{ cpu: boolean; memory: boolean; disk: boolean }>({
    cpu: false,
    memory: false,
    disk: false,
  })
  // 用 ref 保存「上一次告警状态」和最新阈值：
  // 告警 toast 放在 setState updater 外，避免 StrictMode 重复调用 updater 时弹两次；
  // 阈值走 ref 也避免每次改阈值都重建轮询定时器。
  const alertsRef = useRef({ cpu: false, memory: false, disk: false })
  const thresholdsRef = useRef(thresholds)
  useEffect(() => {
    thresholdsRef.current = thresholds
  }, [thresholds])

  useEffect(() => {
    localStorage.setItem('iterminal_alert_thresholds', JSON.stringify(thresholds))
  }, [thresholds])

  // 换连接时清掉上一台机器的全部状态（系统信息 / 进程列表 / 网络 / 趋势历史）。
  // 不清的话旧主机的进程会一直显示，而终止操作用的是当前 connectionId ——
  // 确认框里是 A 的进程，kill 实际发到 B 的同 PID 上，会误杀。
  useEffect(() => {
    requestSeqRef.current += 1
    connectionEpochRef.current += 1
    setData(null)
    setProcesses([])
    setNetworkStats(null)
    setNetworkSpeed(new Map())
    // 上一次的网络计数器是旧主机的：留着的话，新主机的第一个采样会拿它算出一个无意义的速率
    prevNetworkRef.current.clear()
    setLastUpdateTime(null)
    setError(null)
    setHistory([])
  }, [connectionId])

  // 关闭告警后把已触发的告警状态清掉，避免卡片残留红色告警底色
  useEffect(() => {
    if (!thresholds.enabled) {
      alertsRef.current = { cpu: false, memory: false, disk: false }
      setAlerts({ cpu: false, memory: false, disk: false })
    }
  }, [thresholds.enabled])

  const fetchMonitorData = useCallback(async () => {
    if (!connectionId) return
    const epoch = connectionEpochRef.current

    try {
      setLoading(true)
      setError(null)
      const result = await invoke<MonitorData>('get_system_monitor', { id: connectionId })
      // 期间换过连接：旧主机的数据不显示，也不进新主机的趋势历史
      if (epoch !== connectionEpochRef.current) return
      setData(result)
      setLastUpdateTime(new Date())

      const point: HistoryPoint = {
        time: Date.now(),
        cpu: result.cpu.usage,
        memory: result.memory.usage_percent,
      }
      setHistory(prev => {
        const next = [...prev, point]
        return next.length > MAX_HISTORY_POINTS ? next.slice(next.length - MAX_HISTORY_POINTS) : next
      })

      const th = thresholdsRef.current
      if (th.enabled) {
        const prevAlerts = alertsRef.current
        const newAlerts = {
          cpu: result.cpu.usage >= th.cpu,
          memory: result.memory.usage_percent >= th.memory,
          disk: result.disks.some((d) => d.usage_percent >= th.disk),
        }
        alertsRef.current = newAlerts
        setAlerts(newAlerts)
        if (newAlerts.cpu && !prevAlerts.cpu) {
          message.warning(`CPU 使用率超过 ${th.cpu}%`)
        }
        if (newAlerts.memory && !prevAlerts.memory) {
          message.warning(`内存使用率超过 ${th.memory}%`)
        }
        if (newAlerts.disk && !prevAlerts.disk) {
          message.warning(`磁盘使用率超过 ${th.disk}%`)
        }
      }
    } catch (err) {
      if (epoch !== connectionEpochRef.current) return
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (epoch === connectionEpochRef.current) setLoading(false)
    }
  }, [connectionId, message])

  const fetchNetworkStats = useCallback(async () => {
    if (!connectionId) return
    const epoch = connectionEpochRef.current

    try {
      const result = await invoke<NetworkStats>('get_network_stats', { id: connectionId })
      if (epoch !== connectionEpochRef.current) return
      setNetworkStats(result)

      const now = Date.now()
      const newSpeeds = new Map<string, { rxSpeed: number; txSpeed: number }>()

      result.interfaces.forEach((iface) => {
        const prev = prevNetworkRef.current.get(iface.name)
        if (prev) {
          const timeDiff = (now - prev.time) / 1000
          const rxDiff = iface.rx_bytes - prev.rx
          const txDiff = iface.tx_bytes - prev.tx
          newSpeeds.set(iface.name, {
            rxSpeed: timeDiff > 0 ? rxDiff / timeDiff : 0,
            txSpeed: timeDiff > 0 ? txDiff / timeDiff : 0,
          })
        }
        prevNetworkRef.current.set(iface.name, {
          rx: iface.rx_bytes,
          tx: iface.tx_bytes,
          time: now,
        })
      })

      setNetworkSpeed(newSpeeds)
    } catch (err) {
      console.error('Failed to fetch network stats:', err)
    }
  }, [connectionId])

  const fetchProcesses = useCallback(async () => {
    if (!connectionId) return
    const seq = ++requestSeqRef.current

    try {
      setProcessLoading(true)
      const result = await invoke<ProcessInfo[]>('list_processes', { id: connectionId })
      // 期间换过连接：丢弃旧主机的进程列表
      if (seq !== requestSeqRef.current) return
      setProcesses(result)
    } catch (err) {
      if (seq !== requestSeqRef.current) return
      console.error('Failed to fetch processes:', err)
      setProcesses([])
    } finally {
      if (seq === requestSeqRef.current) setProcessLoading(false)
    }
  }, [connectionId])

  const handleKillProcess = useCallback(
    (proc: ProcessInfo) => {
      // 记下发起终止时的目标连接：确认弹窗是异步的，用户可能在点「终止」前切换了连接 tab。
      // connectionId 是当前 prop；若弹窗期间已切换，就不能把 A 的 PID 发到 B 上。
      const targetConnectionId = connectionId
      let signal: 'TERM' | 'KILL' = 'TERM'
      modal.confirm({
        title: '确认终止进程',
        width: 460,
        content: (
          <div>
            <div style={{ marginBottom: 8, fontSize: 12, color: 'var(--color-text-secondary)' }}>
              将向以下进程发送终止信号，操作不可撤销：
            </div>
            <pre style={{
              margin: 0,
              padding: '8px 10px',
              fontFamily: 'Menlo, Monaco, monospace',
              fontSize: 12,
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-all',
              background: 'var(--color-fill)',
              border: '1px solid var(--color-border)',
              borderRadius: 4,
            }}>
              PID {proc.pid} · {proc.user}{'\n'}{proc.command}
            </pre>
            <div style={{ marginTop: 10, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 12, color: 'var(--color-text-secondary)' }}>信号：</span>
              <Radio.Group
                size="small"
                defaultValue="TERM"
                onChange={e => { signal = e.target.value as 'TERM' | 'KILL' }}
                options={[
                  { label: 'SIGTERM（优雅退出，推荐）', value: 'TERM' },
                  { label: 'SIGKILL（强制终止）', value: 'KILL' },
                ]}
              />
            </div>
          </div>
        ),
        okText: '终止',
        okType: 'danger',
        cancelText: '取消',
        onOk: async () => {
          if (!targetConnectionId) {
            message.error('当前没有活动的 SSH 连接，已取消终止')
            return
          }
          // 进程列表归属校验：proc 必须仍属于发起时的那台主机（列表未被换连接清空）
          if (targetConnectionId !== latestConnectionIdRef.current) {
            message.error('连接已切换，已取消终止。请在目标主机的进程列表里重新操作')
            return
          }
          try {
            await invoke('kill_process', { id: targetConnectionId, pid: proc.pid, signal })
            message.success(`已向进程 ${proc.pid} 发送 SIG${signal}`)
            void fetchProcesses()
          } catch (err) {
            message.error(`终止进程失败: ${err}`)
          }
        },
      })
    },
    [connectionId, fetchProcesses, message, modal]
  )

  useEffect(() => {
    if (visible && connectionId && !paused) {
      const initialTimer = setTimeout(() => {
        void fetchMonitorData()
        void fetchNetworkStats()

        intervalRef.current = setInterval(() => {
          void fetchMonitorData()
          void fetchNetworkStats()
        }, refreshInterval)
      }, 200)

      return () => {
        clearTimeout(initialTimer)
        if (intervalRef.current) {
          clearInterval(intervalRef.current)
          intervalRef.current = null
        }
      }
    }

    return () => {
      if (intervalRef.current) {
        clearInterval(intervalRef.current)
        intervalRef.current = null
      }
    }
  }, [visible, connectionId, fetchMonitorData, fetchNetworkStats, refreshInterval, paused])

  // 进程页：进入时立即拉取，之后按自己的低频节奏自动刷新（ps aux 比 CPU/内存采集重）
  useEffect(() => {
    if (!visible || !connectionId || activeTab !== 'processes' || paused) return
    void fetchProcesses()
    const timer = setInterval(() => { void fetchProcesses() }, PROCESS_REFRESH_MS)
    return () => clearInterval(timer)
  }, [visible, connectionId, activeTab, paused, fetchProcesses])

  useEffect(() => {
    if (!visible) {
      setHistory([])
      prevNetworkRef.current.clear()
      setNetworkSpeed(new Map())
    }
  }, [visible, connectionId])

  const getProgressColor = (percent: number): string => {
    if (percent >= 90) return 'var(--color-error)'
    if (percent >= 70) return 'var(--color-warning)'
    return 'var(--color-success)'
  }

  const cpuHistory = history.map((p) => p.cpu)
  const memoryHistory = history.map((p) => p.memory)

  const systemTab = (
    <div style={{ padding: 12, overflow: 'auto', height: '100%' }}>
      {loading && !data ? (
        <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: 200 }}>
          <Spin />
        </div>
      ) : error ? (
        <div style={{ padding: '32px 12px', textAlign: 'center' }}>
          <ExclamationCircleOutlined style={{ fontSize: 22, color: 'var(--color-error)' }} />
          <div style={{ margin: '8px 0 12px', fontSize: 12, color: 'var(--color-text-secondary)', wordBreak: 'break-all' }}>
            {error}
          </div>
          <Button size="small" icon={<ReloadOutlined />} onClick={() => void fetchMonitorData()}>
            重试
          </Button>
        </div>
      ) : data ? (
        <>
          <MonitorCard title="系统信息" icon={<DesktopOutlined />}>
            <InfoRow label="主机名" value={data.system.hostname} />
            <InfoRow label="系统" value={data.system.os} />
            <InfoRow label="内核" value={data.system.kernel} />
            <InfoRow label="运行时间" value={data.system.uptime} />
          </MonitorCard>

          <MonitorCard title="CPU" icon={<ThunderboltOutlined />} alert={alerts.cpu}>
            <div style={{ marginBottom: 10 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
                <span style={{ color: 'var(--color-text-tertiary)', fontSize: 12 }}>总体使用率</span>
                <span style={{ color: alerts.cpu ? 'var(--color-error)' : 'var(--color-text)', fontSize: 12, fontWeight: 500 }}>
                  {data.cpu.usage.toFixed(1)}%
                </span>
              </div>
              <Progress
                percent={data.cpu.usage}
                strokeColor={getProgressColor(data.cpu.usage)}
                railColor="var(--color-border)"
                showInfo={false}
                size="small"
              />
            </div>

            {cpuHistory.length > 1 && (
              <div style={{ marginBottom: 10 }}>
                <div style={{ color: 'var(--color-text-tertiary)', fontSize: 12, marginBottom: 4 }}>历史趋势</div>
                <SimpleChart data={cpuHistory} color="var(--color-primary)" />
              </div>
            )}

            {data.cpu.per_core_usage.length > 0 && (
              <div style={{ marginBottom: 10 }}>
                <div style={{ color: 'var(--color-text-tertiary)', fontSize: 12, marginBottom: 6 }}>各核心使用率</div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: 4 }}>
                  {data.cpu.per_core_usage.map((usage, idx) => (
                    <div key={idx} style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                      <span style={{ color: 'var(--color-text-quaternary)', fontSize: 12, width: 24 }}>C{idx}</span>
                      <div
                        style={{
                          flex: 1,
                          height: 4,
                          background: 'var(--color-border)',
                          borderRadius: 2,
                          overflow: 'hidden',
                        }}
                      >
                        <div
                          style={{
                            width: `${usage}%`,
                            height: '100%',
                            background: getProgressColor(usage),
                            borderRadius: 2,
                          }}
                        />
                      </div>
                      <span style={{ color: 'var(--color-text-tertiary)', fontSize: 12, width: 32, textAlign: 'right' }}>
                        {usage.toFixed(0)}%
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            <InfoRow label="核心数" value={`${data.cpu.cores} 核`} />
            <InfoRow label="负载均值" value={data.cpu.load_avg} />
          </MonitorCard>

          <MonitorCard title="内存" icon={<DatabaseOutlined />} alert={alerts.memory}>
            <div style={{ marginBottom: 10 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
                <span style={{ color: 'var(--color-text-tertiary)', fontSize: 12 }}>内存使用</span>
                <span style={{ color: alerts.memory ? 'var(--color-error)' : 'var(--color-text)', fontSize: 12, fontWeight: 500 }}>
                  {formatMemory(data.memory.used)} / {formatMemory(data.memory.total)}
                </span>
              </div>
              <Progress
                percent={data.memory.usage_percent}
                strokeColor={getProgressColor(data.memory.usage_percent)}
                railColor="var(--color-border)"
                showInfo={false}
                size="small"
              />
            </div>

            {memoryHistory.length > 1 && (
              <div style={{ marginBottom: 10 }}>
                <div style={{ color: 'var(--color-text-tertiary)', fontSize: 12, marginBottom: 4 }}>历史趋势</div>
                <SimpleChart data={memoryHistory} color="var(--color-info)" />
              </div>
            )}

            <InfoRow label="已用" value={formatMemory(data.memory.used)} />
            <InfoRow label="可用" value={formatMemory(data.memory.free)} />
            {data.memory.swap_total > 0 && (
              <InfoRow
                label="Swap"
                value={`${formatMemory(data.memory.swap_used)} / ${formatMemory(data.memory.swap_total)}`}
              />
            )}
          </MonitorCard>

          <MonitorCard title="磁盘" icon={<HddOutlined />} alert={alerts.disk}>
            {data.disks.map((disk, idx) => (
              <div key={idx} style={{ marginBottom: idx < data.disks.length - 1 ? 16 : 0 }}>
                <div style={{ color: 'var(--color-primary)', fontSize: 12, marginBottom: 6 }}>{disk.mount_point}</div>
                <div style={{ marginBottom: 6 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
                    <span style={{ color: 'var(--color-text-tertiary)', fontSize: 12 }}>使用率</span>
                    <span
                      style={{
                        color: disk.usage_percent >= thresholds.disk ? 'var(--color-error)' : 'var(--color-text)',
                        fontSize: 12,
                        fontWeight: 500,
                      }}
                    >
                      {formatMemory(disk.used)} / {formatMemory(disk.total)}
                    </span>
                  </div>
                  <Progress
                    percent={disk.usage_percent}
                    strokeColor={getProgressColor(disk.usage_percent)}
                    railColor="var(--color-border)"
                    showInfo={false}
                    size="small"
                  />
                </div>
                <InfoRow label="可用" value={formatMemory(disk.available)} />
              </div>
            ))}
          </MonitorCard>
        </>
      ) : null}
    </div>
  )

  const networkTab = (
    <div style={{ padding: 12, overflow: 'auto', height: '100%' }}>
      {!networkStats || networkStats.interfaces.length === 0 ? (
        <Empty description="无网络接口" style={{ marginTop: 40 }} />
      ) : (
        networkStats.interfaces.map((iface, idx) => {
          const speed = networkSpeed.get(iface.name)
          return (
            <MonitorCard key={idx} title={iface.name} icon={<WifiOutlined />}>
              <div style={{ marginBottom: 8 }}>
                <div style={{ color: 'var(--color-text-tertiary)', fontSize: 12, marginBottom: 4 }}>接收 (RX)</div>
                <InfoRow label="流量" value={formatBytes(iface.rx_bytes)} />
                {speed && <InfoRow label="速率" value={`${formatBytes(speed.rxSpeed)}/s`} valueColor="var(--color-primary)" />}
                <InfoRow label="数据包" value={iface.rx_packets.toLocaleString()} />
                {iface.rx_errors > 0 && (
                  <InfoRow label="错误" value={iface.rx_errors.toLocaleString()} valueColor="var(--color-error)" />
                )}
              </div>
              <div>
                <div style={{ color: 'var(--color-text-tertiary)', fontSize: 12, marginBottom: 4 }}>发送 (TX)</div>
                <InfoRow label="流量" value={formatBytes(iface.tx_bytes)} />
                {speed && <InfoRow label="速率" value={`${formatBytes(speed.txSpeed)}/s`} valueColor="var(--color-primary)" />}
                <InfoRow label="数据包" value={iface.tx_packets.toLocaleString()} />
                {iface.tx_errors > 0 && (
                  <InfoRow label="错误" value={iface.tx_errors.toLocaleString()} valueColor="var(--color-error)" />
                )}
              </div>
            </MonitorCard>
          )
        })
      )}
    </div>
  )

  const processesTab = (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column', minHeight: 0 }}>
      {/* 进程列表：窄面板里用两行信息替代多列表格，命令、PID、用户、CPU、内存都能看清；
          只有这一层滚动，避免表格 body 和外层容器各出一条滚动条。
          进程页每 10 秒自动刷新（切到本页时立即拉一次），顶部刷新按钮也可手动刷新 */}
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '4px 8px' }}>
        {processLoading && processes.length === 0 ? (
          <div style={{ display: 'flex', justifyContent: 'center', padding: 32 }}>
            <Spin size="small" />
          </div>
        ) : processes.length === 0 ? (
          <Empty description="暂无进程" style={{ marginTop: 40 }} />
        ) : (
          processes.map((p) => (
            <div
              key={p.pid}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                padding: '7px 4px',
                borderBottom: '1px solid var(--hairline-border)',
              }}
            >
              <div style={{ flex: 1, minWidth: 0 }}>
                <div
                  title={p.command}
                  style={{
                    fontSize: 12,
                    color: 'var(--color-text)',
                    fontFamily: 'ui-monospace, Menlo, monospace',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {p.command}
                </div>
                <div
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    gap: '3px 8px',
                    marginTop: 3,
                    fontSize: 12,
                    color: 'var(--color-text-tertiary)',
                  }}
                >
                  <span>
                    PID <span style={{ color: 'var(--color-primary)' }}>{p.pid}</span>
                  </span>
                  <span>{p.user}</span>
                  <span style={{ color: p.cpu > 50 ? 'var(--color-warning)' : undefined }}>
                    CPU {p.cpu.toFixed(1)}%
                  </span>
                  <span style={{ color: p.mem > 50 ? 'var(--color-warning)' : undefined }}>
                    MEM {p.mem.toFixed(1)}%
                  </span>
                </div>
              </div>
              <Tooltip title="终止进程">
                <Button
                  size="small"
                  type="text"
                  danger
                  icon={<StopOutlined />}
                  aria-label={`终止进程 ${p.pid}（${p.user}）`}
                  onClick={() => handleKillProcess(p)}
                />
              </Tooltip>
            </div>
          ))
        )}
      </div>
    </div>
  )

  const settingsTab = (
    <div style={{ padding: 12, overflow: 'auto', height: '100%' }}>
      <MonitorCard title="告警设置" icon={<AlertOutlined />}>
        <div style={{ marginBottom: 12 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
            <span style={{ color: 'var(--color-text)', fontSize: 12 }}>启用告警</span>
            <Switch
              size="small"
              checked={thresholds.enabled}
              onChange={(checked) => setThresholds((t) => ({ ...t, enabled: checked }))}
              aria-label="启用告警"
            />
          </div>
        </div>

        <div style={{ marginBottom: 12 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ color: 'var(--color-text-tertiary)', fontSize: 12 }}>CPU 告警阈值 (%)</span>
            <InputNumber
              size="small"
              min={50}
              max={100}
              value={thresholds.cpu}
              onChange={(v) => setThresholds((t) => ({ ...t, cpu: v || 90 }))}
              style={{ width: 70 }}
              disabled={!thresholds.enabled}
            />
          </div>
        </div>

        <div style={{ marginBottom: 12 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ color: 'var(--color-text-tertiary)', fontSize: 12 }}>内存告警阈值 (%)</span>
            <InputNumber
              size="small"
              min={50}
              max={100}
              value={thresholds.memory}
              onChange={(v) => setThresholds((t) => ({ ...t, memory: v || 90 }))}
              style={{ width: 70 }}
              disabled={!thresholds.enabled}
            />
          </div>
        </div>

        <div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ color: 'var(--color-text-tertiary)', fontSize: 12 }}>磁盘告警阈值 (%)</span>
            <InputNumber
              size="small"
              min={50}
              max={100}
              value={thresholds.disk}
              onChange={(v) => setThresholds((t) => ({ ...t, disk: v || 90 }))}
              style={{ width: 70 }}
              disabled={!thresholds.enabled}
            />
          </div>
        </div>
      </MonitorCard>

      <div style={{ color: 'var(--color-text-quaternary)', fontSize: 12 }}>
        当资源使用率超过阈值时，会显示告警标识并发送通知。
      </div>
    </div>
  )

  const hasAlerts = alerts.cpu || alerts.memory || alerts.disk

  const items: TabsProps['items'] = [
    {
      key: 'system',
      label: (
        <span>
          系统
          {hasAlerts && thresholds.enabled && (
            <Badge status="error" style={{ marginLeft: 4 }} />
          )}
        </span>
      ),
      icon: <DashboardOutlined />,
      children: systemTab,
    },
    {
      key: 'network',
      label: '网络',
      icon: <WifiOutlined />,
      children: networkTab,
    },
    {
      key: 'processes',
      label: (
        <span>
          进程
          {processes.length > 0 && (
            <span style={{ marginLeft: 4, fontSize: 12, color: 'var(--color-text-tertiary)' }}>{processes.length}</span>
          )}
        </span>
      ),
      icon: <AppstoreOutlined />,
      children: processesTab,
    },
    {
      key: 'settings',
      label: '设置',
      icon: <SettingOutlined />,
      children: settingsTab,
    },
  ]

  return (
    <div
      style={{
        width: 360,
        height: '100%',
        background: 'var(--color-bg-container)',
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '12px 16px',
          borderBottom: '1px solid var(--color-border)',
          background: 'var(--color-bg-elevated)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: 'var(--color-text)', fontWeight: 500 }}>
          <DashboardOutlined />
          <span>系统监控</span>
          {hasAlerts && thresholds.enabled && (
            <Badge status="error" />
          )}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Select
            size="small"
            value={refreshInterval}
            onChange={(value) => setRefreshInterval(value)}
            options={[
              { value: 1000, label: '1秒' },
              { value: 3000, label: '3秒' },
              { value: 5000, label: '5秒' },
              { value: 10000, label: '10秒' },
            ]}
            style={{ width: 70 }}
            disabled={paused}
          />
          <Tooltip title={paused ? '恢复刷新' : '暂停刷新'}>
            <Button
              size="small"
              type="text"
              icon={paused ? <PlayCircleOutlined /> : <PauseCircleOutlined />}
              onClick={() => setPaused(!paused)}
              aria-label={paused ? '恢复刷新' : '暂停刷新'}
              style={{
                color: paused ? 'var(--color-primary)' : 'var(--color-text-tertiary)',
                padding: '0 4px',
              }}
            />
          </Tooltip>
          <Tooltip title="立即刷新">
            <Button
              size="small"
              type="text"
              icon={<ReloadOutlined />}
              aria-label="立即刷新监控数据"
              onClick={() => {
                void fetchMonitorData()
                void fetchNetworkStats()
                if (activeTab === 'processes') void fetchProcesses()
              }}
            />
          </Tooltip>
          <Tooltip title="关闭">
            <Button size="small" type="text" icon={<CloseOutlined />} aria-label="关闭系统监控" onClick={onClose} />
          </Tooltip>
        </div>
      </div>

      <Tabs
        activeKey={activeTab}
        onChange={setActiveTab}
        items={items}
        size="small"
        style={{ flex: 1, overflow: 'hidden' }}
        tabBarStyle={{
          marginBottom: 0,
          padding: '0 12px',
          background: 'var(--color-bg-elevated)',
        }}
      />

      <div
        style={{
          padding: '8px 16px',
          borderTop: '1px solid var(--color-border)',
          textAlign: 'center',
          color: paused ? 'var(--color-warning)' : 'var(--color-text-quaternary)',
          fontSize: 12,
          background: 'var(--color-bg-elevated)',
        }}
      >
        {paused ? (
          <span>已暂停 · {lastUpdateTime ? `最后更新: ${lastUpdateTime.toLocaleTimeString()}` : ''}</span>
        ) : activeTab === 'processes' ? (
          <span>系统/网络每 {refreshInterval / 1000} 秒刷新 · 进程每 {PROCESS_REFRESH_MS / 1000} 秒刷新</span>
        ) : (
          <span>系统/网络每 {refreshInterval / 1000} 秒自动刷新</span>
        )}
      </div>
    </div>
  )
}

export default MonitorPanel
