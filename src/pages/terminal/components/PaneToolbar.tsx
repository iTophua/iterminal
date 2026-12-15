import { Tooltip, Input } from 'antd'
import {
  ExportOutlined,
  ClearOutlined,
  SearchOutlined,
  BorderHorizontalOutlined,
  BorderVerticleOutlined,
  CloseOutlined,
  LeftOutlined,
  RightOutlined,
  ToolOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons'
import { useCallback, useState } from 'react'
import { SearchAddon } from '@xterm/addon-search'
import type { ShortcutSettings } from '../../../stores/terminalStore'
import { runTerminalSearch, formatSearchResult, ERROR_SEARCH_PATTERN, type TerminalSearchResult } from '../../../utils/terminalSearch'

interface PaneToolbarProps {
  sessionKey: string
  shortcutSettings: ShortcutSettings
  hasSplitPanel: boolean
  searchAddons: React.MutableRefObject<{ [key: string]: SearchAddon }>
  searchVisible: boolean
  searchText: string
  searchMode: 'normal' | 'regex' | 'wholeWord'
  /** 当前一轮搜索的结果（第几个 / 共几个） */
  searchResult: TerminalSearchResult | null
  /** 终端背景色，决定搜索高亮用深色还是浅色配色 */
  themeBackground: string | undefined
  onToggleSearch: () => void
  onSearchTextChange: (text: string) => void
  onSearchModeChange: (mode: 'normal' | 'regex' | 'wholeWord') => void
  onSplitHorizontal: () => void
  onSplitVertical: () => void
  onCloseSplit?: () => void
  onClear: () => void
  onExport: () => void
  broadcastEnabled: boolean
  onToggleBroadcast: () => void
}

export function PaneToolbar({
  sessionKey,
  shortcutSettings,
  hasSplitPanel,
  searchAddons,
  searchVisible,
  searchText,
  searchMode,
  searchResult,
  themeBackground,
  onToggleSearch,
  onSearchTextChange,
  onSearchModeChange,
  onSplitHorizontal,
  onSplitVertical,
  onCloseSplit,
  onClear,
  onExport,
  broadcastEnabled,
  onToggleBroadcast,
}: PaneToolbarProps) {
  const [isHovered, setIsHovered] = useState(false)

  // 高亮全部匹配并跳到下一个 / 上一个。textOverride 给「输入时即搜」用：那时 state 还没更新
  const handleSearch = useCallback((direction: 'next' | 'prev', textOverride?: string, modeOverride?: 'normal' | 'regex' | 'wholeWord') => {
    runTerminalSearch(searchAddons.current[sessionKey], textOverride ?? searchText, modeOverride ?? searchMode, direction, themeBackground)
  }, [sessionKey, searchText, searchAddons, searchMode, themeBackground])

  const showToolbar = isHovered || searchVisible

  return (
    <div 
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
        <div
          style={{
            width: 20,
            height: 20,
            borderRadius: '50%',
            background: 'var(--color-bg-elevated)',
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
        </div>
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
            <Tooltip title={`清屏 (${shortcutSettings.clearScreen})`}>
              <span
                style={{ color: 'var(--color-text-tertiary)', cursor: 'pointer', padding: '2px 4px', fontSize: 12 }}
                onClick={onClear}
              >
                <ClearOutlined />
              </span>
            </Tooltip>
            <Tooltip title="导出终端输出">
              <span
                style={{ color: 'var(--color-text-tertiary)', cursor: 'pointer', padding: '2px 4px', fontSize: 12 }}
                onClick={onExport}
              >
                <ExportOutlined />
              </span>
            </Tooltip>
            <Tooltip title="搜索">
              <span
                style={{ color: searchVisible ? 'var(--color-primary)' : 'var(--color-text-tertiary)', cursor: 'pointer', padding: '2px 4px', fontSize: 12 }}
                onClick={onToggleSearch}
              >
                <SearchOutlined />
              </span>
            </Tooltip>
            <Tooltip title={broadcastEnabled ? '输入广播：已开启（击键同步到所有终端）' : '输入广播：关闭'}>
              <span
                style={{ color: broadcastEnabled ? 'var(--color-primary)' : 'var(--color-text-tertiary)', cursor: 'pointer', padding: '2px 4px', fontSize: 12 }}
                onClick={onToggleBroadcast}
              >
                <ThunderboltOutlined />
              </span>
            </Tooltip>
            <div style={{ width: 1, height: 12, background: 'var(--color-border)', margin: '0 2px' }} />
            <Tooltip title={`水平分屏 (${shortcutSettings.splitHorizontal})`}>
              <span
                style={{ color: 'var(--color-text-tertiary)', cursor: 'pointer', padding: '2px 4px', fontSize: 12 }}
                onClick={onSplitHorizontal}
              >
                <BorderHorizontalOutlined />
              </span>
            </Tooltip>
            <Tooltip title={`垂直分屏 (${shortcutSettings.splitVertical})`}>
              <span
                style={{ color: 'var(--color-text-tertiary)', cursor: 'pointer', padding: '2px 4px', fontSize: 12 }}
                onClick={onSplitVertical}
              >
                <BorderVerticleOutlined />
              </span>
            </Tooltip>
            {hasSplitPanel && onCloseSplit && (
              <Tooltip title="关闭当前分屏">
                <span
                  style={{ color: 'var(--color-text-tertiary)', cursor: 'pointer', padding: '2px 4px', fontSize: 12 }}
                  onClick={onCloseSplit}
                >
                  <CloseOutlined />
                </span>
              </Tooltip>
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
                value={searchText}
                onChange={(e) => {
                  onSearchTextChange(e.target.value)
                  // 输入即搜：高亮全部匹配，并跳到第一个
                  const text = e.target.value
                  requestAnimationFrame(() => handleSearch('next', text))
                }}
                onPressEnter={() => handleSearch('next')}
                allowClear
                style={{
                  width: 204,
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
                    <span
                      style={{ 
                        color: searchMode === 'normal' ? 'var(--color-primary)' : 'var(--color-text-tertiary)', 
                        cursor: 'pointer', 
                        padding: '0 4px', 
                        fontSize: 10,
                        lineHeight: '18px',
                        background: searchMode === 'normal' ? 'var(--color-primary-bg)' : 'transparent',
                        borderRadius: 2,
                      }}
                      onClick={() => { onSearchModeChange('normal'); requestAnimationFrame(() => handleSearch('next', searchText, 'normal')) }}
                    >
                      Aa
                    </span>
                  </Tooltip>
                  <Tooltip title="正则匹配">
                    <span
                      style={{ 
                        color: searchMode === 'regex' ? 'var(--color-primary)' : 'var(--color-text-tertiary)', 
                        cursor: 'pointer', 
                        padding: '0 4px', 
                        fontSize: 10,
                        lineHeight: '18px',
                        fontFamily: 'monospace',
                        background: searchMode === 'regex' ? 'var(--color-primary-bg)' : 'transparent',
                        borderRadius: 2,
                      }}
                      onClick={() => { onSearchModeChange('regex'); requestAnimationFrame(() => handleSearch('next', searchText, 'regex')) }}
                    >
                      .*
                    </span>
                  </Tooltip>
                  <Tooltip title="全词匹配">
                    <span
                      style={{ 
                        color: searchMode === 'wholeWord' ? 'var(--color-primary)' : 'var(--color-text-tertiary)', 
                        cursor: 'pointer', 
                        padding: '0 4px', 
                        fontSize: 10,
                        lineHeight: '18px',
                        fontFamily: 'monospace',
                        background: searchMode === 'wholeWord' ? 'var(--color-primary-bg)' : 'transparent',
                        borderRadius: 2,
                      }}
                      onClick={() => { onSearchModeChange('wholeWord'); requestAnimationFrame(() => handleSearch('next', searchText, 'wholeWord')) }}
                    >
                      "a"
                    </span>
                  </Tooltip>
                  <Tooltip title="一键定位报错（ERROR / FAILED / PANIC / CRASH）">
                    <span
                      style={{
                        color: '#ef4444',
                        cursor: 'pointer',
                        padding: '0 4px',
                        fontSize: 10,
                        lineHeight: '18px',
                        fontWeight: 600,
                        borderRadius: 2,
                      }}
                      onClick={() => {
                        onSearchModeChange('regex')
                        onSearchTextChange(ERROR_SEARCH_PATTERN)
                        handleSearch('next', ERROR_SEARCH_PATTERN, 'regex')
                      }}
                    >
                      ERR
                    </span>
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
                  <span onClick={() => handleSearch('prev')} style={{ cursor: 'pointer', padding: '0 4px', display: 'flex', alignItems: 'center' }}>
                    <LeftOutlined style={{ fontSize: 10, color: 'var(--color-text-tertiary)' }} />
                  </span>
                  <span onClick={() => handleSearch('next')} style={{ cursor: 'pointer', padding: '0 4px', display: 'flex', alignItems: 'center' }}>
                    <RightOutlined style={{ fontSize: 10, color: 'var(--color-text-tertiary)' }} />
                  </span>
                  <span onClick={onToggleSearch} style={{ cursor: 'pointer', padding: '0 4px', display: 'flex', alignItems: 'center' }}>
                    <CloseOutlined style={{ fontSize: 10, color: 'var(--color-text-tertiary)' }} />
                  </span>
                </div>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  )
}