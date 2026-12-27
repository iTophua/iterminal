import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import type { ReactNode } from 'react'
import { buildCockpitDrawerPanels, CockpitAiPanel, CockpitDockerPanel, type CockpitDrawerPanelsArgs } from '../cockpitDrawerPanels'
import type { CockpitDrawerTab } from '../layouts/cockpit/ToolDrawer'

/** 替身最近一次收到的 props（按 data-testid 索引），用来核对回调是否是同一个函数引用 */
const received = vi.hoisted((): { props: Record<string, Record<string, unknown>> } => ({ props: {} }))

// 提示文案里的命令面板快捷键跟平台走；固定成 Ctrl+K 让断言与运行平台无关
vi.mock('../shortcutDisplay', () => ({ paletteShortcutLabel: () => 'Ctrl+K' }))

// 面板本体是懒加载的重组件（Tauri invoke、定时器…），这里只验证接线：用带 data-* 的替身代替。
// 替身给每个回调配了一个按钮：点了就以固定实参调用收到的那个函数
vi.mock('../lazyPanels', async () => {
  const { createElement } = await import('react')
  /** 按钮后缀 → 对应的 prop 与点击时传入的实参 */
  const ACTIONS: Record<string, { prop: string; args: unknown[] }> = {
    close: { prop: 'onClose', args: [] },
    run: { prop: 'onRunCommand', args: ['uptime'] },
    insert: { prop: 'onInsertCommand', args: ['kubectl get pods'] },
    'send-to-ai': { prop: 'onSendToAi', args: ['some log'] },
    context: { prop: 'getTerminalContext', args: [] },
  }
  /** 把收到的 prop 写成属性值：基本类型直接转字符串，对象 / 数组用 JSON，空值给空串 */
  const attrOf = (value: unknown): string => {
    if (value == null) return ''
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
      return String(value)
    }
    return JSON.stringify(value) ?? ''
  }
  const stub = (testId: string) => (props: Record<string, unknown>) => {
    received.props[testId] = props
    return createElement(
      'div',
      {
        'data-testid': testId,
        'data-connection-id': props.connectionId === null ? 'null' : attrOf(props.connectionId),
        'data-visible': attrOf(props.visible),
        'data-hide-close-button': attrOf(props.hideCloseButton),
        'data-initial-text': attrOf(props.initialText),
        'data-has-on-close': typeof props.onClose === 'function' ? 'yes' : 'no',
        'data-has-send-to-ai': typeof props.onSendToAi === 'function' ? 'yes' : 'no',
      },
      Object.entries(ACTIONS).map(([suffix, { prop, args }]) =>
        createElement(
          'button',
          {
            key: suffix,
            'data-testid': `${testId}-${suffix}`,
            onClick: () => (props[prop] as ((...a: unknown[]) => unknown) | undefined)?.(...args),
          },
          suffix,
        ),
      ),
    )
  }
  return {
    MonitorPanel: stub('monitor-panel'),
    FileManagerPanel: stub('file-manager-panel'),
    DockerPanel: stub('docker-panel'),
    PortForwardPanel: stub('port-forward-panel'),
    AiChatPanel: stub('ai-chat-panel'),
  }
})

beforeEach(() => {
  received.props = {}
})

const NO_CONNECTION_HINT = '没有活动连接，先用 Ctrl+K 或连接管理连接主机'
const ALL_TABS: CockpitDrawerTab[] = ['monitor', 'files', 'docker', 'ports', 'ai']

function build(overrides: Partial<CockpitDrawerPanelsArgs> = {}) {
  const closeDrawer = vi.fn()
  const dockerPanel = <div data-testid="docker-element" />
  const aiPanel = <div data-testid="ai-element" />
  const panels = buildCockpitDrawerPanels({
    activeConnectionId: 'conn-1',
    aiEnabled: true,
    portForwardEnabled: true,
    closeDrawer,
    dockerPanel,
    aiPanel,
    ...overrides,
  })
  return { panels, closeDrawer, dockerPanel, aiPanel }
}

/** 把某个 tab 的节点渲染出来（提示文案与替身面板都进 DOM） */
function renderTab(node: ReactNode) {
  return render(<>{node}</>)
}

describe('buildCockpitDrawerPanels', () => {
  it('固定给出 monitor / files / docker / ports / ai 五个面板', () => {
    expect(Object.keys(build().panels)).toEqual(ALL_TABS)
  })

  it('monitor 始终是面板元素：有连接传连接 id，没有连接传空串', () => {
    const withConnection = renderTab(build().panels.monitor)
    const panel = screen.getByTestId('monitor-panel')
    expect(panel).toHaveAttribute('data-connection-id', 'conn-1')
    expect(panel).toHaveAttribute('data-visible', 'true')
    expect(panel).toHaveAttribute('data-has-on-close', 'yes')
    withConnection.unmount()

    renderTab(build({ activeConnectionId: null }).panels.monitor)
    expect(screen.getByTestId('monitor-panel')).toHaveAttribute('data-connection-id', '')
    expect(screen.queryByText(NO_CONNECTION_HINT)).toBeNull()
  })

  it('没有活动连接时 files / docker / ports 都给提示文案，而不是面板', () => {
    const { panels, dockerPanel } = build({ activeConnectionId: null })
    // 传入的 docker 面板元素此时不会被用到
    expect(panels.docker).not.toBe(dockerPanel)
    for (const tab of ['files', 'docker', 'ports'] as const) {
      const view = renderTab(panels[tab])
      expect(view.container.textContent).toBe(NO_CONNECTION_HINT)
      expect(screen.queryByTestId(/-panel$/)).toBeNull()
      view.unmount()
    }
  })

  it('有活动连接时 files 渲染文件管理面板（隐藏自带关闭按钮），docker 直接用传入的元素', () => {
    const { panels, dockerPanel } = build()
    expect(panels.docker).toBe(dockerPanel)

    const files = renderTab(panels.files)
    const fileManager = screen.getByTestId('file-manager-panel')
    expect(fileManager).toHaveAttribute('data-connection-id', 'conn-1')
    expect(fileManager).toHaveAttribute('data-visible', 'true')
    expect(fileManager).toHaveAttribute('data-hide-close-button', 'true')
    files.unmount()

    renderTab(panels.docker)
    expect(screen.getByTestId('docker-element')).toBeInTheDocument()
    expect(screen.queryByTestId('docker-panel')).toBeNull()
  })

  it('aiEnabled=false 时 ai 是「AI 助手当前不可用」，与有没有连接无关；开启时用传入的 aiPanel，同样不要求有连接', () => {
    for (const activeConnectionId of ['conn-1', null]) {
      const { panels, aiPanel } = build({ aiEnabled: false, activeConnectionId })
      expect(panels.ai).not.toBe(aiPanel)
      const view = renderTab(panels.ai)
      expect(view.container.textContent).toBe('AI 助手当前不可用')
      view.unmount()
    }

    const { panels, aiPanel } = build({ aiEnabled: true, activeConnectionId: null })
    expect(panels.ai).toBe(aiPanel)
    renderTab(panels.ai)
    expect(screen.getByTestId('ai-element')).toBeInTheDocument()
    expect(screen.queryByText('AI 助手当前不可用')).toBeNull()
  })

  it('portForwardEnabled=false 且有连接时 ports 是「端口转发当前不可用」；开启时渲染端口转发面板', () => {
    const disabled = renderTab(build({ portForwardEnabled: false }).panels.ports)
    expect(disabled.container.textContent).toBe('端口转发当前不可用')
    disabled.unmount()

    renderTab(build({ portForwardEnabled: true }).panels.ports)
    expect(screen.getByTestId('port-forward-panel')).toHaveAttribute('data-connection-id', 'conn-1')
    expect(screen.queryByText('端口转发当前不可用')).toBeNull()
  })

  it('面板自带的关闭按钮都接到 closeDrawer', () => {
    const { panels, closeDrawer } = build()
    renderTab(
      <>
        {panels.monitor}
        {panels.files}
        {panels.ports}
      </>,
    )
    fireEvent.click(screen.getByTestId('monitor-panel-close'))
    fireEvent.click(screen.getByTestId('file-manager-panel-close'))
    fireEvent.click(screen.getByTestId('port-forward-panel-close'))
    expect(closeDrawer).toHaveBeenCalledTimes(3)
  })
})

describe('CockpitDockerPanel / CockpitAiPanel（抽屉宿主版本）', () => {
  it('CockpitDockerPanel：aiEnabled=false 时不把 onSendToAi 交给面板，开启时透传', () => {
    const onSendToAi = vi.fn()
    const disabled = render(
      <CockpitDockerPanel connectionId="conn-1" onClose={vi.fn()} aiEnabled={false} onRunCommand={vi.fn()} onSendToAi={onSendToAi} />,
    )
    expect(screen.getByTestId('docker-panel')).toHaveAttribute('data-connection-id', 'conn-1')
    expect(screen.getByTestId('docker-panel')).toHaveAttribute('data-has-send-to-ai', 'no')
    // 不是换成别的函数，而是干脆不给
    expect(received.props['docker-panel'].onSendToAi).toBeUndefined()
    disabled.unmount()

    render(<CockpitDockerPanel connectionId="conn-1" onClose={vi.fn()} aiEnabled onRunCommand={vi.fn()} onSendToAi={onSendToAi} />)
    expect(screen.getByTestId('docker-panel')).toHaveAttribute('data-has-send-to-ai', 'yes')
    expect(received.props['docker-panel'].onSendToAi).toBe(onSendToAi)
  })

  it('CockpitDockerPanel：onRunCommand / onSendToAi / onClose 是同一个函数引用，面板里调用时实参原样到达', () => {
    const onRunCommand = vi.fn()
    const onSendToAi = vi.fn()
    const onClose = vi.fn()
    render(<CockpitDockerPanel connectionId="conn-1" onClose={onClose} aiEnabled onRunCommand={onRunCommand} onSendToAi={onSendToAi} />)

    const props = received.props['docker-panel']
    expect(props.onRunCommand).toBe(onRunCommand)
    expect(props.onSendToAi).toBe(onSendToAi)
    expect(props.onClose).toBe(onClose)

    fireEvent.click(screen.getByTestId('docker-panel-run'))
    expect(onRunCommand).toHaveBeenCalledTimes(1)
    expect(onRunCommand).toHaveBeenCalledWith('uptime')
    fireEvent.click(screen.getByTestId('docker-panel-send-to-ai'))
    expect(onSendToAi).toHaveBeenCalledTimes(1)
    expect(onSendToAi).toHaveBeenCalledWith('some log')
    fireEvent.click(screen.getByTestId('docker-panel-close'))
    expect(onClose).toHaveBeenCalledTimes(1)
    // 各按钮只触发自己的回调
    expect(onRunCommand).toHaveBeenCalledTimes(1)
    expect(onSendToAi).toHaveBeenCalledTimes(1)
  })

  it('CockpitDockerPanel：没有活动连接时 connectionId 原样传 null', () => {
    render(<CockpitDockerPanel connectionId={null} onClose={vi.fn()} aiEnabled onRunCommand={vi.fn()} onSendToAi={vi.fn()} />)
    expect(screen.getByTestId('docker-panel')).toHaveAttribute('data-connection-id', 'null')
  })

  it('CockpitAiPanel：把连接 id、初始文本与关闭回调交给 AI 面板', () => {
    const onClose = vi.fn()
    render(
      <CockpitAiPanel
        connectionId={null}
        onClose={onClose}
        initialText="看下这段日志"
        onInsertCommand={vi.fn()}
        onRunCommand={vi.fn()}
        getTerminalContext={() => null}
      />,
    )
    const panel = screen.getByTestId('ai-chat-panel')
    expect(panel).toHaveAttribute('data-connection-id', 'null')
    expect(panel).toHaveAttribute('data-initial-text', '看下这段日志')
    fireEvent.click(screen.getByTestId('ai-chat-panel-close'))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('CockpitAiPanel：onRunCommand / onInsertCommand / getTerminalContext / onClose 是同一个函数引用，实参原样到达', () => {
    const onRunCommand = vi.fn()
    const onInsertCommand = vi.fn()
    const context = { cwd: '/srv/app', recentOutput: 'out' }
    const getTerminalContext = vi.fn(() => context)
    const onClose = vi.fn()
    render(
      <CockpitAiPanel
        connectionId="conn-1"
        onClose={onClose}
        initialText=""
        onInsertCommand={onInsertCommand}
        onRunCommand={onRunCommand}
        getTerminalContext={getTerminalContext}
      />,
    )

    const props = received.props['ai-chat-panel']
    expect(props.onRunCommand).toBe(onRunCommand)
    expect(props.onInsertCommand).toBe(onInsertCommand)
    expect(props.getTerminalContext).toBe(getTerminalContext)
    expect(props.onClose).toBe(onClose)

    fireEvent.click(screen.getByTestId('ai-chat-panel-run'))
    expect(onRunCommand).toHaveBeenCalledWith('uptime')
    fireEvent.click(screen.getByTestId('ai-chat-panel-insert'))
    expect(onInsertCommand).toHaveBeenCalledTimes(1)
    expect(onInsertCommand).toHaveBeenCalledWith('kubectl get pods')
    // 面板里取到的就是传入函数的返回值
    fireEvent.click(screen.getByTestId('ai-chat-panel-context'))
    expect(getTerminalContext).toHaveBeenCalledTimes(1)
    expect(getTerminalContext).toHaveReturnedWith(context)
    fireEvent.click(screen.getByTestId('ai-chat-panel-close'))
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
