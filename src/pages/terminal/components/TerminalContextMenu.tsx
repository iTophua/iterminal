/**
 * 终端右键菜单（portal 到 document.body）。纯展示：所有动作由 Terminal 传入。
 * 打开 / 关闭、点击外部关闭与键盘导航（↑↓ / Home / End / Enter / Esc）见 useContextMenu，
 * 它靠 #terminal-context-menu 这个 id 找到菜单。
 */
import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  BorderHorizontalOutlined,
  BorderVerticleOutlined,
  BulbOutlined,
  CheckCircleOutlined,
  CloseOutlined,
  CodeOutlined,
  CopyOutlined,
  ExportOutlined,
  FileTextOutlined,
  FormatPainterOutlined,
  MessageOutlined,
  PauseCircleOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  SearchOutlined,
  SnippetsOutlined,
} from '@ant-design/icons'
import { toggleTerminalFreeze, useTerminalFreezeStore } from '../../../utils/terminalFreeze'
import { useMultiLineEditorStore } from '../../../stores/multiLineEditorStore'

/** 终端右键菜单项：主题化的悬停 / 键盘聚焦样式，并补齐 menu 语义（键盘导航见 useContextMenu） */
function TerminalContextMenuItem({ children, onClick }: { children: ReactNode; onClick: () => void }) {
  return (
    <div
      role="menuitem"
      tabIndex={-1}
      style={{ padding: '6px 12px', cursor: 'pointer', color: 'var(--color-text)', display: 'flex', alignItems: 'center', gap: 8, outline: 'none' }}
      onClick={onClick}
      onMouseEnter={e => { e.currentTarget.style.background = 'var(--color-bg-spotlight)' }}
      onMouseLeave={e => { e.currentTarget.style.background = 'transparent' }}
      onFocus={e => {
        e.currentTarget.style.background = 'var(--color-bg-spotlight)'
        e.currentTarget.style.boxShadow = 'inset 2px 0 0 var(--color-primary)'
      }}
      onBlur={e => {
        e.currentTarget.style.background = 'transparent'
        e.currentTarget.style.boxShadow = ''
      }}
    >
      {children}
    </div>
  )
}

export interface TerminalContextMenuProps {
  /** 菜单位置（useContextMenu 已夹到窗口内） */
  x: number
  y: number
  /** 右键所在的会话 key（连接_会话）；驾驶舱的两个动作按其中的连接 id 执行 */
  sessionKey: string
  /** 右键那一刻终端里有选区：「AI 分析」显示为「AI 分析选中内容」 */
  hasSelection: boolean
  aiEnabled: boolean
  cockpitMode: boolean
  /** 经典布局：右键的会话位于分屏面板里，此时提供「关闭分屏」而不是「分屏」 */
  onSplitPanel: boolean
  onCopy: () => void
  onCopyWithColor: () => void
  onPaste: () => void
  onSelectAll: () => void
  onFind: () => void
  onFormatSelection: () => void
  onAiAnalyze: () => void
  onSendToChat: () => void
  onSplitHorizontal: () => void
  onSplitVertical: () => void
  onCloseSplit: () => void
  /** 驾驶舱：在右键的连接上新建会话窗口 / 把该连接的全部会话迁到独立窗口 */
  onCockpitNewSession: (connectionId: string) => void
  onDetachToNewWindow: (connectionId: string) => void
  /** 关闭菜单（各处自己关，不经 useContextMenu 的状态） */
  onClose: () => void
}

export function TerminalContextMenu(props: TerminalContextMenuProps) {
  const { x, y, sessionKey, hasSelection, aiEnabled, cockpitMode, onSplitPanel } = props
  const { onCopy, onCopyWithColor, onPaste, onSelectAll, onFind, onFormatSelection, onAiAnalyze, onSendToChat } = props
  const { onSplitHorizontal, onSplitVertical, onCloseSplit, onCockpitNewSession, onDetachToNewWindow, onClose } = props
  const connectionId = sessionKey.split('_')[0]
  const frozen = useTerminalFreezeStore(s => Boolean(s.frozen[sessionKey]))
  return createPortal(
    <div
      id="terminal-context-menu"
      role="menu"
      aria-label="终端右键菜单"
      style={{
        position: 'fixed',
        left: x,
        top: y,
        zIndex: 1000,
        background: 'var(--color-bg-elevated)',
        borderRadius: 4,
        boxShadow: 'var(--shadow-lg)',
        overflow: 'hidden',
        minWidth: 120,
        fontSize: 13,
      }}
      onClick={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
    >
      <TerminalContextMenuItem onClick={onCopy}><CopyOutlined /> 复制</TerminalContextMenuItem>
      <TerminalContextMenuItem onClick={onCopyWithColor}><FormatPainterOutlined /> 复制（保留颜色）</TerminalContextMenuItem>
      <TerminalContextMenuItem onClick={onPaste}><SnippetsOutlined /> 粘贴</TerminalContextMenuItem>
      <TerminalContextMenuItem onClick={onSelectAll}><CheckCircleOutlined /> 全选</TerminalContextMenuItem>
      <TerminalContextMenuItem onClick={onFind}><SearchOutlined /> 查找</TerminalContextMenuItem>
      <TerminalContextMenuItem onClick={onFormatSelection}><CodeOutlined /> 格式化查看</TerminalContextMenuItem>
      <TerminalContextMenuItem onClick={() => { useMultiLineEditorStore.getState().open(sessionKey); onClose() }}>
        <FileTextOutlined /> 多行命令编辑器
      </TerminalContextMenuItem>
      <TerminalContextMenuItem onClick={() => { toggleTerminalFreeze(sessionKey); onClose() }}>
        {frozen ? <PlayCircleOutlined /> : <PauseCircleOutlined />} {frozen ? '恢复输出' : '冻结输出（暂停画面）'}
      </TerminalContextMenuItem>
      {aiEnabled && (
        <TerminalContextMenuItem onClick={onAiAnalyze}>
          <BulbOutlined /> AI 分析{hasSelection ? '选中内容' : ''}
        </TerminalContextMenuItem>
      )}
      {aiEnabled && (
        <TerminalContextMenuItem onClick={onSendToChat}><MessageOutlined /> 发送到 AI 对话</TerminalContextMenuItem>
      )}
      <div role="separator" style={{ height: 1, background: 'var(--color-border)', margin: '3px 0' }} />
      {cockpitMode ? (
        <>
          <TerminalContextMenuItem
            onClick={() => { onCockpitNewSession(connectionId); onClose() }}
          >
            <PlusOutlined /> 新建会话窗口
          </TerminalContextMenuItem>
          <TerminalContextMenuItem
            onClick={() => { onDetachToNewWindow(connectionId); onClose() }}
          >
            <ExportOutlined /> 在新窗口打开（迁移全部会话）
          </TerminalContextMenuItem>
        </>
      ) : onSplitPanel ? (
        <TerminalContextMenuItem onClick={onCloseSplit}><CloseOutlined /> 关闭分屏</TerminalContextMenuItem>
      ) : (
        <>
          <TerminalContextMenuItem onClick={onSplitHorizontal}><BorderHorizontalOutlined /> 水平分屏</TerminalContextMenuItem>
          <TerminalContextMenuItem onClick={onSplitVertical}><BorderVerticleOutlined /> 垂直分屏</TerminalContextMenuItem>
        </>
      )}
    </div>,
    document.body,
  )
}
