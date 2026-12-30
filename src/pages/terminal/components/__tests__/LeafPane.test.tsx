import { describe, it, expect, vi } from 'vitest'
import { render } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { App } from 'antd'
import type { SplitPane, Session } from '../../../../stores/terminalStore'
import type { TerminalThemeColors } from '../../../../types/theme'
import { LeafPane } from '../LeafPane'

type LeafPaneProps = ComponentProps<typeof LeafPane>

// jsdom 无 ResizeObserver（antd Tabs 靠它量尺寸）
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
if (typeof globalThis.ResizeObserver === 'undefined') {
  ;(globalThis as unknown as { ResizeObserver: typeof ResizeObserverStub }).ResizeObserver = ResizeObserverStub
}

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))

const session: Session = { id: 's1', connectionId: 'c1', shellId: 'sh-s1', title: 's1' }
const pane: SplitPane = { id: 'p1', sessions: [session], activeSessionId: 's1' }
const theme = { foreground: '#abcdef', background: '#000000', cursor: '#ffffff' } as TerminalThemeColors

function renderPane(): HTMLElement {
  const terminalRefs: LeafPaneProps['terminalRefs'] = { current: {} }
  const props: LeafPaneProps = {
    pane,
    connectionId: 'c1',
    connection: undefined,
    currentThemeColors: theme,
    activeSearchSessionKey: null,
    searchText: '',
    searchMode: 'normal',
    searchFilter: false,
    searchResult: null,
    dropTarget: null,
    terminalRefs,
    ghostTextElementsRef: { current: {} },
    paneRefs: { current: new Map() },
    searchAddons: { current: {} },
    terminalInstances: { current: {} },
    onCloseSession: vi.fn(),
    onReconnect: vi.fn(),
    onContextMenu: vi.fn(),
    onSetActiveSearchSessionKey: vi.fn(),
    onSetSearchText: vi.fn(),
    onSetSearchMode: vi.fn(),
    onToggleSearchFilter: vi.fn(),
    onSessionDragStart: vi.fn(),
    onCloseSplitPane: vi.fn(),
    onSessionTabContextMenu: vi.fn(),
  }
  render(
    <App>
      <LeafPane {...props} />
    </App>,
  )
  const container = terminalRefs.current['c1_s1']
  if (!(container instanceof HTMLElement)) throw new Error('终端容器没有挂载')
  return container
}

/**
 * 终端容器的留白约定。FitAddon 算行列时读父容器的 computed 宽高（box-sizing: border-box 下含 padding），
 * 却只减 .xterm 自己的 padding：容器带上下 padding 会多算行数被裁掉，带左右 padding 会多算一列、
 * 文字溢出到右侧滚动条槽里被盖住。留白（上下与左侧 8px）全部由 global.css 的 .term-inner .xterm 承担。
 */
describe('LeafPane · 终端容器的留白', () => {
  it('容器不带 padding，并带上把留白放到 .xterm 上的 class', () => {
    const container = renderPane()
    expect(container.classList.contains('term-inner')).toBe(true)
    expect(container.style.padding).toBe('')
    // 容器自己裁切：多出来的行不会画到下面的快捷命令条上
    expect(container.style.overflow).toBe('hidden')
  })

  it('左右也不在容器上留白（否则 FitAddon 不扣容器 padding，会多算一列压到滚动条下）', () => {
    const container = renderPane()
    expect(container.style.paddingLeft).toBe('')
    expect(container.style.paddingRight).toBe('')
  })
})
