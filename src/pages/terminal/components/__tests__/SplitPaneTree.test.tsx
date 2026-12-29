import { describe, it, expect, vi } from 'vitest'
import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { render, screen, fireEvent, within } from '@testing-library/react'
import { Group, Panel, Separator } from 'react-resizable-panels'
import type { FitAddon } from '@xterm/addon-fit'
import type { TerminalSearchResult } from '../../../../utils/terminalSearch'
import type { TerminalThemeColors } from '../../../../types/theme'
import { SplitPaneTree, type SplitPaneTreeProps, type SplitPaneViewCtx } from '../SplitPaneTree'
import type { ConnectedConnection, Session, SplitPane } from '../../../../stores/terminalStore'

/** 替身最近一次收到的 connection prop（LeafPane 收到的是 ConnectedConnection），用来按引用比对 */
const received = vi.hoisted(() => ({ connection: undefined as ConnectedConnection | undefined }))

// jsdom 无 ResizeObserver（react-resizable-panels 靠它量尺寸）
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
if (typeof globalThis.ResizeObserver === 'undefined') {
  ;(globalThis as unknown as { ResizeObserver: typeof ResizeObserverStub }).ResizeObserver = ResizeObserverStub
}

// LeafPane 依赖 store、xterm 与一堆子组件；这里只验证 SplitPaneTree 的接线，用替身把收到的 props 摘要成 data-*，
// 并给每个回调配一个按钮：点了就按固定参数调用对应的 on* prop
vi.mock('../LeafPane', async () => {
  const { createElement } = await import('react')
  const CALLBACK_ARGS: Record<string, unknown[]> = {
    onCloseSession: ['c', 's', 'p'],
    onReconnect: ['c', true],
    onContextMenu: [{}, 'c_s'],
    onSetActiveSearchSessionKey: ['c_s'],
    onSetSearchText: ['text'],
    onSetSearchMode: ['regex'],
    onToggleSearchFilter: [],
    onSessionDragStart: ['s', 'c', 'title'],
    onCloseSplitPane: ['c', 'p', [{ id: 's', shellId: 'sh' }]],
    onSessionTabContextMenu: [{}, 'c', 'p', 's'],
    onToggleMaximizePane: [],
    onEqualizeSplits: [],
  }
  const keysOf = (ref: { current: object }) => Object.keys(ref.current).join(',')
  const LeafPane = (props: Record<string, any>) => {
    received.connection = props.connection
    return createElement(
      'div',
      {
        'data-testid': 'leaf',
        'data-pane-id': props.pane.id,
        'data-connection-id': props.connectionId,
        'data-connection-found': String(props.connection !== undefined),
        'data-connection-name': props.connection?.connection?.name ?? '',
        'data-drop-target': props.dropTarget
          ? `${props.dropTarget.connectionId}/${props.dropTarget.paneId}/${props.dropTarget.direction}`
          : '',
        'data-search': [
          props.activeSearchSessionKey ?? '',
          props.searchText,
          props.searchMode,
          props.searchResult?.sessionKey ?? '',
          props.searchResult?.index ?? '',
          props.searchResult?.total ?? '',
        ].join('|'),
        'data-theme-foreground': props.currentThemeColors?.foreground ?? '',
        'data-refs': ['terminalRefs', 'ghostTextElementsRef', 'searchAddons', 'terminalInstances']
          .map(name => keysOf(props[name]))
          .concat([...props.paneRefs.current.keys()].join(','))
          .join(';'),
      },
      Object.keys(CALLBACK_ARGS).map(name =>
        createElement('button', { key: name, 'data-callback': name, onClick: () => props[name](...CALLBACK_ARGS[name]) }, name),
      ),
    )
  }
  return { LeafPane }
})

// ---------- 夹具 ----------

const session = (id: string): Session => ({ id, connectionId: 'c1', shellId: `sh-${id}`, title: id })

const leaf = (id: string, sessions: Session[] = [session(`${id}-s1`)]): SplitPane => ({
  id,
  sessions,
  activeSessionId: sessions[0]?.id ?? null,
})

const split = (id: string, splitDirection: 'horizontal' | 'vertical', children: SplitPane[], sizes?: number[]): SplitPane => ({
  id,
  sessions: [],
  activeSessionId: null,
  splitDirection,
  children,
  sizes,
})

// 名称故意不等于 id：替身输出的是 ConnectedConnection.connection.name，传错连接时能看出来
const connected = (connectionId: string, rootPane: SplitPane): ConnectedConnection => ({
  connectionId,
  connection: { id: connectionId, name: `主机-${connectionId}`, host: 'h', port: 22, username: 'u', group: '', tags: [], status: 'online' },
  rootPane,
})

const searchResult: TerminalSearchResult = { sessionKey: 'c1_p1-s1', index: 2, total: 5 }

function makeView(overrides: Partial<SplitPaneViewCtx> = {}): SplitPaneViewCtx {
  return {
    fitAddons: { current: {} },
    connectedConnections: [connected('c1', leaf('p1'))],
    // SplitPaneTree 只透传主题对象，不读里面的字段：给几个字段即可
    currentThemeColors: { foreground: '#abcdef', background: '#000000', cursor: '#ffffff' } as TerminalThemeColors,
    activeSearchSessionKey: null,
    searchText: '',
    searchMode: 'normal',
    searchFilter: false,
    searchResult: null,
    dropTarget: null,
    // 每个 ref 里放一个互不相同的标记键，替身把它们摘出来，用来核对「传的是同一个对象」
    terminalRefs: { current: { 'r-terminal': null } },
    ghostTextElementsRef: { current: { 'r-ghost': null } },
    paneRefs: { current: new Map([['r-pane', document.createElement('div')]]) },
    searchAddons: { current: { 'r-search': {} } } as unknown as SplitPaneViewCtx['searchAddons'],
    terminalInstances: { current: { 'r-instance': {} } } as unknown as SplitPaneViewCtx['terminalInstances'],
    handleCloseSession: vi.fn(),
    handleReconnect: vi.fn(),
    openContextMenu: vi.fn(),
    setActiveSearchSessionKey: vi.fn(),
    setSearchText: vi.fn(),
    setSearchMode: vi.fn(),
    handleToggleSearchFilter: vi.fn(),
    handleSessionDragStart: vi.fn(),
    handleCloseSplitPane: vi.fn(),
    handleSessionTabContextMenu: vi.fn(),
    maximizedPane: null,
    setPaneGroupRef: () => {},
    handleToggleMaximizePane: vi.fn(),
    handleEqualizeSplits: vi.fn(),
    handlePaneLayoutChanged: vi.fn(),
    handleResetSplitSizes: vi.fn(),
    ...overrides,
  }
}

const leafIds = () => screen.getAllByTestId('leaf').map(el => el.getAttribute('data-pane-id'))

describe('SplitPaneTree · 结构', () => {
  it('叶子 pane：只渲染一个 LeafPane，没有 Group 与分隔线', () => {
    const { container } = render(<SplitPaneTree pane={leaf('p1')} connectionId="c1" view={makeView()} />)
    expect(leafIds()).toEqual(['p1'])
    expect(container.querySelector('[data-group]')).toBeNull()
    expect(screen.queryAllByRole('separator')).toHaveLength(0)
  })

  it('有子 pane：渲染一个 Group，每个子 pane 一个 Panel，Panel 之间一条分隔线', () => {
    const pane = split('root', 'horizontal', [leaf('a'), leaf('b'), leaf('c')], [20, 30, 50])
    const { container } = render(<SplitPaneTree pane={pane} connectionId="c1" view={makeView()} />)

    const groups = container.querySelectorAll('[data-group]')
    expect(groups).toHaveLength(1)
    expect(groups[0]).toHaveStyle({ height: '100%', width: '100%' })
    expect(container.querySelectorAll('[data-panel]')).toHaveLength(3)
    expect(screen.getAllByRole('separator')).toHaveLength(2)
    expect(leafIds()).toEqual(['a', 'b', 'c'])

    // 每个子 pane 的内容落在各自的 Panel 里，顺序与 children 一致
    const panels = [...container.querySelectorAll('[data-panel]')]
    expect(panels.map(panel => within(panel as HTMLElement).getByTestId('leaf').getAttribute('data-pane-id'))).toEqual(['a', 'b', 'c'])
  })

  it('splitDirection 决定 Group 的方向：vertical 是列方向，缺省按行方向', () => {
    const { container, unmount } = render(<SplitPaneTree pane={split('root', 'vertical', [leaf('a'), leaf('b')])} connectionId="c1" view={makeView()} />)
    expect((container.querySelector('[data-group]') as HTMLElement).style.flexDirection).toBe('column')
    unmount()

    const { container: noDirection } = render(
      <SplitPaneTree pane={{ ...split('root', 'horizontal', [leaf('a'), leaf('b')]), splitDirection: undefined }} connectionId="c1" view={makeView()} />,
    )
    expect((noDirection.querySelector('[data-group]') as HTMLElement).style.flexDirection).toBe('row')
  })

  it('嵌套分屏递归渲染：每个有子 pane 的节点各是一个 Group，方向各自决定', () => {
    const pane = split('root', 'horizontal', [leaf('a'), split('b', 'vertical', [leaf('c'), leaf('d')])])
    const { container } = render(<SplitPaneTree pane={pane} connectionId="c1" view={makeView()} />)

    const groups = [...container.querySelectorAll('[data-group]')]
    expect(groups.map(group => (group as HTMLElement).style.flexDirection)).toEqual(['row', 'column'])
    // 外层 2 个 Panel + 内层 2 个 Panel
    expect(container.querySelectorAll('[data-panel]')).toHaveLength(4)
    expect(screen.getAllByRole('separator')).toHaveLength(2)
    expect(leafIds()).toEqual(['a', 'c', 'd'])
    // 所有叶子拿到的都是同一个 connectionId
    for (const el of screen.getAllByTestId('leaf')) expect(el).toHaveAttribute('data-connection-id', 'c1')
  })
})

describe('SplitPaneTree · props 接线', () => {
  it('把 view 里的回调按名字接到 LeafPane 对应的 on* prop', () => {
    const view = makeView()
    render(<SplitPaneTree pane={leaf('p1')} connectionId="c1" view={view} />)
    const leafPane = screen.getByTestId('leaf')

    const cases: [string, () => void][] = [
      ['onCloseSession', () => expect(view.handleCloseSession).toHaveBeenCalledWith('c', 's', 'p')],
      ['onReconnect', () => expect(view.handleReconnect).toHaveBeenCalledWith('c', true)],
      ['onContextMenu', () => expect(view.openContextMenu).toHaveBeenCalledWith({}, 'c_s')],
      ['onSetActiveSearchSessionKey', () => expect(view.setActiveSearchSessionKey).toHaveBeenCalledWith('c_s')],
      ['onSetSearchText', () => expect(view.setSearchText).toHaveBeenCalledWith('text')],
      ['onSetSearchMode', () => expect(view.setSearchMode).toHaveBeenCalledWith('regex')],
      ['onToggleSearchFilter', () => expect(view.handleToggleSearchFilter).toHaveBeenCalled()],
      ['onSessionDragStart', () => expect(view.handleSessionDragStart).toHaveBeenCalledWith('s', 'c', 'title')],
      ['onCloseSplitPane', () => expect(view.handleCloseSplitPane).toHaveBeenCalledWith('c', 'p', [{ id: 's', shellId: 'sh' }])],
      ['onSessionTabContextMenu', () => expect(view.handleSessionTabContextMenu).toHaveBeenCalledWith({}, 'c', 'p', 's')],
      ['onToggleMaximizePane', () => expect(view.handleToggleMaximizePane).toHaveBeenCalledWith('c1', 'p1')],
      ['onEqualizeSplits', () => expect(view.handleEqualizeSplits).toHaveBeenCalledWith('c1')],
    ]
    for (const [callback, assert] of cases) {
      fireEvent.click(within(leafPane).getByRole('button', { name: callback }))
      assert()
    }
    // 每个回调都恰好被自己的按钮触发一次
    for (const [name, mock] of Object.entries(view)) {
      // 这两个由 Group / 分隔线触发，不在 LeafPane 的按钮里
      if (name === 'handlePaneLayoutChanged' || name === 'handleResetSplitSizes') continue
      if (vi.isMockFunction(mock)) expect(mock).toHaveBeenCalledTimes(1)
    }
  })

  it('搜索状态、主题与各类 ref 原样透传', () => {
    const view = makeView({ activeSearchSessionKey: 'c1_p1-s1', searchText: 'err', searchMode: 'regex', searchResult })
    render(<SplitPaneTree pane={leaf('p1')} connectionId="c1" view={view} />)
    const leafPane = screen.getByTestId('leaf')

    expect(leafPane).toHaveAttribute('data-search', 'c1_p1-s1|err|regex|c1_p1-s1|2|5')
    expect(leafPane).toHaveAttribute('data-theme-foreground', '#abcdef')
    expect(leafPane).toHaveAttribute('data-refs', 'r-terminal;r-ghost;r-search;r-instance;r-pane')
  })

  it('按 connectionId 从 connectedConnections 里找到对应的那条连接交给 LeafPane；找不到时是 undefined', () => {
    // 故意把 c1 排在后面：按位置取、或拿第一条，都会传错
    const view = makeView({ connectedConnections: [connected('c2', leaf('p2')), connected('c1', leaf('p1'))] })
    const expected = view.connectedConnections.find(c => c.connectionId === 'c1')
    expect(expected?.connection.name).toBe('主机-c1')

    const first = render(<SplitPaneTree pane={leaf('p1')} connectionId="c1" view={view} />)
    const leafPane = screen.getByTestId('leaf')
    expect(leafPane).toHaveAttribute('data-connection-found', 'true')
    expect(leafPane).toHaveAttribute('data-connection-name', '主机-c1')
    // 传的就是 view 里那一条，同一个对象引用
    expect(received.connection).toBe(expected)
    first.unmount()

    // 嵌套树里的每个叶子拿到的都是同一条连接
    const nested = render(<SplitPaneTree pane={split('root', 'horizontal', [leaf('p1'), leaf('p3')])} connectionId="c1" view={view} />)
    expect(screen.getAllByTestId('leaf').map(el => el.getAttribute('data-connection-name'))).toEqual(['主机-c1', '主机-c1'])
    nested.unmount()

    // 另一条连接拿到的是它自己那条
    const second = render(<SplitPaneTree pane={leaf('p2')} connectionId="c2" view={view} />)
    expect(screen.getByTestId('leaf')).toHaveAttribute('data-connection-name', '主机-c2')
    expect(received.connection).toBe(view.connectedConnections[0])
    second.unmount()

    render(<SplitPaneTree pane={leaf('p2')} connectionId="c404" view={view} />)
    expect(screen.getByTestId('leaf')).toHaveAttribute('data-connection-found', 'false')
    expect(screen.getByTestId('leaf')).toHaveAttribute('data-connection-name', '')
    expect(received.connection).toBeUndefined()
  })

  it('dropTarget 只在它所属的连接上传入，其它连接拿到 null', () => {
    const dropTarget = { paneId: 'p1', connectionId: 'c1', direction: 'left' as const }
    const view = makeView({
      dropTarget,
      connectedConnections: [connected('c1', leaf('p1')), connected('c2', leaf('p2'))],
    })
    const { unmount } = render(
      <>
        <SplitPaneTree pane={leaf('p1')} connectionId="c1" view={view} />
        <SplitPaneTree pane={leaf('p2')} connectionId="c2" view={view} />
      </>,
    )
    const [own, other] = screen.getAllByTestId('leaf')
    expect(own).toHaveAttribute('data-drop-target', 'c1/p1/left')
    expect(other).toHaveAttribute('data-drop-target', '')
    unmount()

    // 同一连接的嵌套树里每个叶子都拿到同一个 dropTarget；按 pane 的高亮判断留给 LeafPane
    render(<SplitPaneTree pane={split('root', 'horizontal', [leaf('p1'), leaf('p3')])} connectionId="c1" view={view} />)
    for (const el of screen.getAllByTestId('leaf')) expect(el).toHaveAttribute('data-drop-target', 'c1/p1/left')
  })

  it('没有拖拽落点时所有叶子都拿到 null', () => {
    render(
      <>
        <SplitPaneTree pane={leaf('p1')} connectionId="c1" view={makeView()} />
        <SplitPaneTree pane={leaf('p2')} connectionId="c2" view={makeView()} />
      </>,
    )
    for (const el of screen.getAllByTestId('leaf')) expect(el).toHaveAttribute('data-drop-target', '')
  })
})

// ---------- React key 与尺寸：SplitPaneTree 是不含 hook 的纯函数，直接调用检查它返回的元素树 ----------

type AnyElement = ReactElement<Record<string, any>>

/** 展开元素树：数组摊平；遇到 SplitPaneTree 元素就调用它，取它渲染出的那一层 */
function expand(node: ReactNode): AnyElement[] {
  if (Array.isArray(node)) return node.flatMap(expand)
  if (!isValidElement<Record<string, any>>(node)) return []
  if (node.type === SplitPaneTree) {
    return expand((node.type as (props: SplitPaneTreeProps) => ReactNode)(node.props as SplitPaneTreeProps))
  }
  return [node]
}

const tree = (pane: SplitPane, view: SplitPaneViewCtx = makeView()) => SplitPaneTree({ pane, connectionId: 'c1', view })

describe('SplitPaneTree · React key 与尺寸', () => {
  it('Group 以 pane id 为 key，Panel 以子 pane id 为 key，分隔线以 sep-<子 pane id> 为 key', () => {
    const [group] = expand(tree(split('root', 'horizontal', [leaf('a'), leaf('b')])))

    expect(group.type).toBe(Group)
    expect(group.key).toBe('root')
    expect(group.props.orientation).toBe('horizontal')
    expect(group.props.style).toEqual({ height: '100%', width: '100%' })

    const [first, separator, second] = expand(group.props.children)
    expect(first.type).toBe(Panel)
    expect(first.key).toBe('a')
    expect(separator.type).toBe(Separator)
    expect(separator.key).toBe('sep-b')
    expect(second.type).toBe(Panel)
    expect(second.key).toBe('b')

    // 叶子的 SplitPaneTree 元素渲染成 LeafPane，且不额外加 key
    const [leafElement] = expand(first.props.children)
    expect(leafElement.key).toBeNull()
  })

  it('嵌套：Panel 里是对应子 pane 的 SplitPaneTree，向下逐层展开', () => {
    const [outer] = expand(tree(split('root', 'horizontal', [leaf('a'), split('b', 'vertical', [leaf('c'), leaf('d')])])))
    const [, , panelB] = expand(outer.props.children)

    const [inner] = expand(panelB.props.children)
    expect(inner.type).toBe(Group)
    expect(inner.key).toBe('b')
    expect(inner.props.orientation).toBe('vertical')

    const innerKeys = expand(inner.props.children).map(el => `${el.type === Separator ? 'sep' : el.type === Panel ? 'panel' : String(el.type)}:${el.key}`)
    expect(innerKeys).toEqual(['panel:c', 'sep:sep-d', 'panel:d'])
  })

  it('Group 的 defaultLayout 取 sizes（按 Panel id）；没写 sizes 时均分；Panel 不再传 defaultSize 且 minSize 固定 20', () => {
    const sized = expand(tree(split('root', 'horizontal', [leaf('a'), leaf('b'), leaf('c')], [20, 30, 50])))[0]
    expect(sized.props.defaultLayout).toEqual({ a: 20, b: 30, c: 50 })

    const even = expand(tree(split('root', 'horizontal', [leaf('a'), leaf('b'), leaf('c')])))[0]
    expect(even.props.defaultLayout).toEqual({ a: 100 / 3, b: 100 / 3, c: 100 / 3 })

    const panels = expand(expand(even.props.children)).filter(el => el.type === Panel)
    expect(panels.map(el => el.props.minSize)).toEqual([20, 20, 20])
    // Panel 不传 defaultSize：避免库的全局双击重置把数值当像素缩放
    expect(panels.map(el => el.props.defaultSize)).toEqual([undefined, undefined, undefined])
  })

  it('分隔线的粗细方向跟随 Group 方向：水平分屏 1px 宽，垂直分屏 1px 高', () => {
    const separatorsOf = (direction: 'horizontal' | 'vertical') =>
      expand(expand(tree(split('root', direction, [leaf('a'), leaf('b')])))[0].props.children).filter(el => el.type === Separator)
    const [horizontal] = separatorsOf('horizontal')
    expect(horizontal.props.style.width).toBe(1)
    expect(horizontal.props.style.height).toBeUndefined()
    const [vertical] = separatorsOf('vertical')
    expect(vertical.props.style.height).toBe(1)
    expect(vertical.props.style.width).toBeUndefined()
  })

  it('Panel 尺寸变化时经 requestAnimationFrame 重新适配所有终端，单个失败不影响其余', () => {
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => {
      callback(0)
      return 0
    })
    try {
      const ok1 = { fit: vi.fn() }
      const bad = {
        fit: vi.fn(() => {
          throw new Error('not mounted')
        }),
      }
      const ok2 = { fit: vi.fn() }
      const view = makeView({
        fitAddons: { current: { a: ok1 as unknown as FitAddon, b: bad as unknown as FitAddon, c: undefined, d: ok2 as unknown as FitAddon } },
      })
      const [group] = expand(tree(split('root', 'horizontal', [leaf('a'), leaf('b')]), view))
      const [panel] = expand(group.props.children)

      panel.props.onResize()

      expect(ok1.fit).toHaveBeenCalledTimes(1)
      expect(bad.fit).toHaveBeenCalledTimes(1)
      expect(ok2.fit).toHaveBeenCalledTimes(1)
    } finally {
      raf.mockRestore()
    }
  })
})
