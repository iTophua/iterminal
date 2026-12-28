import { Layout, Menu, Badge, Tooltip } from 'antd'
import { useNavigate, useLocation } from 'react-router-dom'
import { CloudServerOutlined, DesktopOutlined, CodeOutlined, SwapOutlined, SettingOutlined, GithubOutlined, ThunderboltOutlined, FileTextOutlined, RocketOutlined, MenuFoldOutlined, MenuUnfoldOutlined } from '@ant-design/icons'
import { useEffect, useMemo } from 'react'
import { open } from '@tauri-apps/plugin-shell'
import { useTerminalStore } from '../stores/terminalStore'
import { useTransferStore } from '../stores/transferStore'
import { useUpdateStore } from '../stores/updateStore'
import { STORAGE_KEYS } from '../config/constants'

const { Sider } = Layout

function Sidebar() {
  const navigate = useNavigate()
  const location = useLocation()
  const collapsed = useTerminalStore(state => state.sidebarCollapsed)
  const setSidebarCollapsed = useTerminalStore(state => state.setSidebarCollapsed)
  const connections = useTerminalStore(state => state.allConnections)
  const connectedCount = useTerminalStore(state => state.connectedConnections.length)
  const transferringCount = useTransferStore(state => state.transferringCount)
  const setSettingsVisible = useTerminalStore(state => state.setSettingsVisible)
  const updateInfo = useUpdateStore(state => state.updateInfo)
  const updateStatus = useUpdateStore(state => state.status)
  const updateProgress = useUpdateStore(state => state.progress)
  const hasUpdate = Boolean(updateInfo?.has_update)

  // 点更新入口：直接下载并更新，不打开「关于」。进度和状态显示在这个入口自己身上
  const startUpdate = () => {
    void useUpdateStore.getState().installNow()
  }

  const groups = useMemo(() => {
    const uniqueGroups = [...new Set(connections.map(c => c.group))]
    return ['全部', ...uniqueGroups]
  }, [connections])

  const groupCounts = useMemo(() => {
    const counts: Record<string, number> = { '全部': connections.length }
    connections.forEach(c => {
      counts[c.group] = (counts[c.group] || 0) + 1
    })
    return counts
  }, [connections])

  useEffect(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEYS.SIDEBAR_COLLAPSED)
      if (saved !== null) {
        const parsed = JSON.parse(saved)
        if (typeof parsed === 'boolean' && parsed !== collapsed) {
          setSidebarCollapsed(parsed)
        }
      }
    } catch {
      // localStorage 被禁用或存的值损坏：忽略，沿用默认折叠状态
    }
    // 仅挂载时从 localStorage 恢复一次
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 原因：只在挂载时从 localStorage 恢复一次折叠状态；collapsed 只用来避免写入同值，若进依赖，每次切换折叠都会在下面的 effect 回写之前把旧值读回来，把刚切换的状态打回去
  }, [])

  useEffect(() => {
    localStorage.setItem(STORAGE_KEYS.SIDEBAR_COLLAPSED, JSON.stringify(collapsed))
  }, [collapsed])

  const selectedKey = useMemo(() => {
    if (location.pathname !== '/connections') {
      return location.pathname
    }
    const params = new URLSearchParams(location.search)
    const group = params.get('group') || '全部'
    return group === '全部' ? '/connections' : `/connections?group=${encodeURIComponent(group)}`
  }, [location.pathname, location.search])

  const mainMenuItems = useMemo(() => [
    { key: 'divider', type: 'divider' as const },
    ...groups.map(group => ({
      key: group === '全部' ? '/connections' : `/connections?group=${encodeURIComponent(group)}`,
      icon: group === '全部' ? <DesktopOutlined /> : <CloudServerOutlined />,
      label: (
        <span style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', width: '100%' }}>
          <span>{group}</span>
          {groupCounts[group] !== undefined && (
            <span style={{ color: 'var(--color-text-secondary)', fontSize: 12, opacity: 0.7 }}>{groupCounts[group]}</span>
          )}
        </span>
      ),
    })),
    { key: 'divider2', type: 'divider' as const },
    {
      key: '/terminal',
      icon: <CodeOutlined />,
      label: (
        <span>
          终端
          {connectedCount > 0 && (
            <Badge count={connectedCount} size="small" style={{ marginLeft: 8, backgroundColor: 'var(--color-success)' }} />
          )}
        </span>
      )
    },
    {
      key: '/transfers',
      icon: <SwapOutlined />,
      label: (
        <span>
          传输管理
          {transferringCount > 0 && (
            <Badge count={transferringCount} size="small" style={{ marginLeft: 8, backgroundColor: 'var(--color-info)' }} />
          )}
        </span>
      ),
    },
    {
      key: '/logs',
      icon: <FileTextOutlined />,
      label: 'MCP 日志',
    },
  ], [groups, groupCounts, connectedCount, transferringCount])

  const handleMainMenuClick = (key: string) => {
    if (key.startsWith('/connections')) {
      const url = new URLSearchParams(key.split('?')[1] || '')
      const group = url.get('group')
      if (group) {
        void navigate(`/connections?group=${encodeURIComponent(group)}`)
      } else {
        void navigate('/connections')
      }
    } else {
      void navigate(key)
    }
  }

  const handleBottomMenuClick = (key: string) => {
    if (key === 'settings') {
      setSettingsVisible(true)
      return
    }
    if (key === 'github') {
      open('https://github.com/iTophua/iterminal').catch(() => {})
      return
    }
  }

  const menuBaseStyle = {
    background: 'var(--color-bg-elevated)',
    borderRight: 'none',
    color: 'var(--color-text)',
  }

  const isMac = typeof navigator !== 'undefined' && navigator.platform.toUpperCase().indexOf('MAC') >= 0

  const toggleCollapse = () => {
    setSidebarCollapsed(!collapsed)
  }

  return (
    <Sider
      width={196}
      collapsedWidth={0}
      collapsible
      collapsed={collapsed}
      onCollapse={(next) => setSidebarCollapsed(next)}
      style={{
        background: 'transparent',
        borderRight: 'none',
        flexShrink: 0,
        overflow: 'hidden',
      }}
      trigger={null}
    >
      <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
        {/* 顶部拖拽区：macOS 红绿灯落在左上角（收起宽度 78px 完全包住红绿灯不盖卡片） */}
        <div
          data-tauri-drag-region
          style={{
            height: isMac && collapsed ? 68 : 42,
            display: 'flex',
            alignItems: isMac && collapsed ? 'flex-end' : 'center',
            justifyContent: collapsed ? 'center' : 'space-between',
            padding: collapsed
              ? (isMac ? '0 0 4px 0' : '0')
              : (isMac ? '0 8px 0 76px' : '0 12px'),
            flexShrink: 0,
            userSelect: 'none',
            WebkitAppRegion: 'drag',
          } as React.CSSProperties}
        >
          {!collapsed && !isMac && (
            <div className="sidebar-logo" style={{ color: 'var(--color-primary)', pointerEvents: 'none' }}>
              <div className="sidebar-logo-icon">
                <ThunderboltOutlined />
              </div>
              <span className="gradient-text" style={{ fontSize: 15, fontWeight: 700 }}>
                iTerminal
              </span>
            </div>
          )}
          <Tooltip title={collapsed ? '展开侧栏' : '收起侧栏'} placement="right">
            <button
              type="button"
              className="classic-sidebar-toggle"
              onClick={toggleCollapse}
              aria-label={collapsed ? '展开侧栏' : '收起侧栏'}
              aria-expanded={!collapsed}
              style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
            >
              {collapsed ? <MenuUnfoldOutlined style={{ fontSize: 14 }} /> : <MenuFoldOutlined style={{ fontSize: 14 }} />}
            </button>
          </Tooltip>
        </div>

        {/* 主导航菜单 */}
        <div style={{ flex: 1, overflow: 'auto', padding: '0 4px' }}>
          <Menu
            mode="inline"
            selectedKeys={[selectedKey]}
            style={{ ...menuBaseStyle, background: 'transparent' }}
            items={mainMenuItems}
            onClick={(e) => handleMainMenuClick(e.key)}
          />
        </div>

        {/* 新版本提示条（有新版本时显示）：点一下直接下载并更新 */}
        {hasUpdate && updateInfo && (
          <div style={{ padding: collapsed ? '6px 8px' : '6px 10px', flexShrink: 0 }}>
            <Tooltip
              title={
                updateStatus === 'installing'
                  ? '正在安装更新，应用马上重启'
                  : updateStatus === 'downloading'
                    ? '正在下载更新'
                    : updateStatus === 'ready'
                      ? `v${updateInfo.latest_version} 已下载，点击立即更新`
                      : `发现新版本 v${updateInfo.latest_version}，点击直接下载并更新`
              }
              placement="right"
            >
              <button
                type="button"
                onClick={startUpdate}
                aria-label={
                  updateStatus === 'downloading'
                    ? `正在下载更新 ${updateProgress?.percent ?? 0}%`
                    : `发现新版本 v${updateInfo.latest_version}，点击下载并更新`
                }
                style={{
                  width: '100%',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: collapsed ? 'center' : 'flex-start',
                  gap: 6,
                  padding: collapsed ? '6px 0' : '6px 10px',
                  borderRadius: 8,
                  border: '1px solid color-mix(in srgb, var(--color-primary) 30%, transparent)',
                  background: 'var(--color-primary-subtle)',
                  color: 'var(--color-primary)',
                  fontSize: 12,
                  fontWeight: 500,
                  cursor: 'pointer',
                }}
              >
                <Badge dot color="var(--color-success)" offset={collapsed ? [0, 0] : undefined}>
                  <RocketOutlined style={{ fontSize: 13, color: 'var(--color-primary)' }} />
                </Badge>
                {!collapsed && (
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {updateStatus === 'installing'
                      ? '正在更新'
                      : updateStatus === 'downloading'
                        ? `下载中 ${updateProgress?.percent ?? 0}%`
                        : updateStatus === 'ready'
                          ? `v${updateInfo.latest_version} 就绪`
                          : `新版本 v${updateInfo.latest_version}`}
                  </span>
                )}
              </button>
            </Tooltip>
          </div>
        )}

        {/* 底部：设置 / GitHub 收成图标按钮 */}
        <div style={{ flexShrink: 0, display: 'flex', alignItems: 'center', gap: 4, padding: '4px 10px 10px' }}>
          <Tooltip title="设置" placement="top">
            <button
              type="button"
              className="sidebar-icon-btn"
              aria-label="设置"
              onClick={() => handleBottomMenuClick('settings')}
            >
              <SettingOutlined />
            </button>
          </Tooltip>
          <Tooltip title="GitHub" placement="top">
            <button
              type="button"
              className="sidebar-icon-btn"
              aria-label="GitHub"
              onClick={() => handleBottomMenuClick('github')}
            >
              <GithubOutlined />
            </button>
          </Tooltip>
        </div>
      </div>

    </Sider>
  )
}

export default Sidebar
