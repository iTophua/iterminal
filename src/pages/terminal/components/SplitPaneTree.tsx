/**
 * 经典布局的分屏树：有子 pane 时用 Group / Panel / Separator 递归布局，叶子交给 LeafPane。
 * 纯展示组件（不含 hook）；它需要的 ref 与回调由 Terminal 每次渲染打包成 view 传入
 */
import type { ComponentProps, ReactNode } from 'react'
import { Group, Panel, Separator, type GroupImperativeHandle } from 'react-resizable-panels'
import type { FitAddon } from '@xterm/addon-fit'
import type { ConnectedConnection, SplitPane } from '../../../stores/terminalStore'
import { LeafPane } from './LeafPane'
import { fitQuietly } from '../terminalHelpers'
import { hasPaneWithId } from '../../../utils/paneUtils'

type LeafPaneProps = ComponentProps<typeof LeafPane>
type VoidOrPromise<A extends unknown[]> = (...args: A) => void | Promise<void>

/** SplitPaneTree 用到的、由 Terminal 每次渲染提供的 ref 与回调（签名以 LeafPane 的 props 为准，名字沿用 Terminal 里的） */
export interface SplitPaneViewCtx {
  fitAddons: { current: { [key: string]: FitAddon | undefined } }
  connectedConnections: ConnectedConnection[]
  currentThemeColors: LeafPaneProps['currentThemeColors']
  activeSearchSessionKey: LeafPaneProps['activeSearchSessionKey']
  searchText: LeafPaneProps['searchText']
  searchMode: LeafPaneProps['searchMode']
  searchFilter: LeafPaneProps['searchFilter']
  searchResult: LeafPaneProps['searchResult']
  /** 拖拽落点：只在它所属的连接上显示 */
  dropTarget: LeafPaneProps['dropTarget'] | null
  terminalRefs: LeafPaneProps['terminalRefs']
  ghostTextElementsRef: LeafPaneProps['ghostTextElementsRef']
  paneRefs: LeafPaneProps['paneRefs']
  searchAddons: LeafPaneProps['searchAddons']
  terminalInstances: LeafPaneProps['terminalInstances']
  /** 关闭 / 重连是异步的，LeafPane 不等待其结果：返回 Promise 也不会被当成误用 */
  handleCloseSession: VoidOrPromise<Parameters<LeafPaneProps['onCloseSession']>>
  handleReconnect: VoidOrPromise<Parameters<LeafPaneProps['onReconnect']>>
  openContextMenu: LeafPaneProps['onContextMenu']
  setActiveSearchSessionKey: LeafPaneProps['onSetActiveSearchSessionKey']
  setSearchText: LeafPaneProps['onSetSearchText']
  setSearchMode: LeafPaneProps['onSetSearchMode']
  handleToggleSearchFilter: LeafPaneProps['onToggleSearchFilter']
  handleSessionDragStart: LeafPaneProps['onSessionDragStart']
  handleCloseSplitPane: VoidOrPromise<Parameters<LeafPaneProps['onCloseSplitPane']>>
  handleSessionTabContextMenu: LeafPaneProps['onSessionTabContextMenu']
  /** 当前最大化的窗格（仅经典布局分屏） */
  maximizedPane: { connectionId: string; paneId: string } | null
  /** 登记 / 注销各分屏 Group 的命令式句柄（Terminal 持 ref Map，用于均分/重置时 setLayout） */
  setPaneGroupRef: (paneId: string, node: GroupImperativeHandle | null) => void
  handleToggleMaximizePane: (connectionId: string, paneId: string) => void
  handleEqualizeSplits: (connectionId: string) => void
  handlePaneLayoutChanged: (connectionId: string, paneId: string, sizes: number[]) => void
  handleResetSplitSizes: (connectionId: string, paneId: string, childCount: number) => void
}

export interface SplitPaneTreeProps {
  pane: SplitPane
  connectionId: string
  view: SplitPaneViewCtx
}

export function SplitPaneTree({ pane, connectionId, view }: SplitPaneTreeProps): ReactNode {
  const maximizedId = view.maximizedPane?.connectionId === connectionId ? view.maximizedPane.paneId : null
  // 最大化的窗格已经不在树里（被关掉等）：按没最大化处理
  const activeMaxId = maximizedId && hasPaneWithId(pane, maximizedId) ? maximizedId : null

  if (pane.children && pane.children.length > 0) {
    const layout = pane.sizes && pane.sizes.length === pane.children.length
      ? pane.sizes
      : pane.children.map(() => 100 / pane.children!.length)
    const isHorizontal = pane.splitDirection !== 'vertical'
    // 用 Group.defaultLayout 而不是 Panel.defaultSize：后者会触发库的全局双击重置（把数值当像素缩放）
    const defaultLayout: Record<string, number> = {}
    pane.children.forEach((child, i) => { defaultLayout[child.id] = layout[i] })
    return (
      <Group
        key={pane.id}
        groupRef={node => view.setPaneGroupRef(pane.id, node)}
        defaultLayout={defaultLayout}
        orientation={pane.splitDirection === 'vertical' ? 'vertical' : 'horizontal'}
        style={{ height: '100%', width: '100%' }}
        onLayoutChanged={(nextLayout) => {
          // 最大化期间其它分屏被临时隐藏，不要把临时的 100/0 写回比例
          if (activeMaxId) return
          const sizes = pane.children!.map(child => {
            const v = nextLayout[child.id]
            return typeof v === 'number' && Number.isFinite(v) ? v : 100 / pane.children!.length
          })
          view.handlePaneLayoutChanged(connectionId, pane.id, sizes)
        }}
      >
        {pane.children.flatMap((child, index) => {
          const elements: ReactNode[] = []
          const childActive = !activeMaxId || hasPaneWithId(child, activeMaxId)
          if (index > 0) {
            elements.push(
              <Separator
                key={`sep-${child.id}`}
                style={{
                  background: 'var(--color-border)',
                  width: isHorizontal ? 1 : undefined,
                  height: isHorizontal ? undefined : 1,
                  display: activeMaxId ? 'none' : undefined,
                }}
                // 双击分隔线：把这一层的分屏比例重置为均分
                onDoubleClick={() => {
                  if (activeMaxId) return
                  view.handleResetSplitSizes(connectionId, pane.id, pane.children!.length)
                }}
              />
            )
          }
          elements.push(
            <Panel
              key={child.id}
              id={child.id}
              minSize={20}
              data-split-hidden={activeMaxId && !childActive ? 'true' : undefined}
              data-split-active={activeMaxId && childActive ? 'true' : undefined}
              onResize={() => {
                requestAnimationFrame(() => {
                  Object.values(view.fitAddons.current).forEach(fitQuietly)
                })
              }}
            >
              <SplitPaneTree pane={child} connectionId={connectionId} view={view} />
            </Panel>
          )
          return elements
        })}
      </Group>
    )
  }

  const conn = view.connectedConnections.find(c => c.connectionId === connectionId)

  return (
    <LeafPane
      pane={pane}
      connectionId={connectionId}
      connection={conn}
      currentThemeColors={view.currentThemeColors}
      activeSearchSessionKey={view.activeSearchSessionKey}
      searchText={view.searchText}
      searchMode={view.searchMode}
      searchFilter={view.searchFilter}
      searchResult={view.searchResult}
      dropTarget={view.dropTarget?.connectionId === connectionId ? view.dropTarget : null}
      terminalRefs={view.terminalRefs}
      ghostTextElementsRef={view.ghostTextElementsRef}
      paneRefs={view.paneRefs}
      searchAddons={view.searchAddons}
      terminalInstances={view.terminalInstances}
      onCloseSession={view.handleCloseSession}
      onReconnect={view.handleReconnect}
      onContextMenu={view.openContextMenu}
      onSetActiveSearchSessionKey={view.setActiveSearchSessionKey}
      onSetSearchText={view.setSearchText}
      onSetSearchMode={view.setSearchMode}
      onToggleSearchFilter={view.handleToggleSearchFilter}
      onSessionDragStart={view.handleSessionDragStart}
      onCloseSplitPane={view.handleCloseSplitPane}
      onSessionTabContextMenu={view.handleSessionTabContextMenu}
      maximized={activeMaxId === pane.id}
      onToggleMaximizePane={() => view.handleToggleMaximizePane(connectionId, pane.id)}
      onEqualizeSplits={() => view.handleEqualizeSplits(connectionId)}
    />
  )
}
