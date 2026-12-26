import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Modal, Button, Input, Segmented, Select, Space, Tag, Tooltip, Switch, Spin, Empty } from 'antd'
import {
  SearchOutlined,
  ReloadOutlined,
  PauseCircleOutlined,
  PlayCircleOutlined,
  RobotOutlined,
  RightOutlined,
  DownOutlined,
  VerticalAlignBottomOutlined,
} from '@ant-design/icons'
import { invoke } from '@tauri-apps/api/core'

export interface LogContainerTarget {
  id: string
  name: string
}

interface DockerLogViewerModalProps {
  visible: boolean
  connectionId: string
  containers: LogContainerTarget[]
  onClose: () => void
  onSendToAi?: (text: string) => void
}

type LogLevel = 'error' | 'warn' | 'info' | 'other'
type LevelFilter = 'all' | 'error' | 'warn' | 'info'

interface ParsedLogLine {
  key: string
  containerId: string
  containerName: string
  colorIndex: number
  timestamp: string
  raw: string
  level: LogLevel
  jsonObj?: Record<string, unknown>
  summary?: string
}

// 用主题 token 代替写死色值；不同容器之间保持可区分
const CONTAINER_COLORS = [
  'var(--color-success)',
  'var(--color-info)',
  'var(--color-primary)',
  'var(--color-warning)',
  'var(--color-error)',
  'var(--color-text-secondary)',
]

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 搜索关键字高亮（不区分大小写） */
function Highlight({ text, query }: { text: string; query: string }) {
  const q = query.trim()
  if (!q) return <>{text}</>
  const parts = text.split(new RegExp(`(${escapeRegExp(q)})`, 'ig'))
  return (
    <>
      {parts.map((part, i) =>
        i % 2 === 1 ? (
          <mark
            key={i}
            style={{
              padding: 0,
              borderRadius: 2,
              background: 'color-mix(in srgb, var(--color-warning) 35%, transparent)',
              color: 'inherit',
            }}
          >
            {part}
          </mark>
        ) : (
          <span key={i}>{part}</span>
        ),
      )}
    </>
  )
}

export function detectLevel(text: string, jsonObj?: Record<string, unknown>): LogLevel {
  // 级别字段只认字符串 / 数字（如 "error"、30）：对象值 String() 只会得到 "[object Object]"，不参与匹配
  const rawLevel = jsonObj?.level ?? jsonObj?.lvl ?? jsonObj?.severity
  const jsonLevel = (typeof rawLevel === 'string' || typeof rawLevel === 'number' ? String(rawLevel) : '').toLowerCase()
  if (jsonLevel) {
    if (/err|fatal|crit|panic/.test(jsonLevel)) return 'error'
    if (/warn/.test(jsonLevel)) return 'warn'
    if (/info|debug|trace/.test(jsonLevel)) return 'info'
  }
  if (/\b(ERROR|FATAL|CRITICAL|EXCEPTION|FAILED|PANIC|CRASH|ENOSPC|OOM)\b/i.test(text)) return 'error'
  if (/\b(WARN|WARNING|DEPRECATED|RETRY)\b/i.test(text)) return 'warn'
  if (/\b(INFO|DEBUG|NOTICE|TRACE)\b/i.test(text)) return 'info'
  return 'other'
}

export function parseLine(
  rawLine: string,
  container: LogContainerTarget,
  colorIndex: number,
  counters: Map<string, number>,
): ParsedLogLine {
  // docker logs --timestamps 前缀形如 "2026-12-14T03:08:12.123456789Z ..."
  const tsMatch = rawLine.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?)\s+(.*)$/)
  const timestamp = tsMatch ? tsMatch[1] : ''
  const body = tsMatch ? tsMatch[2] : rawLine

  let jsonObj: Record<string, unknown> | undefined
  let summary: string | undefined
  const trimmed = body.trim()
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        jsonObj = parsed as Record<string, unknown>
        const msg = jsonObj.msg ?? jsonObj.message ?? jsonObj.error ?? jsonObj.err
        if (typeof msg === 'string' && msg.trim()) {
          summary = msg
        }
      }
    } catch {
      // not valid json
    }
  }

  // 轮询时 docker logs --tail 是滑动窗口，行号会整体偏移：key 不能带行号，
  // 用「容器 + 时间戳 + 原始内容 + 同内容出现序号」，窗口滑动时已有行的 key 保持不变
  // （否则每 3 秒整批重建，已展开的 JSON 会被收起）
  const baseKey = `${container.id}|${timestamp}|${rawLine}`
  const occurrence = (counters.get(baseKey) ?? 0) + 1
  counters.set(baseKey, occurrence)

  return {
    key: `${baseKey}|${occurrence}`,
    containerId: container.id,
    containerName: container.name,
    colorIndex,
    timestamp,
    raw: body,
    level: detectLevel(body, jsonObj),
    jsonObj,
    summary,
  }
}

export default function DockerLogViewerModal({
  visible,
  connectionId,
  containers,
  onClose,
  onSendToAi,
}: DockerLogViewerModalProps) {
  const [lines, setLines] = useState<ParsedLogLine[]>([])
  const [loading, setLoading] = useState(false)
  const [tailCount, setTailCount] = useState<number>(200)
  const [levelFilter, setLevelFilter] = useState<LevelFilter>('all')
  const [search, setSearch] = useState('')
  const [autoRefresh, setAutoRefresh] = useState(true)
  const [autoScroll, setAutoScroll] = useState(true)
  const [expandedKeys, setExpandedKeys] = useState<Record<string, boolean>>({})

  const listRef = useRef<HTMLDivElement>(null)
  // 上一次的滚动位置，用来区分「用户手动上滚」和列表内容变化引起的滚动
  const lastScrollTopRef = useRef(0)

  const fetchLogs = useCallback(async (silent = false) => {
    if (!connectionId || containers.length === 0) return
    if (!silent) setLoading(true)
    try {
      const results = await Promise.all(
        containers.map(async (c, idx) => {
          const safeId = c.id.replace(/[^a-zA-Z0-9_.-]/g, '')
          const res = await invoke<{ stdout: string; stderr: string }>('execute_command', {
            id: connectionId,
            command: `docker logs --tail ${tailCount} --timestamps ${safeId} 2>&1`,
          })
          const output = (res.stdout || res.stderr || '').split(/\r?\n/).filter(Boolean)
          const counters = new Map<string, number>()
          return output.map((line) => parseLine(line, c, idx % CONTAINER_COLORS.length, counters))
        }),
      )
      const merged = results.flat()
      if (containers.length > 1) {
        merged.sort((a, b) => a.timestamp.localeCompare(b.timestamp))
      }
      setLines(merged)
    } catch {
      // ignore transient poll error
    } finally {
      if (!silent) setLoading(false)
    }
  }, [connectionId, containers, tailCount])

  useEffect(() => {
    if (!visible) return
    void fetchLogs(false)
  }, [visible, fetchLogs])

  useEffect(() => {
    if (!visible || !autoRefresh) return
    const timer = setInterval(() => {
      void fetchLogs(true)
    }, 3000)
    return () => clearInterval(timer)
  }, [visible, autoRefresh, fetchLogs])

  const filteredLines = useMemo(() => {
    const q = search.trim().toLowerCase()
    return lines.filter(line => {
      if (levelFilter === 'error' && line.level !== 'error') return false
      if (levelFilter === 'warn' && line.level !== 'error' && line.level !== 'warn') return false
      if (levelFilter === 'info' && line.level === 'other') return false
      if (q && !line.raw.toLowerCase().includes(q) && !line.containerName.toLowerCase().includes(q)) return false
      return true
    })
  }, [lines, levelFilter, search])

  useEffect(() => {
    if (!autoScroll || !visible) return
    const el = listRef.current
    if (el) {
      requestAnimationFrame(() => {
        el.scrollTop = el.scrollHeight
        lastScrollTopRef.current = el.scrollTop
      })
    }
  }, [filteredLines.length, autoScroll, visible])

  // 用户手动向上翻看历史时暂停自动滚底，避免 3 秒刷新把视口拉回底部；要恢复点工具栏的开关
  const handleListScroll = () => {
    const el = listRef.current
    if (!el) return
    const prev = lastScrollTopRef.current
    lastScrollTopRef.current = el.scrollTop
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    if (el.scrollTop < prev - 2 && distFromBottom > 48) setAutoScroll(false)
  }

  const stats = useMemo(() => {
    let err = 0
    let warn = 0
    for (const l of lines) {
      if (l.level === 'error') err++
      else if (l.level === 'warn') warn++
    }
    return { err, warn }
  }, [lines])

  // 错误密度标尺标记点（映射到 0~100% 位置）
  const minimapMarkers = useMemo(() => {
    const total = filteredLines.length
    if (total === 0) return []
    const markers: { index: number; topPct: number; level: 'error' | 'warn' }[] = []
    for (let i = 0; i < total; i++) {
      const lv = filteredLines[i].level
      if (lv === 'error' || lv === 'warn') {
        markers.push({ index: i, topPct: (i / Math.max(1, total - 1)) * 100, level: lv })
      }
    }
    return markers
  }, [filteredLines])

  const handleAnalyzeWithAi = () => {
    if (!onSendToAi) return
    const errLines = lines.filter(l => l.level === 'error' || l.level === 'warn').slice(-40)
    const sample = (errLines.length > 0 ? errLines : lines.slice(-50))
      .map(l => `${containers.length > 1 ? `[${l.containerName}] ` : ''}${l.timestamp ? l.timestamp + ' ' : ''}${l.raw}`)
      .join('\n')
    const names = containers.map(c => c.name).join(', ')
    onSendToAi(`请分析以下 Docker 容器（${names}）的日志报错原因并给出排查与修复建议：\n\n${sample}`)
    onClose()
  }

  const toggleExpand = (key: string) => {
    setExpandedKeys(prev => ({ ...prev, [key]: !prev[key] }))
  }

  const jumpToLine = (idx: number) => {
    setAutoScroll(false)
    // 行元素上带 data-line-idx，按需查找，避免每行一个 ref 回调在刷新时反复注册/注销
    listRef.current
      ?.querySelector<HTMLElement>(`[data-line-idx="${idx}"]`)
      ?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }

  const levelColor = (lv: LogLevel) => {
    if (lv === 'error') return 'var(--color-error)'
    if (lv === 'warn') return 'var(--color-warning)'
    if (lv === 'info') return 'var(--color-info)'
    return 'var(--color-text)'
  }

  return (
    <Modal
      open={visible}
      onCancel={onClose}
      width="82vw"
      style={{ top: 32, maxWidth: 1080 }}
      footer={null}
      title={
        <Space size={8} wrap>
          <span>Docker 日志</span>
          {containers.map((c, i) => (
            <Tag
              key={c.id}
              style={{
                margin: 0,
                borderColor: CONTAINER_COLORS[i % CONTAINER_COLORS.length],
                color: CONTAINER_COLORS[i % CONTAINER_COLORS.length],
                background: 'transparent',
              }}
            >
              {c.name}
            </Tag>
          ))}
          {stats.err > 0 && <Tag color="error" style={{ margin: 0 }}>{stats.err} 错误</Tag>}
          {stats.warn > 0 && <Tag color="warning" style={{ margin: 0 }}>{stats.warn} 警告</Tag>}
        </Space>
      }
    >
      {/* 工具栏 */}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', marginBottom: 10 }}>
        <Segmented
          size="small"
          value={levelFilter}
          onChange={v => setLevelFilter(v as LevelFilter)}
          options={[
            { label: `全部 (${lines.length})`, value: 'all' },
            { label: `错误 (${stats.err})`, value: 'error' },
            { label: `警告+`, value: 'warn' },
            { label: '信息+', value: 'info' },
          ]}
        />
        <Input
          size="small"
          allowClear
          prefix={<SearchOutlined />}
          placeholder="搜索关键字…"
          value={search}
          onChange={e => setSearch(e.target.value)}
          style={{ width: 190 }}
        />
        {search.trim() && (
          <span style={{ fontSize: 12, color: 'var(--color-text-tertiary)' }}>
            命中 {filteredLines.length} / {lines.length} 行
          </span>
        )}
        <Select
          size="small"
          value={tailCount}
          onChange={setTailCount}
          style={{ width: 92 }}
          options={[
            { label: '200 行', value: 200 },
            { label: '500 行', value: 500 },
            { label: '1000 行', value: 1000 },
          ]}
        />
        <Tooltip title={autoRefresh ? '暂停自动刷新' : '恢复自动刷新（3s）'}>
          <Button
            size="small"
            icon={autoRefresh ? <PauseCircleOutlined /> : <PlayCircleOutlined />}
            type={autoRefresh ? 'default' : 'primary'}
            onClick={() => setAutoRefresh(v => !v)}
          >
            {autoRefresh ? '暂停' : '继续'}
          </Button>
        </Tooltip>
        <Button size="small" icon={<ReloadOutlined />} loading={loading} onClick={() => void fetchLogs(false)}>
          刷新
        </Button>
        <Space size={4} style={{ marginLeft: 'auto' }}>
          <Tooltip title="自动滚到底部">
            <Switch
              size="small"
              checked={autoScroll}
              onChange={setAutoScroll}
              checkedChildren={<VerticalAlignBottomOutlined />}
              unCheckedChildren={<VerticalAlignBottomOutlined />}
              aria-label="自动滚动到底部"
            />
          </Tooltip>
          {onSendToAi && (
            <Button size="small" type="primary" icon={<RobotOutlined />} onClick={handleAnalyzeWithAi}>
              交给 AI 分析
            </Button>
          )}
        </Space>
      </div>

      {/* 日志内容区 + 右侧错误密度标尺 */}
      <div style={{ position: 'relative', height: '66vh', display: 'flex' }}>
        <div
          ref={listRef}
          onScroll={handleListScroll}
          style={{
            flex: 1,
            height: '100%',
            overflow: 'auto',
            background: 'var(--color-bg-base)',
            border: '1px solid var(--color-border)',
            borderRadius: 8,
            padding: '8px 18px 8px 10px',
            fontFamily: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
            fontSize: 12,
            lineHeight: 1.55,
          }}
        >
          {loading && lines.length === 0 ? (
            <div style={{ textAlign: 'center', padding: 60 }}><Spin /></div>
          ) : filteredLines.length === 0 ? (
            <Empty description="暂无匹配日志" style={{ marginTop: 80 }} />
          ) : (
            filteredLines.map((line, idx) => {
              const isJson = Boolean(line.jsonObj)
              const expanded = Boolean(expandedKeys[line.key])
              const shortTs = line.timestamp ? line.timestamp.slice(11, 19) : ''
              const displayText = isJson && !expanded && line.summary ? line.summary : line.raw
              return (
                <div
                  key={line.key}
                  data-line-idx={idx}
                  style={{
                    padding: '2px 4px',
                    borderRadius: 4,
                    background:
                      line.level === 'error'
                        ? 'color-mix(in srgb, var(--color-error) 8%, transparent)'
                        : line.level === 'warn'
                          ? 'color-mix(in srgb, var(--color-warning) 6%, transparent)'
                          : 'transparent',
                    wordBreak: 'break-all',
                  }}
                >
                  <div
                    style={{ display: 'flex', alignItems: 'flex-start', gap: 6, cursor: isJson ? 'pointer' : 'default' }}
                    onClick={isJson ? () => toggleExpand(line.key) : undefined}
                    role={isJson ? 'button' : undefined}
                    tabIndex={isJson ? 0 : undefined}
                    aria-label={isJson ? (expanded ? '收起 JSON 日志详情' : '展开 JSON 日志详情') : undefined}
                    onKeyDown={isJson
                      ? e => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault()
                            toggleExpand(line.key)
                          }
                        }
                      : undefined}
                  >
                    {isJson && (
                      <span style={{ color: 'var(--color-text-tertiary)', marginTop: 2, fontSize: 12 }}>
                        {expanded ? <DownOutlined /> : <RightOutlined />}
                      </span>
                    )}
                    {containers.length > 1 && (
                      <span
                        style={{
                          color: CONTAINER_COLORS[line.colorIndex],
                          fontWeight: 600,
                          flexShrink: 0,
                        }}
                      >
                        [{line.containerName}]
                      </span>
                    )}
                    {shortTs && (
                      <span style={{ color: 'var(--color-text-tertiary)', flexShrink: 0 }}>{shortTs}</span>
                    )}
                    <span style={{ color: levelColor(line.level), flex: 1 }}>
                      {search.trim() ? <Highlight text={displayText} query={search} /> : displayText}
                    </span>
                  </div>
                  {isJson && expanded && (
                    <pre
                      style={{
                        margin: '4px 0 4px 18px',
                        padding: 8,
                        borderRadius: 6,
                        background: 'var(--color-bg-elevated)',
                        border: '1px solid var(--color-border)',
                        color: 'var(--color-text)',
                        fontSize: 11.5,
                        whiteSpace: 'pre-wrap',
                        overflow: 'auto',
                      }}
                    >
                      {JSON.stringify(line.jsonObj, null, 2)}
                    </pre>
                  )}
                </div>
              )
            })
          )}
        </div>

        {/* 右侧错误密度标尺 */}
        {minimapMarkers.length > 0 && (
          <div
            title="错误/警告密度标尺（点击跳转）"
            style={{
              position: 'absolute',
              right: 2,
              top: 6,
              bottom: 6,
              width: 10,
              pointerEvents: 'auto',
            }}
          >
            {minimapMarkers.map(m => (
              <div
                key={`${m.index}-${m.level}`}
                onClick={() => jumpToLine(m.index)}
                role="button"
                tabIndex={0}
                aria-label={`${m.level === 'error' ? '错误' : '警告'}日志，跳转到第 ${m.index + 1} 行`}
                onKeyDown={e => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    jumpToLine(m.index)
                  }
                }}
                style={{
                  position: 'absolute',
                  top: `${m.topPct}%`,
                  left: 1,
                  right: 1,
                  height: 3,
                  borderRadius: 1,
                  cursor: 'pointer',
                  background: m.level === 'error' ? 'var(--color-error)' : 'var(--color-warning)',
                }}
              />
            ))}
          </div>
        )}
      </div>
    </Modal>
  )
}
