import { useEffect, useState, useCallback, useRef, useMemo } from 'react'
import { Button, Tooltip, Empty, Select, App, Tag, Spin, Tabs, Switch, Checkbox } from 'antd'
import type { TabsProps } from 'antd'
import {
  CloseOutlined,
  ReloadOutlined,
  PlayCircleOutlined,
  PauseCircleOutlined,
  CaretRightOutlined,
  StopOutlined,
  DeleteOutlined,
  ReloadOutlined as RestartIcon,
  CodeOutlined,
  AppstoreOutlined,
  FileTextOutlined,
  DockerOutlined,
  GlobalOutlined,
  HddOutlined,
  LinkOutlined,
} from '@ant-design/icons'
import DockerLogViewerModal, { type LogContainerTarget } from './DockerLogViewerModal'
import {
  listContainers,
  listContainerStats,
  containerAction,
  listImages,
  removeImage,
  getCachedContainers,
  type ContainerInfo,
  type ImageInfo,
  type ContainerAction as DockerAction,
  type ContainerStatsMap,
} from '../services/docker'
import { useDockerFocusStore } from '../stores/dockerFocusStore'

interface DockerPanelProps {
  connectionId: string | null
  onClose: () => void
  /** 在左侧活动终端执行命令（追加回车自动运行） */
  onRunCommand?: (command: string) => void
  /** 将日志发给 AI 助手分析 */
  onSendToAi?: (text: string) => void
}

/** 容器排序方式 */
type SortBy = 'default' | 'cpu' | 'mem'

/** POSIX 单引号转义：容器 id/名称来自 docker，仍按不可信输入处理，避免命令注入 */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/** 进入容器终端的命令：优先 bash，容器里没有 bash（alpine 等）时退回 sh */
export function buildDockerExecCommand(containerId: string): string {
  const inner = 'command -v bash >/dev/null 2>&1 && exec bash || exec sh'
  return `docker exec -it ${shellQuote(containerId)} sh -c ${shellQuote(inner)}`
}

/** docker 的 state（英文）→ 中文标签；未知状态原样显示 */
const STATE_LABELS: Record<string, string> = {
  running: '运行中',
  exited: '已退出',
  paused: '已暂停',
  restarting: '重启中',
  created: '创建中',
  dead: '已死亡',
  removing: '移除中',
  'removal in progress': '移除中',
}

export function stateLabel(state: string): string {
  return STATE_LABELS[state?.toLowerCase()] ?? (state || '未知')
}

/** 保持原有颜色语义：运行中绿、正常退出灰、其他（暂停/重启/创建）黄、dead 红 */
export function stateTagColor(state: string): string {
  const s = state?.toLowerCase()
  if (s === 'running') return 'success'
  if (s === 'exited') return 'default'
  if (s === 'dead') return 'error'
  return 'warning'
}

// 静态 CSS（让 antd Tabs 内容区撑满高度），提取到组件外避免每次渲染重建
const DOCKER_TABS_CSS = `
  .docker-tabs-wrap .ant-tabs { height: 100%; display: flex; flex-direction: column; }
  .docker-tabs-wrap .ant-tabs-content-holder { flex: 1; overflow: hidden; }
  .docker-tabs-wrap .ant-tabs-content { height: 100%; }
  .docker-tabs-wrap .ant-tabs-tabpane { height: 100%; }
`

export default function DockerPanel({ connectionId, onClose, onRunCommand, onSendToAi }: DockerPanelProps) {
  const { message, modal } = App.useApp()
  const [activeTab, setActiveTab] = useState<'containers' | 'images'>('containers')
  const [logTargets, setLogTargets] = useState<LogContainerTarget[] | null>(null)
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  // 正在执行操作的容器 → action（防止连续点击重复 start/stop/remove）
  const [busyActions, setBusyActions] = useState<Record<string, DockerAction>>({})

  // 容器
  // 先用悬停预取 / 上次打开留下的缓存顶上，打开面板不用空等 docker ps
  const [containers, setContainers] = useState<ContainerInfo[]>(() => connectionId ? getCachedContainers(connectionId) ?? [] : [])
  const [loadingContainers, setLoadingContainers] = useState(false)
  // 首次列表返回后才启动 stats 轮询，避免 docker stats 和首屏 docker ps 抢 SSH / 服务器资源
  const [containersLoaded, setContainersLoaded] = useState(false)
  const [showAll, setShowAll] = useState(false)
  const [refreshInterval, setRefreshInterval] = useState(5000)
  const [paused, setPaused] = useState(false)
  const [sortBy, setSortBy] = useState<SortBy>('default')
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null)
  // stats 轮询（独立，频率低于列表轮询。docker stats --no-stream 较昂贵）
  const statsIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null)
  // 缓存最新 stats，列表轮询时 merge 进去（避免每次列表轮询都跑 stats）
  const statsCacheRef = useRef<ContainerStatsMap>({})

  // 镜像
  const [images, setImages] = useState<ImageInfo[]>([])
  const [loadingImages, setLoadingImages] = useState(false)

  // 把缓存的 stats merge 进容器列表
  const mergeStats = useCallback((list: ContainerInfo[]): ContainerInfo[] => {
    const cache = statsCacheRef.current
    if (Object.keys(cache).length === 0) return list
    return list.map(c => {
      const s = cache[c.name]
      return s ? { ...c, ...s } : c
    })
  }, [])

  // ---- 加载容器列表（轻量，只跑 docker ps）----
  const fetchContainers = useCallback(async () => {
    if (!connectionId) return
    setLoadingContainers(true)
    try {
      const list = await listContainers(connectionId, showAll)
      setContainers(mergeStats(list))
      setContainersLoaded(true)
    } catch (err) {
      message.error(`加载容器失败: ${err}`)
    } finally {
      setLoadingContainers(false)
    }
  }, [connectionId, showAll, message, mergeStats])

  // ---- 加载资源占用（昂贵，独立轮询）----
  const fetchStats = useCallback(async () => {
    if (!connectionId) return
    try {
      const stats = await listContainerStats(connectionId)
      statsCacheRef.current = stats
      // merge 到现有容器列表
      setContainers(prev => prev.map(c => {
        const s = stats[c.name]
        return s ? { ...c, ...s } : c
      }))
    } catch {
      // stats 失败不报错（不影响列表）
    }
  }, [connectionId])

  const fetchImages = useCallback(async () => {
    if (!connectionId) return
    setLoadingImages(true)
    try {
      const list = await listImages(connectionId)
      setImages(list)
    } catch (err) {
      message.error(`加载镜像失败: ${err}`)
    } finally {
      setLoadingImages(false)
    }
  }, [connectionId, message])

  // 用 ref 持有最新的 fetchContainers，避免轮询 effect 依赖函数引用。
  // 提交后同步即可：下面的轮询 effect 声明在它之后，同一轮提交里先同步再取用
  const fetchContainersRef = useRef(fetchContainers)
  useEffect(() => {
    fetchContainersRef.current = fetchContainers
  }, [fetchContainers])

  // 终端输出里点容器 ID「在 Docker 面板查看日志」：消费请求，直接打开该容器的日志查看器
  const dockerFocusRequest = useDockerFocusStore(s => s.request)
  const clearDockerFocusRequest = useDockerFocusStore(s => s.clearRequest)
  useEffect(() => {
    if (!dockerFocusRequest || dockerFocusRequest.connectionId !== connectionId) return
    const query = dockerFocusRequest.containerId
    const known = containers.length > 0
      ? containers
      : (connectionId ? getCachedContainers(connectionId) ?? [] : [])
    const match = known.find(c =>
      c.id === query || c.id.startsWith(query) || query.startsWith(c.id) || c.name === query,
    )
    setActiveTab('containers')
    setLogTargets([{ id: match?.id ?? query, name: match?.name ?? query.slice(0, 12) }])
    clearDockerFocusRequest(dockerFocusRequest.nonce)
  }, [dockerFocusRequest, connectionId, containers, clearDockerFocusRequest])

  // 容器自动刷新：只依赖真正的控制变量，不依赖 fetch 函数。
  // 首次立即拉取，不再额外等 200ms；间隔为 0 表示关闭自动刷新
  useEffect(() => {
    if (activeTab !== 'containers' || !connectionId || paused) {
      if (intervalRef.current) {
        clearInterval(intervalRef.current)
        intervalRef.current = null
      }
      return
    }
    const fetch = (): void => { void fetchContainersRef.current() }
    fetch()
    if (refreshInterval > 0) {
      intervalRef.current = setInterval(fetch, refreshInterval)
    }
    return () => {
      if (intervalRef.current) {
        clearInterval(intervalRef.current)
        intervalRef.current = null
      }
    }
  }, [activeTab, connectionId, paused, refreshInterval, showAll])

  // stats 独立轮询（15秒，比列表轮询低频。docker stats --no-stream 较昂贵）
  // 等首屏容器列表返回后再开始，避免和首屏 docker ps 抢资源
  const fetchStatsRef = useRef(fetchStats)
  useEffect(() => {
    fetchStatsRef.current = fetchStats
  }, [fetchStats])
  useEffect(() => {
    if (activeTab !== 'containers' || !connectionId || paused || !containersLoaded) {
      if (statsIntervalRef.current) {
        clearInterval(statsIntervalRef.current)
        statsIntervalRef.current = null
      }
      return
    }
    const fetchS = (): void => { void fetchStatsRef.current() }
    const initialTimer = setTimeout(() => {
      fetchS()
      statsIntervalRef.current = setInterval(fetchS, 15000)
    }, 300)
    return () => {
      clearTimeout(initialTimer)
      if (statsIntervalRef.current) {
        clearInterval(statsIntervalRef.current)
        statsIntervalRef.current = null
      }
    }
  }, [activeTab, connectionId, paused, containersLoaded])

  // 换连接时清掉上一台机器的缓存状态，先用新连接已有的缓存顶上
  useEffect(() => {
    setContainersLoaded(false)
    statsCacheRef.current = {}
    if (!connectionId) {
      setContainers([])
      return
    }
    const cached = getCachedContainers(connectionId)
    if (cached) setContainers(cached)
  }, [connectionId])

  // 切到镜像 tab 时加载
  useEffect(() => {
    if (activeTab === 'images' && connectionId && images.length === 0) {
      void fetchImages()
    }
  }, [activeTab, connectionId, images.length, fetchImages])

  // ---- 容器操作 ----
  const handleAction = useCallback((c: ContainerInfo, action: DockerAction) => {
    if (!connectionId) return
    if (busyActions[c.id]) return
    const labels: Record<DockerAction, string> = {
      start: '启动', stop: '停止', restart: '重启', kill: '强制停止', remove: '删除',
    }
    const danger = action === 'remove' || action === 'kill'
    const doAction = async () => {
      setBusyActions(prev => ({ ...prev, [c.id]: action }))
      try {
        await containerAction(connectionId, c.id, action)
        message.success(`${labels[action]}成功`)
        void fetchContainers()
      } catch (err) {
        message.error(`${labels[action]}失败: ${err}`)
      } finally {
        setBusyActions(prev => {
          const next = { ...prev }
          delete next[c.id]
          return next
        })
      }
    }
    if (danger) {
      modal.confirm({
        title: `${labels[action]}容器`,
        content: `确定${labels[action]}容器「${c.name}」吗？${action === 'remove' ? '此操作不可恢复。' : ''}`,
        okText: labels[action],
        okButtonProps: { danger: true },
        cancelText: '取消',
        onOk: doAction,
      })
    } else {
      void doAction()
    }
  }, [connectionId, busyActions, message, modal, fetchContainers])

  const handleRemoveImage = useCallback((img: ImageInfo) => {
    if (!connectionId) return
    modal.confirm({
      title: '删除镜像',
      content: `确定删除镜像「${img.repository}:${img.tag}」（${img.size}）吗？此操作不可恢复。`,
      okText: '删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: async () => {
        try {
          await removeImage(connectionId, img.id)
          message.success('已删除')
          void fetchImages()
        } catch (err) {
          message.error(`删除失败: ${err}`)
        }
      },
    })
  }, [connectionId, message, modal, fetchImages])

  // 点「日志」按钮：打开增强日志查看器（级别过滤 / 暂停 / JSON 折叠 / 错误密度条 / AI 分析）
  const handleViewLogs = useCallback((c: ContainerInfo) => {
    setLogTargets([{ id: c.id, name: c.name }])
  }, [])

  // 容器列表刷新后可能少了已勾选的容器（停止/删除），选中项按当前列表过滤，
  // 避免「聚合日志 (N)」的 N 和实际能打开的数量对不上
  const visibleSelectedIds = useMemo(() => {
    const ids = new Set(containers.map(c => c.id))
    return selectedIds.filter(id => ids.has(id))
  }, [selectedIds, containers])

  const handleToggleSelect = useCallback((id: string) => {
    setSelectedIds(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]))
  }, [])

  const handleViewAggregatedLogs = useCallback(() => {
    const targets = containers
      .filter(c => visibleSelectedIds.includes(c.id))
      .map(c => ({ id: c.id, name: c.name }))
    if (targets.length === 0) return
    setLogTargets(targets)
  }, [containers, visibleSelectedIds])

  // 点「终端」按钮：直接在左侧活动终端执行 docker exec -it
  const handleOpenTerminal = useCallback((c: ContainerInfo) => {
    if (!onRunCommand) {
      message.warning('无法连接到终端')
      return
    }
    onRunCommand(buildDockerExecCommand(c.id))
  }, [onRunCommand, message])

  // ---- 排序后的容器列表 ----
  const sortedContainers = useMemo(() => {
    if (sortBy === 'default') return containers
    const parsePercent = (s: string | null | undefined): number => {
      if (!s) return -1
      const n = parseFloat(s)
      return isNaN(n) ? -1 : n
    }
    return [...containers].sort((a, b) => {
      if (sortBy === 'cpu') return parsePercent(b.cpuPercent) - parsePercent(a.cpuPercent)
      if (sortBy === 'mem') return parsePercent(b.memPercent) - parsePercent(a.memPercent)
      return 0
    })
  }, [containers, sortBy])

  // ---- Tabs 配置 ----
  const tabs: TabsProps['items'] = [
    {
      key: 'containers',
      label: (
        <span style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <DockerOutlined /> 容器
        </span>
      ),
      children: (
        <ContainersTab
          containers={sortedContainers}
          loading={loadingContainers}
          connectionId={connectionId}
          showAll={showAll}
          setShowAll={setShowAll}
          refreshInterval={refreshInterval}
          setRefreshInterval={setRefreshInterval}
          paused={paused}
          setPaused={setPaused}
          sortBy={sortBy}
          setSortBy={setSortBy}
          onRefresh={fetchContainers}
          onAction={handleAction}
          onViewLogs={handleViewLogs}
          onOpenTerminal={handleOpenTerminal}
          selectedIds={visibleSelectedIds}
          onToggleSelect={handleToggleSelect}
          onViewAggregatedLogs={handleViewAggregatedLogs}
          busyActions={busyActions}
        />
      ),
    },
    {
      key: 'images',
      label: (
        <span style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <AppstoreOutlined /> 镜像
        </span>
      ),
      children: (
        <ImagesTab
          images={images}
          loading={loadingImages}
          onRefresh={fetchImages}
          onRemove={handleRemoveImage}
        />
      ),
    },
  ]

  return (
    <div style={{
      width: '100%', height: '100%', display: 'flex', flexDirection: 'column',
      background: 'var(--color-bg-container)',
    }}>
      {/* 头部 */}
      <div style={{
        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
        padding: '8px 10px', borderBottom: '1px solid var(--color-border)', flexShrink: 0,
      }}>
        <span style={{ fontWeight: 600, display: 'flex', alignItems: 'center', gap: 6, fontSize: 14 }}>
          <DockerOutlined style={{ color: 'var(--color-primary)' }} /> Docker 管理
        </span>
        <Tooltip title="关闭">
          <Button size="small" type="text" icon={<CloseOutlined />} onClick={onClose} aria-label="关闭 Docker 管理" />
        </Tooltip>
      </div>

      <div style={{ flex: 1, overflow: 'hidden' }} className="docker-tabs-wrap">
        <Tabs
          activeKey={activeTab}
          onChange={(k) => setActiveTab(k as 'containers' | 'images')}
          size="small"
          items={tabs}
          style={{ height: '100%' }}
          tabBarStyle={{ padding: '0 10px', margin: 0 }}
          destroyOnHidden={false}
        />
        <style>{DOCKER_TABS_CSS}</style>
      </div>

      {logTargets && connectionId && (
        <DockerLogViewerModal
          visible={true}
          connectionId={connectionId}
          containers={logTargets}
          onClose={() => setLogTargets(null)}
          onSendToAi={onSendToAi}
        />
      )}
    </div>
  )
}

// ============ 容器 Tab ============

function ContainersTab({
  containers, loading, connectionId, showAll, setShowAll,
  refreshInterval, setRefreshInterval, paused, setPaused,
  sortBy, setSortBy,
  onRefresh, onAction, onViewLogs, onOpenTerminal,
  selectedIds, onToggleSelect, onViewAggregatedLogs,
  busyActions,
}: {
  containers: ContainerInfo[]
  loading: boolean
  connectionId: string | null
  showAll: boolean
  setShowAll: (v: boolean) => void
  refreshInterval: number
  setRefreshInterval: (v: number) => void
  paused: boolean
  setPaused: (v: boolean) => void
  sortBy: SortBy
  setSortBy: (v: SortBy) => void
  onRefresh: () => void
  onAction: (c: ContainerInfo, action: DockerAction) => void
  onViewLogs: (c: ContainerInfo) => void
  onOpenTerminal: (c: ContainerInfo) => void
  selectedIds: string[]
  onToggleSelect: (id: string) => void
  onViewAggregatedLogs: () => void
  /** 容器 id → 正在执行的操作 */
  busyActions: Record<string, DockerAction>
}) {
  if (!connectionId) {
    return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="请先连接服务器" style={{ marginTop: 60 }} />
  }

  return (
    <div style={{ height: '100%', overflow: 'auto', display: 'flex', flexDirection: 'column' }}>
      {/* 工具栏：拆两行，360px 抽屉宽度下刷新 / 间隔 / 排序 / 显示已停止都不被裁掉 */}
      <div style={{
        padding: '6px 10px',
        borderBottom: '1px solid var(--color-border)', flexShrink: 0,
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <Tooltip title="刷新">
            <Button size="small" type="text" icon={<ReloadOutlined />} onClick={onRefresh} loading={loading} aria-label="刷新容器列表" />
          </Tooltip>
          <Tooltip title={paused ? '恢复自动刷新' : '暂停自动刷新'}>
            <Button size="small" type="text"
              icon={paused ? <PlayCircleOutlined /> : <PauseCircleOutlined />}
              onClick={() => setPaused(!paused)}
              aria-label={paused ? '恢复自动刷新' : '暂停自动刷新'}
            />
          </Tooltip>
          <Select
            size="small"
            value={refreshInterval}
            onChange={setRefreshInterval}
            style={{ width: 76 }}
            options={[
              { label: '3秒', value: 3000 },
              { label: '5秒', value: 5000 },
              { label: '10秒', value: 10000 },
              { label: '关', value: 0 },
            ]}
          />
          {/* 排序收进下拉，替代原来占宽的 Segmented */}
          <Select
            size="small"
            value={sortBy}
            onChange={setSortBy}
            style={{ width: 96 }}
            options={[
              { label: '默认排序', value: 'default' },
              { label: '按 CPU', value: 'cpu' },
              { label: '按内存', value: 'mem' },
            ]}
          />
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6, flexWrap: 'wrap' }}>
          {selectedIds.length >= 2 && (
            <Button size="small" type="primary" icon={<FileTextOutlined />} onClick={onViewAggregatedLogs}>
              聚合日志 ({selectedIds.length})
            </Button>
          )}
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, marginLeft: 'auto' }}>
            <span style={{ color: 'var(--color-text-secondary)' }}>显示已停止</span>
            <Switch size="small" checked={showAll} onChange={setShowAll} aria-label="显示已停止的容器" />
          </div>
        </div>
      </div>

      {/* 列表 */}
      <div style={{ flex: 1, overflow: 'auto', padding: '6px 10px' }}>
        {loading && containers.length === 0 ? (
          <div style={{ textAlign: 'center', padding: 40 }}><Spin /></div>
        ) : containers.length === 0 ? (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE}
            description={showAll ? '无容器' : '无运行中容器（打开"显示已停止"查看全部）'}
            style={{ marginTop: 40 }}
          />
        ) : (
          containers.map(c => (
            <ContainerCard
              key={c.id}
              c={c}
              selected={selectedIds.includes(c.id)}
              onToggleSelect={() => onToggleSelect(c.id)}
              onAction={onAction}
              onViewLogs={onViewLogs}
              onOpenTerminal={onOpenTerminal}
              busyAction={busyActions[c.id]}
            />
          ))
        )}
      </div>
    </div>
  )
}

/// CPU 占用百分比 → Tag 颜色（高占用显红）
function cpuColor(cpuPercent: string): string {
  const num = parseFloat(cpuPercent)
  if (isNaN(num)) return 'default'
  if (num >= 90) return 'red'
  if (num >= 50) return 'orange'
  if (num >= 20) return 'gold'
  return 'green'
}

function ContainerCard({
  c, selected, onToggleSelect, onAction, onViewLogs, onOpenTerminal, busyAction,
}: {
  c: ContainerInfo
  selected: boolean
  onToggleSelect: () => void
  onAction: (c: ContainerInfo, action: DockerAction) => void
  onViewLogs: (c: ContainerInfo) => void
  onOpenTerminal: (c: ContainerInfo) => void
  /** 该容器正在执行的操作（执行中禁用全部操作按钮，避免连点） */
  busyAction?: DockerAction
}) {
  const isRunning = c.state === 'running'
  const busy = Boolean(busyAction)
  const cpuTagColor = c.cpuPercent ? cpuColor(c.cpuPercent) : undefined

  return (
    <div style={{
      border: '1px solid var(--color-border)', borderRadius: 4, padding: '8px 10px',
      marginBottom: 8, background: 'var(--color-bg-elevated)',
    }}>
      {/* 第一行：状态+名称+镜像 | 删除按钮（右上角） */}
      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 8 }}>
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <Tooltip title="勾选多个容器可查看聚合日志">
              <Checkbox checked={selected} onChange={onToggleSelect} aria-label={`选择容器 ${c.name}`} />
            </Tooltip>
            <Tag color={stateTagColor(c.state)} style={{ margin: 0 }}>{stateLabel(c.state)}</Tag>
            <span style={{ fontWeight: 600, fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {c.name}
            </span>
          </div>
          <div style={{ fontSize: 11, color: 'var(--color-text-tertiary)', marginTop: 2 }}>
            {c.image}
          </div>
        </div>
        {/* 删除按钮移到右上角 */}
        <Tooltip title="删除容器">
          <Button
            size="small"
            type="text"
            danger
            icon={<DeleteOutlined />}
            onClick={() => onAction(c, 'remove')}
            disabled={busy}
            loading={busyAction === 'remove'}
            aria-label={`删除容器 ${c.name}`}
            style={{ flexShrink: 0 }}
          />
        </Tooltip>
      </div>
      {/* 状态行 */}
      <div style={{ fontSize: 11, color: 'var(--color-text-secondary)', marginTop: 4 }}>
        {c.status}
        {c.ports && (
          <span style={{ marginLeft: 8, display: 'inline-flex', alignItems: 'center', gap: 3 }}>
            <LinkOutlined /> {c.ports}
          </span>
        )}
      </div>
      {/* 资源占用（仅运行中容器有数据） */}
      {isRunning && (c.cpuPercent || c.memUsage || c.netIo) && (
        <div style={{
          display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 6,
          fontSize: 11, color: 'var(--color-text-tertiary)',
        }}>
          {c.cpuPercent && (
            <Tag style={{ margin: 0, fontSize: 11 }} color={cpuTagColor}>
              CPU {c.cpuPercent}
            </Tag>
          )}
          {c.memUsage && (
            <Tag style={{ margin: 0, fontSize: 11 }}>
              内存 {c.memUsage}
              {c.memPercent && <span style={{ color: 'var(--color-text-tertiary)' }}> ({c.memPercent})</span>}
            </Tag>
          )}
          {c.netIo && (
            <span title="网络 上行/下行" style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
              <GlobalOutlined /> {c.netIo}
            </span>
          )}
          {c.blockIo && (
            <span title="磁盘 读/写" style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
              <HddOutlined /> {c.blockIo}
            </span>
          )}
        </div>
      )}
      {/* 操作按钮（无删除，删除在右上角） */}
      <div style={{ display: 'flex', gap: 4, marginTop: 6, flexWrap: 'wrap' }}>
        {isRunning ? (
          <Button size="small" type="text" icon={<StopOutlined />}
            onClick={() => onAction(c, 'stop')} disabled={busy} loading={busyAction === 'stop'}>停止</Button>
        ) : (
          <Button size="small" type="text" icon={<CaretRightOutlined />}
            onClick={() => onAction(c, 'start')} disabled={busy} loading={busyAction === 'start'}>启动</Button>
        )}
        <Button size="small" type="text" icon={<RestartIcon />}
          onClick={() => onAction(c, 'restart')} disabled={busy} loading={busyAction === 'restart'}>重启</Button>
        {isRunning && (
          <Button size="small" type="text" icon={<CodeOutlined />} onClick={() => onOpenTerminal(c)} disabled={busy}>终端</Button>
        )}
        <Button size="small" type="text" icon={<FileTextOutlined />} onClick={() => onViewLogs(c)} disabled={busy}>日志</Button>
      </div>
    </div>
  )
}

// ============ 镜像 Tab ============

function ImagesTab({
  images, loading, onRefresh, onRemove,
}: {
  images: ImageInfo[]
  loading: boolean
  onRefresh: () => void
  onRemove: (img: ImageInfo) => void
}) {
  return (
    <div style={{ height: '100%', overflow: 'auto', display: 'flex', flexDirection: 'column' }}>
      <div style={{
        display: 'flex', alignItems: 'center', gap: 6, padding: '6px 10px',
        borderBottom: '1px solid var(--color-border)', flexShrink: 0,
      }}>
        <Tooltip title="刷新">
          <Button size="small" type="text" icon={<ReloadOutlined />} onClick={onRefresh} loading={loading} aria-label="刷新镜像列表" />
        </Tooltip>
        <span style={{ fontSize: 12, color: 'var(--color-text-secondary)' }}>共 {images.length} 个镜像</span>
      </div>
      <div style={{ flex: 1, overflow: 'auto', padding: '6px 10px' }}>
        {loading && images.length === 0 ? (
          <div style={{ textAlign: 'center', padding: 40 }}><Spin /></div>
        ) : images.length === 0 ? (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="无镜像" style={{ marginTop: 40 }} />
        ) : (
          images.map(img => (
            <div key={img.id} style={{
              border: '1px solid var(--color-border)', borderRadius: 4, padding: '8px 10px',
              marginBottom: 6, display: 'flex', alignItems: 'center', justifyContent: 'space-between',
            }}>
              <div style={{ minWidth: 0, flex: 1 }}>
                <div style={{ fontSize: 13, fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {img.repository}
                  {img.tag && img.tag !== '<none>' && (
                    <Tag style={{ marginLeft: 6, fontSize: 11 }}>{img.tag}</Tag>
                  )}
                </div>
                <div style={{ fontSize: 11, color: 'var(--color-text-tertiary)', marginTop: 2 }}>
                  {img.size} · {img.id.slice(0, 19)}
                </div>
              </div>
              <Button size="small" type="text" danger icon={<DeleteOutlined />} onClick={() => onRemove(img)}
                aria-label={`删除镜像 ${img.repository}:${img.tag}`}>
                删除
              </Button>
            </div>
          ))
        )}
      </div>
    </div>
  )
}
