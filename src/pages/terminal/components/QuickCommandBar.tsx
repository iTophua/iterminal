import { useEffect, useRef, useState } from 'react'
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
import { useTerminalStore } from '../../../stores/terminalStore'

const { Text } = Typography

const STORAGE_KEY = 'iterminal_quick_commands'
const COLLAPSED_KEY = 'iterminal_quick_commands_collapsed'

export interface QuickCommandItem {
  id: string
  label: string
  command: string
  autoEnter: boolean
}

// 默认快捷命令按「目标会话」的平台给，而不是本机：
// 快捷命令条把命令发到当前活动的终端会话，绝大多数是远端 SSH（Linux/macOS），与客户端跑在
// 哪个系统无关。只有本机的 Windows 本地终端才是 PowerShell。
// POSIX 一套里 Linux / macOS 的差异命令带回退。
const POSIX_DEFAULT_COMMANDS: QuickCommandItem[] = [
  { id: 'qc-ll', label: 'll', command: 'ls -lah', autoEnter: true },
  { id: 'qc-df', label: '磁盘', command: 'df -h', autoEnter: true },
  { id: 'qc-mem', label: '内存', command: 'free -h 2>/dev/null || vm_stat', autoEnter: true },
  { id: 'qc-docker', label: '容器', command: 'docker ps', autoEnter: true },
  { id: 'qc-ports', label: '端口', command: 'ss -tulpn 2>/dev/null || lsof -iTCP -sTCP:LISTEN -nP', autoEnter: true },
]

const WINDOWS_DEFAULT_COMMANDS: QuickCommandItem[] = [
  { id: 'qc-ll', label: '目录', command: 'Get-ChildItem', autoEnter: true },
  { id: 'qc-df', label: '磁盘', command: 'Get-PSDrive -PSProvider FileSystem | Format-Table Name,Used,Free -AutoSize', autoEnter: true },
  { id: 'qc-mem', label: '内存', command: "Get-CimInstance Win32_OperatingSystem | Select-Object @{n='Total(MB)';e={[math]::Round($_.TotalVisibleMemorySize/1KB)}},@{n='Free(MB)';e={[math]::Round($_.FreePhysicalMemory/1KB)}}", autoEnter: true },
  { id: 'qc-docker', label: '容器', command: 'docker ps', autoEnter: true },
  { id: 'qc-ports', label: '端口', command: 'Get-NetTCPConnection -State Listen | Sort-Object LocalPort | Format-Table LocalAddress,LocalPort,OwningProcess -AutoSize', autoEnter: true },
]

/** 仅当目标是「本机 Windows 本地终端」时为 true；远端 SSH 一律按 POSIX 处理 */
export function isWindowsLocalTerminalTarget(
  connectionId: string | null | undefined,
  platform?: string,
): boolean {
  // 本地终端的连接 id 以 local- 开头（见 open_local_shell）
  if (!connectionId || !connectionId.startsWith('local-')) return false
  const value = platform ?? (typeof navigator !== 'undefined' ? navigator.platform : '')
  return /win/i.test(value)
}

/**
 * 取默认快捷命令；返回新数组，调用方可安全修改。
 *
 * @param targetPlatform 目标会话的平台。不传 = 远端 SSH / 未知 → POSIX（主场景）。
 *   只有明确是本机 Windows 本地终端时才传 Windows 平台串（见 isWindowsLocalTerminalTarget）。
 */
export function getDefaultCommands(targetPlatform?: string): QuickCommandItem[] {
  const list = targetPlatform && /win/i.test(targetPlatform) ? WINDOWS_DEFAULT_COMMANDS : POSIX_DEFAULT_COMMANDS
  return list.map(item => ({ ...item }))
}

/** 首次使用（无已保存条目）时的默认集：命令发给远端服务器，一律 POSIX，与本机平台无关 */
function loadCommands(): QuickCommandItem[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return getDefaultCommands()
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed)) return parsed
  } catch {
    // ignore storage errors
  }
  return getDefaultCommands()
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
  /** 当前活动连接 id：用来判断「恢复默认」该给远端 POSIX 集还是本机 Windows PowerShell 集 */
  activeConnectionId?: string | null
}

export function QuickCommandBar({ onSend, activeConnectionId }: QuickCommandBarProps) {
  const [commands, setCommands] = useState<QuickCommandItem[]>(loadCommands)
  const [collapsed, setCollapsed] = useState<boolean>(loadCollapsed)
  const [modalOpen, setModalOpen] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [label, setLabel] = useState('')
  const [command, setCommand] = useState('')
  const [autoEnter, setAutoEnter] = useState(true)

  // 靠底才显示：平时收起把高度让给终端，鼠标移到窗口底部（或光标在栏上）时滑出
  const quickBarEnabled = useTerminalStore(s => s.quickBarEnabled)
  const autoHide = useTerminalStore(s => s.quickBarAutoHide)
  const [revealed, setRevealed] = useState(false)
  const barRef = useRef<HTMLDivElement>(null)
  const revealedRef = useRef(false)
  const modalOpenRef = useRef(false)
  useEffect(() => {
    revealedRef.current = revealed
    modalOpenRef.current = modalOpen
  }, [revealed, modalOpen])

  useEffect(() => {
    if (!autoHide || !quickBarEnabled) {
      setRevealed(false)
      return
    }
    let hideTimer: number | null = null
    const clearHideTimer = () => {
      if (hideTimer !== null) {
        window.clearTimeout(hideTimer)
        hideTimer = null
      }
    }
    const show = () => {
      clearHideTimer()
      if (!revealedRef.current) {
        revealedRef.current = true
        setRevealed(true)
      }
    }
    const scheduleHide = () => {
      if (hideTimer !== null || !revealedRef.current) return
      hideTimer = window.setTimeout(() => {
        hideTimer = null
        if (!modalOpenRef.current) {
          revealedRef.current = false
          setRevealed(false)
        }
      }, 280)
    }
    const onPointerMove = (e: PointerEvent) => {
      const bar = barRef.current
      if (!bar) return
      const rect = bar.getBoundingClientRect()
      const nearBottom = e.clientY >= rect.bottom - 44 && e.clientX >= rect.left - 24 && e.clientX <= rect.right + 24
      if (nearBottom) {
        show()
      } else if (!(e.target instanceof Node && bar.contains(e.target))) {
        scheduleHide()
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (modalOpenRef.current) return
      const bar = barRef.current
      if (bar && e.target instanceof Node && bar.contains(e.target)) return
      // 在终端里打字时把栏收起来，哪怕鼠标刚好停在底部
      clearHideTimer()
      if (revealedRef.current) {
        revealedRef.current = false
        setRevealed(false)
      }
    }
    window.addEventListener('pointermove', onPointerMove, { passive: true })
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      clearHideTimer()
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [autoHide, quickBarEnabled])

  const hidden = autoHide && !revealed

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
    // 按命令实际发往的会话选默认集：只有本机 Windows 本地终端用 PowerShell，其余（远端 SSH）用 POSIX
    setCommands(getDefaultCommands(isWindowsLocalTerminalTarget(activeConnectionId) ? 'Win32' : undefined))
  }

  if (!quickBarEnabled) return null

  return (
    <>
      <div
        ref={barRef}
        className="quick-command-bar"
        data-auto-hide={autoHide ? (revealed ? 'shown' : 'hidden') : undefined}
        style={{
          flexShrink: 0,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: hidden ? 0 : '2px 8px',
          // 收起时不彻底消失：留一条迷你提示（20px），让人知道底部有快捷命令；鼠标靠底滑出完整条
          ...(autoHide
            ? { height: hidden ? 20 : (collapsed ? 22 : 30), minHeight: 0 }
            : { minHeight: collapsed ? 22 : 30 }),
          overflow: hidden ? 'hidden' : 'visible',
          pointerEvents: hidden ? 'none' : undefined,
          transition: 'height 0.14s ease',
        }}
      >
        {hidden ? (
          <div className="quick-command-hint" aria-hidden="true">
            <ThunderboltOutlined className="quick-command-hint-icon" />
            <span>快捷命令</span>
            <UpOutlined className="quick-command-hint-arrow" />
          </div>
        ) : (
        /* 悬浮胶囊：半透明毛玻璃底 + 圆角，居中浮在终端底部上方（占位高度不变，不遮住终端行） */
        <div
          className="quick-command-pill"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            padding: collapsed ? '1px 8px' : '1px 8px 1px 6px',
            borderRadius: 999,
            background: 'color-mix(in srgb, var(--color-bg-elevated) 82%, transparent)',
            backdropFilter: 'blur(10px)',
            boxShadow: 'var(--shadow-sm)',
            maxWidth: '100%',
            minWidth: 0,
            overflow: 'hidden',
          }}
        >
        <Tooltip title={collapsed ? '展开快捷命令条' : '收起快捷命令条'}>
          <button
            type="button"
            className="quick-cmd-toggle"
            aria-label={collapsed ? '展开快捷命令条' : '收起快捷命令条'}
            aria-expanded={!collapsed}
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
                          role="button"
                          tabIndex={0}
                          aria-label={`编辑快捷命令 ${item.label}`}
                          onClick={(e) => {
                            e.stopPropagation()
                            openEditModal(item)
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault()
                              e.stopPropagation()
                              openEditModal(item)
                            }
                          }}
                        />
                        <CloseOutlined
                          className="quick-cmd-chip-icon quick-cmd-chip-icon--danger"
                          role="button"
                          tabIndex={0}
                          aria-label={`删除快捷命令 ${item.label}`}
                          onClick={(e) => {
                            e.stopPropagation()
                            handleRemove(item.id)
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault()
                              e.stopPropagation()
                              handleRemove(item.id)
                            }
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
                    aria-label="恢复默认快捷命令"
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
                  aria-label="添加快捷命令"
                  icon={<PlusOutlined style={{ fontSize: 11 }} />}
                  onClick={openAddModal}
                  style={{ width: 22, height: 22, padding: 0 }}
                />
              </Tooltip>
            </div>
          </>
        )}
        </div>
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
