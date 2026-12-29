/**
 * 历史命令弹窗：搜索、按连接过滤、收藏置顶、次数/最后使用时间展示。
 * 上下键 / 回车选择（Enter 插入、Cmd/Ctrl+Enter 或双击直接发送）；
 * 纯展示组件——键盘处理、数据加载与关闭逻辑都在 Terminal 里；搜索框的 id 被 Terminal 的自动聚焦逻辑使用
 */
import { Button, Input, List, Modal, Popconfirm, Select } from 'antd'
import { HistoryOutlined, SearchOutlined, SendOutlined, StarFilled, StarOutlined } from '@ant-design/icons'

export interface HistoryCommandItem {
  text: string
  count: number
  /** 最后执行时间（毫秒） */
  timestamp?: number
  favorite?: boolean
}

export interface HistoryConnectionOption {
  value: string
  label: string
}

export interface HistoryCommandModalProps {
  data: HistoryCommandItem[]
  searchText: string
  selectedIndex: number
  /** 关闭弹窗（取消 / Esc）；选中一条命令后也由 Terminal 关闭 */
  onCancel: () => void
  /** 搜索词变化；Terminal 同时把选中项重置为第一项 */
  onSearchChange: (text: string) => void
  onHoverItem: (index: number) => void
  /** 插入到终端命令行（不回车） */
  onSelect: (text: string) => void
  /** 直接发送到终端（双击 / Cmd/Ctrl+Enter） */
  onSend?: (text: string) => void
  /** 按连接过滤：'all' 为全部连接 */
  connectionFilter?: string
  connectionOptions?: HistoryConnectionOption[]
  onConnectionFilterChange?: (value: string) => void
  onToggleFavorite?: (text: string) => void
  /** 清空历史命令（成功提示由 Terminal 负责） */
  onClearHistory: () => void
}

export function formatHistoryTime(ts: number): string {
  try {
    const d = new Date(ts)
    const pad = (n: number) => String(n).padStart(2, '0')
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  } catch {
    return ''
  }
}

export function HistoryCommandModal({
  data,
  searchText,
  selectedIndex,
  onCancel,
  onSearchChange,
  onHoverItem,
  onSelect,
  onSend,
  connectionFilter,
  connectionOptions,
  onConnectionFilterChange,
  onToggleFavorite,
  onClearHistory,
}: HistoryCommandModalProps) {
  return (
    <Modal
      open
      onCancel={onCancel}
      footer={null}
      mask={false}
      title={
        <span>
          <HistoryOutlined style={{ marginRight: 8 }} />
          历史命令
          <Popconfirm
            title="确定清空历史命令？"
            description="此操作不可撤销"
            onConfirm={onClearHistory}
            okText="确定"
            cancelText="取消"
          >
            <Button type="link" size="small" danger style={{ marginLeft: 12 }}>
              清空
            </Button>
          </Popconfirm>
        </span>
      }
      width={640}
      centered
    >
      <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
        <Input
          id="history-search-input"
          placeholder="搜索..."
          value={searchText}
          onChange={(e) => onSearchChange(e.target.value)}
          prefix={<SearchOutlined />}
          allowClear
          style={{ flex: 1 }}
        />
        {connectionOptions && connectionOptions.length > 0 && (
          <Select
            aria-label="按连接过滤历史命令"
            value={connectionFilter ?? 'all'}
            onChange={onConnectionFilterChange}
            options={connectionOptions}
            style={{ width: 170 }}
            showSearch
            optionFilterProp="label"
          />
        )}
      </div>
      <List
        size="small"
        dataSource={data}
        locale={{ emptyText: '暂无历史命令' }}
        style={{ maxHeight: 290, overflow: 'auto' }}
        renderItem={(item: HistoryCommandItem, index: number) => {
          const active = index === selectedIndex
          return (
            <List.Item
              onClick={() => onSelect(item.text)}
              onMouseEnter={() => onHoverItem(index)}
              style={{
                cursor: 'pointer',
                background: active ? 'var(--color-primary)' : 'transparent',
                borderRadius: 4,
                padding: '8px 12px',
                gap: 10,
              }}
            >
              <span
                style={{
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  color: active ? 'var(--color-text-inverse)' : 'var(--color-text)',
                  flex: 1,
                  minWidth: 0,
                }}
              >
                {item.text}
              </span>
              <span
                style={{
                  fontSize: 11,
                  flex: 'none',
                  fontVariantNumeric: 'tabular-nums',
                  color: active ? 'color-mix(in srgb, var(--color-text-inverse) 72%, transparent)' : 'var(--color-text-tertiary)',
                }}
              >
                ×{item.count}
                {item.timestamp ? ` · ${formatHistoryTime(item.timestamp)}` : ''}
              </span>
              {onSend && (
                <button
                  type="button"
                  aria-label="直接发送命令"
                  title="直接发送到终端（Cmd/Ctrl+Enter）"
                  onClick={(e) => {
                    e.stopPropagation()
                    onSend(item.text)
                  }}
                  style={{
                    border: 'none',
                    background: 'transparent',
                    cursor: 'pointer',
                    padding: '0 2px',
                    display: 'inline-flex',
                    alignItems: 'center',
                    flex: 'none',
                    color: active ? 'var(--color-text-inverse)' : 'var(--color-text-tertiary)',
                  }}
                >
                  <SendOutlined />
                </button>
              )}
              {onToggleFavorite && (
                <button
                  type="button"
                  aria-label={item.favorite ? '取消收藏' : '收藏命令'}
                  title={item.favorite ? '取消收藏' : '收藏（置顶）'}
                  onClick={(e) => {
                    e.stopPropagation()
                    onToggleFavorite(item.text)
                  }}
                  onDoubleClick={(e) => e.stopPropagation()}
                  style={{
                    border: 'none',
                    background: 'transparent',
                    cursor: 'pointer',
                    padding: '0 2px',
                    display: 'inline-flex',
                    alignItems: 'center',
                    flex: 'none',
                    color: active ? 'var(--color-text-inverse)' : 'var(--color-text-tertiary)',
                  }}
                >
                  {item.favorite
                    ? <StarFilled style={{ color: active ? 'var(--color-text-inverse)' : 'var(--color-warning)' }} />
                    : <StarOutlined />}
                </button>
              )}
            </List.Item>
          )
        }}
      />
      <div style={{ marginTop: 8, fontSize: 11, color: 'var(--color-text-tertiary)', display: 'flex', justifyContent: 'space-between' }}>
        <span>↑↓ 选择 · Enter 插入 · Cmd/Ctrl+Enter 或行末按钮直接发送</span>
        <span>{data.length} 条</span>
      </div>
    </Modal>
  )
}
