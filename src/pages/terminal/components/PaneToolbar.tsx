import { Tooltip, Input } from 'antd'
import {
  ExportOutlined,
  ClearOutlined,
  FileTextOutlined,
  SearchOutlined,
  BorderHorizontalOutlined,
  BorderVerticleOutlined,
  CloseOutlined,
  LeftOutlined,
  RightOutlined,
  ToolOutlined,
  ThunderboltOutlined,
  PauseOutlined,
  CaretRightOutlined,
  ExpandOutlined,
  ShrinkOutlined,
  ColumnWidthOutlined,
  FilterOutlined,
} from '@ant-design/icons'
import { useCallback, useRef, useState, type ReactNode } from 'react'
import { SearchAddon } from '@xterm/addon-search'
import { formatShortcutForDisplay, type ShortcutSettings } from '../../../stores/terminalStore'
import { runTerminalSearch, formatSearchResult, ERROR_SEARCH_PATTERN, type TerminalSearchResult } from '../../../utils/terminalSearch'
import { toggleTerminalFreeze, useTerminalFreezeStore } from '../../../utils/terminalFreeze'
import { useMultiLineEditorStore } from '../../../stores/multiLineEditorStore'

interface PaneToolbarProps {
  sessionKey: string
  shortcutSettings: ShortcutSettings
  hasSplitPanel: boolean
  searchAddons: React.MutableRefObject<{ [key: string]: SearchAddon }>
  searchVisible: boolean
  searchText: string
  searchMode: 'normal' | 'regex' | 'wholeWord'
  /** 过滤视图（只看匹配行）是否开启 */
  searchFilter: boolean
  /** 当前一轮搜索的结果（第几个 / 共几个） */
  searchResult: TerminalSearchResult | null
  /** 终端背景色，决定搜索高亮用深色还是浅色配色 */
  themeBackground: string | undefined
  onToggleSearch: () => void
  onSearchTextChange: (text: string) => void
  onSearchModeChange: (mode: 'normal' | 'regex' | 'wholeWord') => void
  onToggleSearchFilter: () => void
  onSplitHorizontal: () => void
  onSplitVertical: () => void
  onCloseSplit?: () => void
  onClear: () => void
  onExport: () => void
  broadcastEnabled: boolean
  onToggleBroadcast: () => void
  maximized?: boolean
  onToggleMaximizePane?: () => void
  onEqualizeSplits?: () => void
}

/** 工具栏图标按钮：Tooltip + 原生可聚焦 button，带 aria-label / aria-pressed */
function ToolbarButton({
  label,
  onClick,
  active,
  children,
}: {
  label: string
  onClick: () => void
  active?: boolean
  children: ReactNode
}) {
  return (
    <Tooltip title={label}>
      <button
        type="button"
        aria-label={label}
        aria-pressed={active}
        onClick={onClick}
        style={{
          color: active ? 'var(--color-primary)' : 'var(--color-text-secondary)',
          cursor: 'pointer',
          padding: '2px 4px',
          fontSize: 12,
          background: 'transparent',
          border: 'none',
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          lineHeight: 1,
          borderRadius: 2,
        }}
      >
        {children}
      </button>
    </Tooltip>
  )
}

export function PaneToolbar({
  sessionKey,
  shortcutSettings,
  hasSplitPanel,
  searchAddons,
  searchVisible,
  searchText,
  searchMode,
  searchFilter,
  searchResult,
  themeBackground,
  onToggleSearch,
  onSearchTextChange,
  onSearchModeChange,
  onToggleSearchFilter,
  onSplitHorizontal,
  onSplitVertical,
  onCloseSplit,
  onClear,
  onExport,
  broadcastEnabled,
  onToggleBroadcast,
  maximized,
  onToggleMaximizePane,
  onEqualizeSplits,
}: PaneToolbarProps) {
  const [isHovered, setIsHovered] = useState(false)
  const toolbarRef = useRef<HTMLDivElement>(null)
  const frozen = useTerminalFreezeStore(s => Boolean(s.frozen[sessionKey]))

  // 高亮全部匹配并跳到下一个 / 上一个。textOverride 给「输入时即搜」用：那时 state 还没更新
  // eslint-disable-next-line react-hooks/preserve-manual-memoization -- 回调要到事件触发时才读 searchAddons.current（取当时的 SearchAddon），ref 对象本身恒定，依赖数组只能写 searchAddons、写不了编译器推断的 .current
  const handleSearch = useCallback((direction: 'next' | 'prev', textOverride?: string, modeOverride?: 'normal' | 'regex' | 'wholeWord') => {
    runTerminalSearch(searchAddons.current[sessionKey], textOverride ?? searchText, modeOverride ?? searchMode, direction, themeBackground)
  }, [sessionKey, searchText, searchAddons, searchMode, themeBackground])

  const showToolbar = isHovered || searchVisible

  return (
    <div
      ref={toolbarRef}
      style={{ 
        position: 'absolute', 
        top: 4, 
        right: 4, 
        zIndex: 10,
        display: 'flex',
        flexDirection: 'column',
        gap: 4,
        alignItems: 'flex-end',
      }}
      onMouseLeave={() => !searchVisible && setIsHovered(false)}
    >
      {!showToolbar && (
        <button
          type="button"
          aria-label="显示终端工具栏"
          title="显示终端工具栏"
          onClick={() => {
            setIsHovered(true)
            // 键盘激活后把焦点交给工具栏第一个按钮，避免按钮卸载后焦点掉回 body
            requestAnimationFrame(() => toolbarRef.current?.querySelector<HTMLButtonElement>('button')?.focus())
          }}
          style={{
            width: 20,
            height: 20,
            borderRadius: '50%',
            background: 'var(--color-bg-elevated)',
            border: 'none',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            cursor: 'pointer',
            boxShadow: 'var(--shadow-sm)',
            opacity: 0.6,
            transition: 'opacity 0.2s',
          }}
          onMouseEnter={() => setIsHovered(true)}
        >
          <ToolOutlined style={{ fontSize: 10, color: 'var(--color-text-tertiary)' }} />
        </button>
      )}

      {showToolbar && (
        <>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 2,
              background: 'var(--color-bg-elevated)',
              borderRadius: 4,
              padding: '2px 4px',
              boxShadow: 'var(--shadow-sm)',
            }}
          >
            <ToolbarButton
              label={`清屏 (${formatShortcutForDisplay(shortcutSettings.clearScreen)})`}
              onClick={onClear}
            >
              <ClearOutlined />
            </ToolbarButton>
            <ToolbarButton label="导出终端输出" onClick={onExport}>
              <ExportOutlined />
            </ToolbarButton>
            <ToolbarButton
              label="多行命令编辑器（Cmd/Ctrl+Shift+Enter）"
              onClick={() => useMultiLineEditorStore.getState().open(sessionKey)}
            >
              <FileTextOutlined />
            </ToolbarButton>
            <ToolbarButton
              label={`搜索 (${formatShortcutForDisplay(shortcutSettings.search)})`}
              active={searchVisible}
              onClick={onToggleSearch}
            >
              <SearchOutlined />
            </ToolbarButton>
            <ToolbarButton
              label={frozen ? '恢复输出（继续显示新输出）' : '冻结输出（暂停画面，后台继续接收）'}
              active={frozen}
              onClick={() => toggleTerminalFreeze(sessionKey)}
            >
              {frozen ? <CaretRightOutlined /> : <PauseOutlined />}
            </ToolbarButton>
            <ToolbarButton
              label={broadcastEnabled ? '输入广播：已开启（击键同步到所有终端）' : '输入广播：关闭'}
              active={broadcastEnabled}
              onClick={onToggleBroadcast}
            >
              <ThunderboltOutlined />
            </ToolbarButton>
            <div style={{ width: 1, height: 12, background: 'var(--color-border)', margin: '0 2px' }} />
            <ToolbarButton
              label={`水平分屏 (${formatShortcutForDisplay(shortcutSettings.splitHorizontal)})`}
              onClick={onSplitHorizontal}
            >
              <BorderHorizontalOutlined />
            </ToolbarButton>
            <ToolbarButton
              label={`垂直分屏 (${formatShortcutForDisplay(shortcutSettings.splitVertical)})`}
              onClick={onSplitVertical}
            >
              <BorderVerticleOutlined />
            </ToolbarButton>
            {hasSplitPanel && onCloseSplit && (
              <ToolbarButton label="关闭当前分屏" onClick={onCloseSplit}>
                <CloseOutlined />
              </ToolbarButton>
            )}
            {hasSplitPanel && onToggleMaximizePane && (
              <ToolbarButton
                label={maximized ? '还原分屏' : '最大化当前分屏（临时只显示这一块）'}
                active={maximized}
                onClick={onToggleMaximizePane}
              >
                {maximized ? <ShrinkOutlined /> : <ExpandOutlined />}
              </ToolbarButton>
            )}
            {hasSplitPanel && onEqualizeSplits && (
              <ToolbarButton label="均分全部分屏" onClick={onEqualizeSplits}>
                <ColumnWidthOutlined />
              </ToolbarButton>
            )}
          </div>

          {searchVisible && (
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: 2,
                background: 'var(--color-bg-elevated)',
                borderRadius: 4,
                padding: '3px',
                boxShadow: 'var(--shadow-sm)',
              }}
            >
              <Input
                size="small"
                placeholder="搜索..."
                aria-label="搜索终端内容"
                value={searchText}
                onChange={(e) => {
                  onSearchTextChange(e.target.value)
                  // 输入即搜：高亮全部匹配，并跳到第一个
                  const text = e.target.value
                  requestAnimationFrame(() => handleSearch('next', text))
                }}
                onPressEnter={() => handleSearch('next')}
                onKeyDown={e => { if (e.key === 'Escape') { e.preventDefault(); onToggleSearch() } }}
                allowClear
                style={{
                  width: 232,
                  background: 'var(--color-bg-container)',
                  border: '1px solid var(--color-border)', 
                  color: 'var(--color-text)', 
                  fontSize: 12,
                  height: 20,
                }}
                autoFocus
              />
              <div style={{ display: 'flex', alignItems: 'center', gap: 2, justifyContent: 'space-between', height: 18 }}>
                <div style={{ display: 'flex', gap: 2 }}>
                  <Tooltip title="普通匹配">
                    <button
                      type="button"
                      aria-label="普通匹配"
                      aria-pressed={searchMode === 'normal'}
                      style={{ 
                        color: searchMode === 'normal' ? 'var(--color-primary)' : 'var(--color-text-tertiary)', 
                        cursor: 'pointer', 
                        padding: '0 4px', 
                        fontSize: 10,
                        lineHeight: '18px',
                        background: searchMode === 'normal' ? 'var(--color-primary-bg)' : 'transparent',
                        border: 'none',
                        borderRadius: 2,
                      }}
                      onClick={() => { onSearchModeChange('normal'); requestAnimationFrame(() => handleSearch('next', searchText, 'normal')) }}
                    >
                      Aa
                    </button>
                  </Tooltip>
                  <Tooltip title="正则匹配">
                    <button
                      type="button"
                      aria-label="正则匹配"
                      aria-pressed={searchMode === 'regex'}
                      style={{ 
                        color: searchMode === 'regex' ? 'var(--color-primary)' : 'var(--color-text-tertiary)', 
                        cursor: 'pointer', 
                        padding: '0 4px', 
                        fontSize: 10,
                        lineHeight: '18px',
                        fontFamily: 'monospace',
                        background: searchMode === 'regex' ? 'var(--color-primary-bg)' : 'transparent',
                        border: 'none',
                        borderRadius: 2,
                      }}
                      onClick={() => { onSearchModeChange('regex'); requestAnimationFrame(() => handleSearch('next', searchText, 'regex')) }}
                    >
                      .*
                    </button>
                  </Tooltip>
                  <Tooltip title="全词匹配">
                    <button
                      type="button"
                      aria-label="全词匹配"
                      aria-pressed={searchMode === 'wholeWord'}
                      style={{ 
                        color: searchMode === 'wholeWord' ? 'var(--color-primary)' : 'var(--color-text-tertiary)', 
                        cursor: 'pointer', 
                        padding: '0 4px', 
                        fontSize: 10,
                        lineHeight: '18px',
                        fontFamily: 'monospace',
                        background: searchMode === 'wholeWord' ? 'var(--color-primary-bg)' : 'transparent',
                        border: 'none',
                        borderRadius: 2,
                      }}
                      onClick={() => { onSearchModeChange('wholeWord'); requestAnimationFrame(() => handleSearch('next', searchText, 'wholeWord')) }}
                    >
                      {'"a"'}
                    </button>
                  </Tooltip>
                  <Tooltip title="一键定位报错（ERROR / FAILED / PANIC / CRASH）">
                    <button
                      type="button"
                      aria-label="一键定位报错"
                      style={{
                        color: '#ef4444',
                        cursor: 'pointer',
                        padding: '0 4px',
                        fontSize: 10,
                        lineHeight: '18px',
                        fontWeight: 600,
                        borderRadius: 2,
                        background: 'transparent',
                        border: 'none',
                      }}
                      onClick={() => {
                        onSearchModeChange('regex')
                        onSearchTextChange(ERROR_SEARCH_PATTERN)
                        handleSearch('next', ERROR_SEARCH_PATTERN, 'regex')
                      }}
                    >
                      ERR
                    </button>
                  </Tooltip>
                  <Tooltip title={searchFilter ? '过滤视图已开启：只显示匹配行，再点返回终端' : '只看匹配行（过滤视图）'}>
                    <button
                      type="button"
                      aria-label="只看匹配行（过滤视图）"
                      aria-pressed={searchFilter}
                      style={{
                        color: searchFilter ? 'var(--color-primary)' : 'var(--color-text-tertiary)',
                        cursor: 'pointer',
                        padding: '0 4px',
                        fontSize: 10,
                        lineHeight: '18px',
                        background: searchFilter ? 'var(--color-primary-bg)' : 'transparent',
                        border: 'none',
                        borderRadius: 2,
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                      }}
                      onClick={onToggleSearchFilter}
                    >
                      <FilterOutlined style={{ fontSize: 11 }} />
                    </button>
                  </Tooltip>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 0 }}>
                  <span
                    title="当前第几个 / 共多少个匹配"
                    style={{
                      fontSize: 10,
                      lineHeight: '18px',
                      padding: '0 4px',
                      fontVariantNumeric: 'tabular-nums',
                      color: searchResult ? 'var(--color-text-secondary)' : 'var(--color-text-quaternary)',
                    }}
                  >
                    {formatSearchResult(searchResult, sessionKey)}
                  </span>
                  <button
                    type="button"
                    aria-label="上一个匹配"
                    title="上一个匹配（Shift+Enter）"
                    onClick={() => handleSearch('prev')}
                    style={{ cursor: 'pointer', padding: '0 4px', display: 'flex', alignItems: 'center', background: 'transparent', border: 'none' }}
                  >
                    <LeftOutlined style={{ fontSize: 10, color: 'var(--color-text-tertiary)' }} />
                  </button>
                  <button
                    type="button"
                    aria-label="下一个匹配"
                    title="下一个匹配（Enter）"
                    onClick={() => handleSearch('next')}
                    style={{ cursor: 'pointer', padding: '0 4px', display: 'flex', alignItems: 'center', background: 'transparent', border: 'none' }}
                  >
                    <RightOutlined style={{ fontSize: 10, color: 'var(--color-text-tertiary)' }} />
                  </button>
                  <button
                    type="button"
                    aria-label="关闭搜索"
                    title="关闭搜索（Esc）"
                    onClick={onToggleSearch}
                    style={{ cursor: 'pointer', padding: '0 4px', display: 'flex', alignItems: 'center', background: 'transparent', border: 'none' }}
                  >
                    <CloseOutlined style={{ fontSize: 10, color: 'var(--color-text-tertiary)' }} />
                  </button>
                </div>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  )
}
