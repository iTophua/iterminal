import { useEffect, useState } from 'react'
import { Button, Input, Modal, Switch, Tooltip, Typography } from 'antd'
import {
  DownOutlined,
  EditOutlined,
  PlusOutlined,
  ThunderboltOutlined,
  UpOutlined,
  CloseOutlined,
  UndoOutlined,
} from '@ant-design/icons'

const { Text } = Typography

const STORAGE_KEY = 'iterminal_quick_commands'
const COLLAPSED_KEY = 'iterminal_quick_commands_collapsed'

export interface QuickCommandItem {
  id: string
  label: string
  command: string
  autoEnter: boolean
}

const DEFAULT_COMMANDS: QuickCommandItem[] = [
  { id: 'qc-ll', label: 'll', command: 'ls -lah', autoEnter: true },
  { id: 'qc-df', label: '磁盘', command: 'df -h', autoEnter: true },
  { id: 'qc-mem', label: '内存', command: 'free -h', autoEnter: true },
  { id: 'qc-docker', label: '容器', command: 'docker ps', autoEnter: true },
  { id: 'qc-ports', label: '端口', command: 'ss -tulpn', autoEnter: true },
]

function loadCommands(): QuickCommandItem[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return DEFAULT_COMMANDS
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed)) return parsed
  } catch {
    // ignore storage errors
  }
  return DEFAULT_COMMANDS
}

function loadCollapsed(): boolean {
  try {
    return localStorage.getItem(COLLAPSED_KEY) === 'true'
  } catch {
    return false
  }
}

interface QuickCommandBarProps {
  onSend: (command: string, autoEnter: boolean) => void
}

export function QuickCommandBar({ onSend }: QuickCommandBarProps) {
  const [commands, setCommands] = useState<QuickCommandItem[]>(loadCommands)
  const [collapsed, setCollapsed] = useState<boolean>(loadCollapsed)
  const [modalOpen, setModalOpen] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [label, setLabel] = useState('')
  const [command, setCommand] = useState('')
  const [autoEnter, setAutoEnter] = useState(true)

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(commands))
    } catch {
      // ignore
    }
  }, [commands])

  useEffect(() => {
    try {
      localStorage.setItem(COLLAPSED_KEY, String(collapsed))
    } catch {
      // ignore
    }
  }, [collapsed])

  const openAddModal = () => {
    setEditingId(null)
    setLabel('')
    setCommand('')
    setAutoEnter(true)
    setModalOpen(true)
  }

  const openEditModal = (item: QuickCommandItem) => {
    setEditingId(item.id)
    setLabel(item.label)
    setCommand(item.command)
    setAutoEnter(item.autoEnter)
    setModalOpen(true)
  }

  const handleSave = () => {
    const cleanCmd = command.trim()
    if (!cleanCmd) return
    const cleanLabel = label.trim() || cleanCmd.slice(0, 12)

    if (editingId) {
      setCommands(prev =>
        prev.map(item =>
          item.id === editingId
            ? { ...item, label: cleanLabel, command: cleanCmd, autoEnter }
            : item
        )
      )
    } else {
      setCommands(prev => [
        ...prev,
        { id: `qc-${Date.now()}`, label: cleanLabel, command: cleanCmd, autoEnter },
      ])
    }
    setModalOpen(false)
  }

  const handleRemove = (id: string) => {
    setCommands(prev => prev.filter(item => item.id !== id))
  }

  const handleResetDefaults = () => {
    setCommands(DEFAULT_COMMANDS)
  }

  return (
    <>
      <div
        className="quick-command-bar"
        style={{
          flexShrink: 0,
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          padding: collapsed ? '2px 8px' : '4px 8px',
          background: 'color-mix(in srgb, var(--color-bg-elevated) 55%, var(--color-bg-container))',
          borderTop: '1px solid var(--hairline-border)',
          minHeight: collapsed ? 22 : 32,
          overflow: 'hidden',
        }}
      >
        <Tooltip title={collapsed ? '展开快捷命令条' : '收起快捷命令条'}>
          <button
            type="button"
            className="quick-cmd-toggle"
            onClick={() => setCollapsed(v => !v)}
          >
            <ThunderboltOutlined style={{ fontSize: 11, color: 'var(--color-primary)' }} />
            <span>快捷命令</span>
            {collapsed ? <UpOutlined style={{ fontSize: 9 }} /> : <DownOutlined style={{ fontSize: 9 }} />}
          </button>
        </Tooltip>

        {!collapsed && (
          <>
            <div className="quick-cmd-list">
              {commands.length === 0 ? (
                <span style={{ fontSize: 11, color: 'var(--color-text-tertiary)' }}>
                  暂无快捷命令，点击右侧 + 添加或
                  <button
                    type="button"
                    onClick={handleResetDefaults}
                    style={{
                      border: 'none',
                      background: 'transparent',
                      color: 'var(--color-primary)',
                      cursor: 'pointer',
                      fontSize: 11,
                      padding: '0 4px',
                    }}
                  >
                    恢复默认
                  </button>
                </span>
              ) : (
                commands.map(item => (
                  <Tooltip
                    key={item.id}
                    title={`${item.command}${item.autoEnter ? '（点击自动回车执行）' : '（点击仅填充到命令行）'}`}
                  >
                    <span
                      className="quick-cmd-chip"
                      onClick={() => onSend(item.command, item.autoEnter)}
                    >
                      <span className="quick-cmd-chip-label">{item.label}</span>
                      <span className="quick-cmd-chip-actions">
                        <EditOutlined
                          className="quick-cmd-chip-icon"
                          onClick={(e) => {
                            e.stopPropagation()
                            openEditModal(item)
                          }}
                        />
                        <CloseOutlined
                          className="quick-cmd-chip-icon quick-cmd-chip-icon--danger"
                          onClick={(e) => {
                            e.stopPropagation()
                            handleRemove(item.id)
                          }}
                        />
                      </span>
                    </span>
                  </Tooltip>
                ))
              )}
            </div>

            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 2, flexShrink: 0 }}>
              {commands.length > 0 && (
                <Tooltip title="恢复默认快捷命令">
                  <Button
                    type="text"
                    size="small"
                    icon={<UndoOutlined style={{ fontSize: 11 }} />}
                    onClick={handleResetDefaults}
                    style={{ width: 22, height: 22, padding: 0, color: 'var(--color-text-tertiary)' }}
                  />
                </Tooltip>
              )}
              <Tooltip title="添加快捷命令">
                <Button
                  type="text"
                  size="small"
                  icon={<PlusOutlined style={{ fontSize: 11 }} />}
                  onClick={openAddModal}
                  style={{ width: 22, height: 22, padding: 0 }}
                />
              </Tooltip>
            </div>
          </>
        )}
      </div>

      <Modal
        title={editingId ? '编辑快捷命令' : '添加快捷命令'}
        open={modalOpen}
        onOk={handleSave}
        onCancel={() => setModalOpen(false)}
        okText={editingId ? '保存' : '添加'}
        cancelText="取消"
        okButtonProps={{ disabled: !command.trim() }}
        width={420}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12, marginTop: 12 }}>
          <div>
            <Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 4 }}>
              名称（显示在按钮上，留空自动取命令前缀）
            </Text>
            <Input
              value={label}
              onChange={e => setLabel(e.target.value)}
              placeholder="例如：查看日志"
              maxLength={20}
            />
          </div>
          <div>
            <Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 4 }}>
              命令内容
            </Text>
            <Input
              value={command}
              onChange={e => setCommand(e.target.value)}
              placeholder="例如：tail -n 100 -f /var/log/nginx/error.log"
              onPressEnter={handleSave}
              autoFocus
            />
          </div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <Text style={{ fontSize: 13 }}>点击后自动回车执行</Text>
            <Switch checked={autoEnter} onChange={setAutoEnter} />
          </div>
        </div>
      </Modal>
    </>
  )
}
