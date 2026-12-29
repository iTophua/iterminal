import { Modal } from 'antd'
import { BulbOutlined, KeyOutlined } from '@ant-design/icons'
import { Fragment, useState, useEffect } from 'react'
import { APP_SHORTCUTS, useTerminalStore } from '../../../stores/terminalStore'
import { isMacPlatform } from '../shortcutDisplay'

type ShortcutCategory = 'general' | 'terminal' | 'edit' | 'session'

interface ShortcutItem {
  action: string
  shortcut: string
  category: ShortcutCategory
}

interface ShortcutHelpModalProps {
  visible: boolean
  onClose: () => void
}

const isMac = navigator.platform.toUpperCase().indexOf('MAC') >= 0

const CATEGORY_LABELS: Record<ShortcutCategory, string> = {
  general: '通用',
  terminal: '终端',
  edit: '编辑与搜索',
  session: '会话与分屏',
}

const CATEGORY_ORDER: ShortcutCategory[] = ['general', 'terminal', 'edit', 'session']

function displayShortcutKey(key: string): string {
  if (isMac) {
    if (key === 'Cmd') return '⌘'
    if (key === 'Alt') return '⌥'
    if (key === 'Ctrl') return '⌃'
    if (key === 'Shift') return '⇧'
  }
  if (key === 'ArrowRight') return '→'
  if (key === 'ArrowLeft') return '←'
  if (key === 'ArrowUp') return '↑'
  if (key === 'ArrowDown') return '↓'
  return key
}

function ShortcutKeys({ shortcut }: { shortcut: string }) {
  const parts = shortcut.split('+')
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3, flexShrink: 0 }}>
      {parts.map((key, i) => (
        <Fragment key={i}>
          <kbd
            style={{
              fontFamily: 'ui-monospace, Menlo, monospace',
              fontSize: 12,
              lineHeight: '20px',
              padding: '0 6px',
              color: 'var(--color-text)',
              background: 'var(--color-bg-elevated)',
              border: '1px solid var(--color-border)',
              borderRadius: 4,
              whiteSpace: 'nowrap',
            }}
          >
            {displayShortcutKey(key)}
          </kbd>
          {i < parts.length - 1 && (
            <span style={{ color: 'var(--color-text-tertiary)', fontSize: 10 }}>+</span>
          )}
        </Fragment>
      ))}
    </span>
  )
}

export function ShortcutHelpModal({ visible, onClose }: ShortcutHelpModalProps) {
  const shortcutSettings = useTerminalStore(state => state.shortcutSettings)
  const [shortcuts, setShortcuts] = useState<ShortcutItem[]>([])

  useEffect(() => {
    const items: ShortcutItem[] = [
      // 通用：命令面板 / 设置 / 帮助
      { action: '命令面板（驾驶舱）', shortcut: isMacPlatform() ? 'Cmd+K' : 'Ctrl+K', category: 'general' },
      { action: '打开设置', shortcut: APP_SHORTCUTS.openSettings, category: 'general' },
      { action: '快捷键帮助', shortcut: shortcutSettings.shortcutHelp, category: 'general' },
      // 终端
      { action: '清屏', shortcut: shortcutSettings.clearScreen, category: 'terminal' },
      { action: '全屏切换', shortcut: shortcutSettings.fullscreen, category: 'terminal' },
      { action: '按列选择（矩形选区）', shortcut: 'Alt+拖动', category: 'terminal' },
      // 编辑与搜索
      { action: '搜索终端内容', shortcut: shortcutSettings.search, category: 'edit' },
      { action: '复制选中内容', shortcut: shortcutSettings.copy, category: 'edit' },
      { action: '粘贴内容', shortcut: shortcutSettings.paste, category: 'edit' },
      { action: '多行命令编辑器', shortcut: isMacPlatform() ? 'Cmd+Shift+Enter' : 'Ctrl+Shift+Enter', category: 'edit' },
      { action: '查看命令历史', shortcut: shortcutSettings.showHistory, category: 'edit' },
      { action: '下一个自动补全建议', shortcut: shortcutSettings.nextSuggestion, category: 'edit' },
      { action: '上一个自动补全建议', shortcut: shortcutSettings.prevSuggestion, category: 'edit' },
      // 会话与分屏
      { action: '新建会话', shortcut: shortcutSettings.newSession, category: 'session' },
      { action: '关闭当前会话', shortcut: shortcutSettings.closeSession, category: 'session' },
      { action: '切换到下一个会话', shortcut: shortcutSettings.nextSession, category: 'session' },
      { action: '切换到上一个会话', shortcut: shortcutSettings.prevSession, category: 'session' },
      { action: '水平分屏', shortcut: shortcutSettings.splitHorizontal, category: 'session' },
      { action: '垂直分屏', shortcut: shortcutSettings.splitVertical, category: 'session' },
    ]
    setShortcuts(items)
  }, [shortcutSettings])

  return (
    <Modal
      title={
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          <KeyOutlined aria-hidden />
          快捷键列表
        </span>
      }
      open={visible}
      onCancel={onClose}
      footer={null}
      width={640}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 16, marginTop: 12 }}>
        {CATEGORY_ORDER.map(category => {
          const items = shortcuts.filter(item => item.category === category)
          if (items.length === 0) return null
          return (
            <section key={category} aria-label={CATEGORY_LABELS[category]}>
              <div
                style={{
                  fontSize: 12,
                  fontWeight: 600,
                  color: 'var(--color-text-secondary)',
                  marginBottom: 6,
                }}
              >
                {CATEGORY_LABELS[category]}
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '4px 12px' }}>
                {items.map(item => (
                  <div
                    key={item.action}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                      padding: '5px 8px',
                      background: 'var(--color-bg-spotlight)',
                      borderRadius: 6,
                    }}
                  >
                    <span style={{ fontSize: 12, color: 'var(--color-text)' }}>{item.action}</span>
                    <ShortcutKeys shortcut={item.shortcut} />
                  </div>
                ))}
              </div>
            </section>
          )
        })}
      </div>
      <div style={{ marginTop: 16, padding: 12, background: 'var(--color-bg-spotlight)', borderRadius: 6 }}>
        <div style={{ fontSize: 12, color: 'var(--color-text-secondary)', marginBottom: 8, display: 'flex', alignItems: 'center', gap: 6 }}>
          <BulbOutlined aria-hidden />
          提示
        </div>
        <ul style={{ margin: 0, paddingLeft: 16, fontSize: 12, color: 'var(--color-text-secondary)', lineHeight: 1.8 }}>
          <li>输入命令时会出现灰字建议：<kbd style={{ padding: '1px 4px', background: 'var(--color-bg-elevated)', borderRadius: 3 }}>→</kbd> 接受、<kbd style={{ padding: '1px 4px', background: 'var(--color-bg-elevated)', borderRadius: 3 }}>Esc</kbd> 隐藏，多条候选可用上面的「下一条 / 上一条建议」切换</li>
          <li><kbd style={{ padding: '1px 4px', background: 'var(--color-bg-elevated)', borderRadius: 3 }}>Tab</kbd> 仍是服务器上 shell 自带的补全，补全后会接着按补全后的命令给建议</li>
          <li>连接断开后按 <kbd style={{ padding: '1px 4px', background: 'var(--color-bg-elevated)', borderRadius: 3 }}>Enter</kbd> 可快速重连</li>
          <li>拖拽连接 Tab 到窗口边缘 60px 区域可创建新窗口</li>
        </ul>
      </div>
    </Modal>
  )
}
