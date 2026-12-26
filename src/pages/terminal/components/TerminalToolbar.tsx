import { Tooltip, Input, Button, App } from 'antd'
import {
  ScissorOutlined,
  ExportOutlined,
  ClearOutlined,
  SearchOutlined,
  FullscreenOutlined,
  PushpinOutlined,
  ToolOutlined,
  LeftOutlined,
  RightOutlined,
  CloseOutlined,
  BorderHorizontalOutlined,
  BorderVerticleOutlined,
} from '@ant-design/icons'
import { writeText } from '@tauri-apps/plugin-clipboard-manager'
import { formatShortcutForDisplay, type ShortcutSettings } from '../../../stores/terminalStore'

interface TerminalToolbarProps {
  sessionKey: string
  connectionName: string
  terminalInstances: React.MutableRefObject<{ [key: string]: any }>
  toolbarState: 'full' | 'ball'
  autoHideToolbar: boolean
  mouseOverBall: boolean
  searchVisible: boolean
  isFullscreen: boolean
  rightPanelWidth: number
  shortcutSettings: ShortcutSettings
  hasSplitPanel?: boolean
  onShowSearch: () => void
  onToggleFullscreen: (key: string) => void
  onSplitHorizontal: () => void
  onSplitVertical: () => void
  onCloseSplit?: () => void
  onToggleAutoHide: () => void
  onMouseLeave: () => void
  onMouseEnterBall: () => void
  setSearchText: (text: string) => void
  handleSearch: (direction: 'next' | 'prev') => void
  closeSearch: () => void
  searchText: string
}

export function TerminalToolbar({
  sessionKey,
  connectionName,
  terminalInstances,
  toolbarState,
  autoHideToolbar,
  mouseOverBall,
  searchVisible,
  isFullscreen,
  rightPanelWidth,
  shortcutSettings,
  hasSplitPanel,
  onShowSearch,
  onToggleFullscreen,
  onSplitHorizontal,
  onSplitVertical,
  onCloseSplit,
  onToggleAutoHide,
  onMouseLeave,
  onMouseEnterBall,
  setSearchText,
  handleSearch,
  closeSearch,
  searchText,
}: TerminalToolbarProps) {
  const { message } = App.useApp()

  const handleCopy = async () => {
    const term = terminalInstances.current[sessionKey]
    if (term) {
      const selection = term.getSelection()
      if (selection) {
        await writeText(selection)
        message.success('已复制')
      } else {
        message.info('请先选择要复制的内容')
      }
    }
  }

  const handleExport = async () => {
    const term = terminalInstances.current[sessionKey]
    if (!term) return

    const content = term.getSelection() || ''
    if (!content) {
      const buffer = term.buffer.active
      const lines: string[] = []
      for (let i = 0; i < buffer.length; i++) {
        lines.push(buffer.getLine(i)?.translateToString(true) || '')
      }
      const fullContent = lines.join('\n')
      if (fullContent.trim()) {
        const blob = new Blob([fullContent], { type: 'text/plain' })
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = `terminal-${connectionName}-${new Date().toISOString().slice(0, 10)}.txt`
        document.body.appendChild(a)
        a.click()
        document.body.removeChild(a)
        URL.revokeObjectURL(url)
        message.success('已导出终端输出')
      } else {
        message.info('终端无内容可导出')
      }
    } else {
      const blob = new Blob([content], { type: 'text/plain' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `terminal-selection-${connectionName}.txt`
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      URL.revokeObjectURL(url)
      message.success('已导出选中内容')
    }
  }

  const handleClear = () => {
    const term = terminalInstances.current[sessionKey]
    if (term) {
      term.clear()
      message.success('已清屏')
    }
  }

  const baseStyle: React.CSSProperties = {
    position: 'fixed',
    top: 90,
    right: 8 + rightPanelWidth,
    zIndex: 100,
    transition: 'right 0.3s ease',
  }

  const showFullToolbar = (toolbarState === 'full' && (!autoHideToolbar || mouseOverBall)) || searchVisible

  if (showFullToolbar) {
    return (
      <>
        <div
          style={{
            ...baseStyle,
            display: 'flex',
            alignItems: 'center',
            gap: 4,
            background: 'var(--color-bg-elevated)',
            borderRadius: 6,
            padding: '4px 8px',
            boxShadow: 'var(--shadow-md)',
          }}
          onMouseLeave={onMouseLeave}
        >
          <Tooltip title="复制选中内容">
            <span
              role="button"
              tabIndex={0}
              aria-label="复制选中内容"
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.currentTarget.click() } }}
              style={{ color: 'var(--color-text-tertiary)', cursor: 'pointer', padding: '4px 6px', fontSize: 14 }}
              onClick={handleCopy}
            >
              <ScissorOutlined />
            </span>
          </Tooltip>
          <Tooltip title="导出终端输出">
            <span
              role="button"
              tabIndex={0}
              aria-label="导出终端输出"
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.currentTarget.click() } }}
              style={{ color: 'var(--color-text-tertiary)', cursor: 'pointer', padding: '4px 6px', fontSize: 14 }}
              onClick={handleExport}
            >
              <ExportOutlined />
            </span>
          </Tooltip>
          <Tooltip title={`清屏 (${formatShortcutForDisplay(shortcutSettings.clearScreen)})`}>
            <span
              role="button"
              tabIndex={0}
              aria-label={`清屏 (${formatShortcutForDisplay(shortcutSettings.clearScreen)})`}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.currentTarget.click() } }}
              style={{ color: 'var(--color-text-tertiary)', cursor: 'pointer', padding: '4px 6px', fontSize: 14 }}
              onClick={handleClear}
            >
              <ClearOutlined />
            </span>
          </Tooltip>
          <Tooltip title={`搜索 (${formatShortcutForDisplay(shortcutSettings.search)})`}>
            <span
              role="button"
              tabIndex={0}
              aria-label={`搜索 (${formatShortcutForDisplay(shortcutSettings.search)})`}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.currentTarget.click() } }}
              style={{ color: 'var(--color-text-tertiary)', cursor: 'pointer', padding: '4px 6px', fontSize: 14 }}
              onClick={onShowSearch}
            >
              <SearchOutlined />
            </span>
          </Tooltip>
          <Tooltip title={isFullscreen ? '退出全屏' : '全屏'}>
            <span
              role="button"
              tabIndex={0}
              aria-label={isFullscreen ? '退出全屏' : '全屏'}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.currentTarget.click() } }}
              style={{ color: 'var(--color-text-tertiary)', cursor: 'pointer', padding: '4px 6px', fontSize: 14 }}
              onClick={() => onToggleFullscreen(sessionKey)}
            >
              <FullscreenOutlined />
            </span>
          </Tooltip>
          <Tooltip title="水平分屏">
            <span
              role="button"
              tabIndex={0}
              aria-label="水平分屏"
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.currentTarget.click() } }}
              style={{ color: 'var(--color-text-tertiary)', cursor: 'pointer', padding: '4px 6px', fontSize: 14 }}
              onClick={onSplitHorizontal}
            >
              <BorderHorizontalOutlined />
            </span>
          </Tooltip>
          <Tooltip title="垂直分屏">
            <span
              role="button"
              tabIndex={0}
              aria-label="垂直分屏"
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.currentTarget.click() } }}
              style={{ color: 'var(--color-text-tertiary)', cursor: 'pointer', padding: '4px 6px', fontSize: 14 }}
              onClick={onSplitVertical}
            >
              <BorderVerticleOutlined />
            </span>
          </Tooltip>
          {hasSplitPanel && onCloseSplit && (
            <Tooltip title="关闭分屏">
              <span
                role="button"
                tabIndex={0}
                aria-label="关闭分屏"
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.currentTarget.click() } }}
                style={{ color: 'var(--color-text-tertiary)', cursor: 'pointer', padding: '4px 6px', fontSize: 14 }}
                onClick={onCloseSplit}
              >
                <CloseOutlined />
              </span>
            </Tooltip>
          )}
          <div style={{ width: 1, height: 14, background: 'var(--color-border)', margin: '0 4px' }} />
          <Tooltip title={autoHideToolbar ? '固定工具栏' : '自动隐藏'}>
            <span
              role="button"
              tabIndex={0}
              aria-label={autoHideToolbar ? '固定工具栏' : '自动隐藏'}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.currentTarget.click() } }}
              style={{ color: autoHideToolbar ? 'var(--color-text-quaternary)' : 'var(--color-primary)', cursor: 'pointer', padding: '4px 6px', fontSize: 12 }}
              onClick={onToggleAutoHide}
            >
              <PushpinOutlined />
            </span>
          </Tooltip>
        </div>

        {searchVisible && (
          <div
            style={{
              ...baseStyle,
              top: 128,
              display: 'flex',
              alignItems: 'center',
              gap: 4,
              background: 'var(--color-bg-elevated)',
              borderRadius: 6,
              padding: '6px 8px',
              boxShadow: 'var(--shadow-md)',
            }}
          >
            <Input
              size="small"
              placeholder="搜索..."
              aria-label="搜索终端内容"
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
              onPressEnter={() => handleSearch('next')}
              style={{ width: 150, background: 'var(--color-bg-container)', border: '1px solid var(--color-border)', color: 'var(--color-text)' }}
              autoCorrect="off"
              allowClear
            />
            <Tooltip title="上一个">
              <Button size="small" aria-label="上一个匹配" title="上一个匹配" icon={<LeftOutlined />} onClick={() => handleSearch('prev')} style={{ background: 'transparent', border: 'none', color: 'var(--color-text-tertiary)' }} />
            </Tooltip>
            <Tooltip title="下一个">
              <Button size="small" aria-label="下一个匹配" title="下一个匹配" icon={<RightOutlined />} onClick={() => handleSearch('next')} style={{ background: 'transparent', border: 'none', color: 'var(--color-text-tertiary)' }} />
            </Tooltip>
            <Tooltip title="关闭">
              <Button size="small" aria-label="关闭搜索" title="关闭搜索" icon={<CloseOutlined />} onClick={closeSearch} style={{ background: 'transparent', border: 'none', color: 'var(--color-text-tertiary)' }} />
            </Tooltip>
          </div>
        )}
      </>
    )
  }

  return (
    <Tooltip title={autoHideToolbar ? '悬停展开工具栏' : '展开工具栏'}>
      <div
        role="button"
        tabIndex={0}
        aria-label={autoHideToolbar ? '悬停展开工具栏' : '展开工具栏'}
        onMouseEnter={onMouseEnterBall}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            onMouseEnterBall()
          }
        }}
        onClick={() => {
          if (!autoHideToolbar) {
            onMouseEnterBall()
          }
        }}
        style={{
          ...baseStyle,
          width: 28,
          height: 28,
          borderRadius: '50%',
          background: 'var(--color-bg-elevated)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          cursor: autoHideToolbar ? 'default' : 'pointer',
          boxShadow: 'var(--shadow-md)',
        }}
      >
        <ToolOutlined style={{ color: 'var(--color-text-tertiary)', fontSize: 14 }} />
      </div>
    </Tooltip>
  )
}