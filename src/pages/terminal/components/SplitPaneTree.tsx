/**
 * 经典布局的分屏树：有子 pane 时用 Group / Panel / Separator 递归布局，叶子交给 LeafPane。
 * 纯展示组件（不含 hook）；它需要的 ref 与回调由 Terminal 每次渲染打包成 view 传入
 */
import type { ComponentProps, ReactNode } from 'react'
import { Group, Panel, Separator } from 'react-resizable-panels'
import type { FitAddon } from '@xterm/addon-fit'
import type { ConnectedConnection, SplitPane } from '../../../stores/terminalStore'
import { LeafPane } from './LeafPane'
import { fitQuietly } from '../terminalHelpers'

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
  handleSessionDragStart: LeafPaneProps['onSessionDragStart']
  handleCloseSplitPane: VoidOrPromise<Parameters<LeafPaneProps['onCloseSplitPane']>>
  handleSessionTabContextMenu: LeafPaneProps['onSessionTabContextMenu']
}

export interface SplitPaneTreeProps {
  pane: SplitPane
  connectionId: string
  view: SplitPaneViewCtx
}

export function SplitPaneTree({ pane, connectionId, view }: SplitPaneTreeProps): ReactNode {
  if (pane.children && pane.children.length > 0) {
    const layout = pane.sizes || pane.children.map(() => 100 / pane.children!.length)
    const isHorizontal = pane.splitDirection !== 'vertical'
    return (
      <Group
        key={pane.id}
        orientation={pane.splitDirection === 'vertical' ? 'vertical' : 'horizontal'}
        style={{ height: '100%', width: '100%' }}
      >
        {pane.children.flatMap((child, index) => {
          const elements: ReactNode[] = []
          if (index > 0) {
            elements.push(
              <Separator
                key={`sep-${child.id}`}
                style={{
                  background: 'var(--color-border)',
                  width: isHorizontal ? 1 : undefined,
                  height: isHorizontal ? undefined : 1,
                }}
              />
            )
          }
          elements.push(
            <Panel key={child.id} defaultSize={layout[index]} minSize={20} onResize={() => {
              requestAnimationFrame(() => {
                Object.values(view.fitAddons.current).forEach(fitQuietly)
              })
            }}>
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
      onSessionDragStart={view.handleSessionDragStart}
      onCloseSplitPane={view.handleCloseSplitPane}
      onSessionTabContextMenu={view.handleSessionTabContextMenu}
    />
  )
}
