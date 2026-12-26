import { useEffect, useState } from 'react'
import { DownOutlined } from '@ant-design/icons'
import type { Terminal } from '@xterm/xterm'
import { useTerminalActivityStore } from '../../../stores/terminalActivityStore'
import { useTerminalStore } from '../../../stores/terminalStore'

/** 小鼠标图标（图标库里没有合适的） */
function MouseIcon() {
  return (
    <svg width="12" height="14" viewBox="0 0 12 14" fill="none" aria-hidden style={{ flex: 'none' }}>
      <rect x="1" y="1" width="10" height="12" rx="5" stroke="currentColor" strokeWidth="1.2" />
      <path d="M6 1.5v4" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  )
}

interface OverlayProps {
  sessionKey: string
}

interface ScrollToBottomProps extends OverlayProps {
  terminalInstances: React.MutableRefObject<Record<string, Terminal>>
}

const isMac = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform)

const MOUSE_HINT = `鼠标已交给当前程序，点击和滚动由它处理。按住 ${isMac ? '⌥' : 'Shift'} 拖动可以选中文字`

/** 未读行数的展示文本：只显示红点数字，太多时截断 */
export function formatUnread(count: number): string {
  if (count > 99) return '99+'
  return String(count)
}

/**
 * 向上翻看历史时出现在终端右下角：点一下回到最新输出。
 * 没停在底部才显示；距底部较远时带上行数。
 */
export function ScrollToBottomPill({ sessionKey, terminalInstances }: ScrollToBottomProps) {
  const gap = useTerminalActivityStore(s => s.sessions[sessionKey]?.bottomGap ?? 0)
  if (gap <= 0) return null
  return (
    <button
      type="button"
      className="term-overlay-pill"
      title="回到最新输出"
      onClick={() => {
        const term = terminalInstances.current[sessionKey]
        if (!term) return
        term.scrollToBottom()
        term.focus()
      }}
    >
      <DownOutlined style={{ fontSize: 10 }} />
      回到底部
      {gap > 1 && <b>{gap > 9999 ? '9999+' : gap} 行</b>}
    </button>
  )
}

/**
 * vim / less / tmux 等接管鼠标后出现：先显示完整说明，几秒后收成一个小图标（悬停仍可看说明）。
 * 很多人第一次遇到「在 vim 里选不中文字」都不知道原因。
 */
export function MouseCaptureHint({ sessionKey }: OverlayProps) {
  const captured = useTerminalActivityStore(s => s.sessions[sessionKey]?.mouseCaptured ?? false)
  const [expanded, setExpanded] = useState(false)

  useEffect(() => {
    if (!captured) {
      setExpanded(false)
      return
    }
    setExpanded(true)
    const timer = setTimeout(() => setExpanded(false), 6000)
    return () => clearTimeout(timer)
  }, [captured])

  if (!captured) return null
  return (
    <div className={`term-mouse-hint${expanded ? ' expanded' : ''}`} title={expanded ? undefined : MOUSE_HINT}>
      {expanded && <span>{MOUSE_HINT}</span>}
      <MouseIcon />
    </div>
  )
}

/**
 * 连接标签上的未读角标：这条连接不是当前显示的连接时，累计它所有后台会话的新输出。
 * 自己订阅状态，标签本身不用因为未读数变化而重建。
 */
export function ConnectionUnreadBadge({ connectionId }: { connectionId: string }) {
  const active = useTerminalStore(s => s.activeConnectionId === connectionId)
  const prefix = `${connectionId}_`
  const unread = useTerminalActivityStore(s => {
    if (active) return 0
    let total = 0
    for (const [key, a] of Object.entries(s.sessions)) {
      if (key.startsWith(prefix)) total += a.unread
    }
    return total
  })
  if (unread <= 0) return null
  return <i className="term-unread-badge" title={`${unread} 行新输出`}>{formatUnread(unread)}</i>
}
