/**
 * 历史命令弹窗：搜索、上下键 / 回车选择。纯展示组件——键盘处理、数据加载与关闭逻辑都在 Terminal 里；
 * 输入框的 id 被 Terminal 的自动聚焦逻辑使用
 */
import { Button, Input, List, Modal, Popconfirm } from 'antd'
import { HistoryOutlined, SearchOutlined } from '@ant-design/icons'

export interface HistoryCommandItem {
  text: string
  count: number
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
  onSelect: (text: string) => void
  /** 清空当前连接的历史命令（成功提示由 Terminal 负责） */
  onClearHistory: () => void
}

export function HistoryCommandModal({
  data,
  searchText,
  selectedIndex,
  onCancel,
  onSearchChange,
  onHoverItem,
  onSelect,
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
      width={500}
      centered
    >
      <Input
        id="history-search-input"
        placeholder="搜索..."
        value={searchText}
        onChange={(e) => onSearchChange(e.target.value)}
        prefix={<SearchOutlined />}
        allowClear
        style={{ marginBottom: 12 }}
      />
      <List
        size="small"
        dataSource={data}
        style={{ maxHeight: 250, overflow: 'auto' }}
        renderItem={(item: HistoryCommandItem, index: number) => (
          <List.Item
            onClick={() => onSelect(item.text)}
            onMouseEnter={() => onHoverItem(index)}
            style={{
              cursor: 'pointer',
              background: index === selectedIndex ? 'var(--color-primary)' : 'transparent',
              borderRadius: 4,
              padding: '8px 12px',
            }}
          >
            <span
              style={{
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                color: index === selectedIndex ? 'var(--color-text-inverse)' : 'var(--color-text)',
                flex: 1,
              }}
            >
              {item.text}
            </span>
          </List.Item>
        )}
      />
    </Modal>
  )
}
