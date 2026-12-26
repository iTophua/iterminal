import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import { App } from 'antd'
import PortForwardPanel, {
  validatePortForwardForm,
  forwardKindLabel,
  forwardSummary,
  forwardCopyText,
  ruleSummary,
  defaultRuleName,
  type PortForwardFormContext,
  type PortForwardFormValues,
} from '../PortForwardPanel'
import { mockInvoke } from '../../test/setup'
import type { PortForwardInfo } from '../../services/portForward'

// 面板里的复制 / 打开浏览器走 Tauri 插件；单测里换成 spy 便于断言
const { writeTextMock, openMock } = vi.hoisted(() => ({
  writeTextMock: vi.fn(),
  openMock: vi.fn(),
}))
vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({ writeText: writeTextMock }))
vi.mock('@tauri-apps/plugin-shell', () => ({ open: openMock, Command: vi.fn() }))

// jsdom 无 ResizeObserver（antd 的响应式组件会用到）
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
if (typeof globalThis.ResizeObserver === 'undefined') {
  ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = ResizeObserverStub
}

const emptyCtx: PortForwardFormContext = { connectionId: 'c1', running: [], saved: [] }
const localValues: PortForwardFormValues = {
  kind: 'local',
  localPort: 8080,
  remoteHost: '127.0.0.1',
  remotePort: 3306,
}
const remoteValues: PortForwardFormValues = {
  kind: 'remote',
  listenHost: '127.0.0.1',
  listenPort: 9000,
  targetHost: '127.0.0.1',
  targetPort: 8080,
}
const dynamicValues: PortForwardFormValues = { kind: 'dynamic', localPort: 1080 }

function makeForward(overrides: Partial<PortForwardInfo> = {}): PortForwardInfo {
  return {
    id: 'pf-1',
    connection_id: 'c1',
    kind: 'local',
    listen_host: '127.0.0.1',
    listen_port: 8080,
    target_host: '127.0.0.1',
    target_port: 3306,
    ...overrides,
  }
}

describe('validatePortForwardForm 本地 -L', () => {
  it('合法输入没有任何错误', () => {
    expect(validatePortForwardForm(localValues, emptyCtx)).toEqual({})
    expect(validatePortForwardForm({ ...localValues, remoteHost: '  db.internal  ' }, emptyCtx)).toEqual({})
  })

  it('本地端口 0 仍表示自动分配，允许通过', () => {
    expect(validatePortForwardForm({ ...localValues, localPort: 0 }, emptyCtx)).toEqual({})
  })

  it('本地端口必须是 0-65535 的整数', () => {
    expect(validatePortForwardForm({ ...localValues, localPort: -1 }, emptyCtx).localPort).toMatch(/本地端口/)
    expect(validatePortForwardForm({ ...localValues, localPort: 65536 }, emptyCtx).localPort).toMatch(/本地端口/)
    expect(validatePortForwardForm({ ...localValues, localPort: 80.5 }, emptyCtx).localPort).toMatch(/本地端口/)
    expect(validatePortForwardForm({ ...localValues, localPort: Number.NaN }, emptyCtx).localPort).toMatch(/本地端口/)
    expect(validatePortForwardForm({ ...localValues, localPort: 1 }, emptyCtx).localPort).toBeUndefined()
    expect(validatePortForwardForm({ ...localValues, localPort: 65535 }, emptyCtx).localPort).toBeUndefined()
  })

  it('远程主机不能为空或包含空白', () => {
    expect(validatePortForwardForm({ ...localValues, remoteHost: '' }, emptyCtx).remoteHost).toMatch(/请输入远程主机/)
    expect(validatePortForwardForm({ ...localValues, remoteHost: '   ' }, emptyCtx).remoteHost).toMatch(/请输入远程主机/)
    expect(validatePortForwardForm({ ...localValues, remoteHost: 'a b' }, emptyCtx).remoteHost).toMatch(/不能包含空格/)
  })

  it('远程端口必须是 1-65535 的整数', () => {
    expect(validatePortForwardForm({ ...localValues, remotePort: 0 }, emptyCtx).remotePort).toMatch(/远程端口/)
    expect(validatePortForwardForm({ ...localValues, remotePort: 65536 }, emptyCtx).remotePort).toMatch(/远程端口/)
    expect(validatePortForwardForm({ ...localValues, remotePort: 3306.5 }, emptyCtx).remotePort).toMatch(/远程端口/)
    expect(validatePortForwardForm({ ...localValues, remotePort: Number.NaN }, emptyCtx).remotePort).toMatch(/远程端口/)
    expect(validatePortForwardForm({ ...localValues, remotePort: 1 }, emptyCtx).remotePort).toBeUndefined()
    expect(validatePortForwardForm({ ...localValues, remotePort: 65535 }, emptyCtx).remotePort).toBeUndefined()
  })

  it('本地端口与运行中的本地/动态转发冲突（含其他连接），与远程转发不冲突', () => {
    const running = [
      { kind: 'local' as const, connectionId: 'c2', listenPort: 8080 },
      { kind: 'remote' as const, connectionId: 'c1', listenPort: 9000 },
    ]
    const errors = validatePortForwardForm(localValues, { ...emptyCtx, running })
    expect(errors.localPort).toBe('本地端口 8080 已被运行中的转发占用')

    // 远程转发监听在服务器上，不会占用本机 8080
    expect(validatePortForwardForm(localValues, {
      ...emptyCtx,
      running: [{ kind: 'remote', connectionId: 'c1', listenPort: 8080 }],
    })).toEqual({})
  })

  it('本地端口与当前连接已保存的规则冲突', () => {
    const errors = validatePortForwardForm(localValues, {
      ...emptyCtx,
      saved: [{ kind: 'local', connectionId: 'c1', listenPort: 8080, name: 'Web 8080' }],
    })
    expect(errors.localPort).toBe('本地端口 8080 已被已保存规则「Web 8080」使用')
  })

  it('运行中冲突优先于已保存规则；自动分配（0）不参与冲突检查', () => {
    const conflict = validatePortForwardForm(localValues, {
      ...emptyCtx,
      running: [{ kind: 'local', connectionId: 'c1', listenPort: 8080 }],
      saved: [{ kind: 'local', connectionId: 'c1', listenPort: 8080, name: 'Web 8080' }],
    })
    expect(conflict.localPort).toBe('本地端口 8080 已被运行中的转发占用')
    expect(validatePortForwardForm({ ...localValues, localPort: 0 }, {
      ...emptyCtx,
      running: [{ kind: 'local', connectionId: 'c1', listenPort: 0 }],
      saved: [{ kind: 'local', connectionId: 'c1', listenPort: 0, name: 'random' }],
    })).toEqual({})
  })

  it('多个字段同时非法时一次性全部返回', () => {
    const errors = validatePortForwardForm(
      { kind: 'local', localPort: 70000, remoteHost: '', remotePort: -1 },
      emptyCtx,
    )
    expect(errors.localPort).toBeTruthy()
    expect(errors.remoteHost).toBeTruthy()
    expect(errors.remotePort).toBeTruthy()
  })
})

describe('validatePortForwardForm 远程 -R', () => {
  it('合法输入没有任何错误', () => {
    expect(validatePortForwardForm(remoteValues, emptyCtx)).toEqual({})
    // 远端监听地址可以填 0.0.0.0 / 监听端口 0 表示服务器自动分配
    expect(validatePortForwardForm(
      { ...remoteValues, listenHost: '0.0.0.0', listenPort: 0 },
      emptyCtx,
    )).toEqual({})
  })

  it('远端监听地址不能为空或包含空白', () => {
    expect(validatePortForwardForm({ ...remoteValues, listenHost: '' }, emptyCtx).listenHost).toMatch(/请输入远端监听地址/)
    expect(validatePortForwardForm({ ...remoteValues, listenHost: '  ' }, emptyCtx).listenHost).toMatch(/请输入远端监听地址/)
    expect(validatePortForwardForm({ ...remoteValues, listenHost: '0.0.0.0 x' }, emptyCtx).listenHost).toMatch(/不能包含空格/)
  })

  it('远端监听端口必须是 0-65535 的整数（0 = 自动）', () => {
    expect(validatePortForwardForm({ ...remoteValues, listenPort: -1 }, emptyCtx).listenPort).toMatch(/远端监听端口/)
    expect(validatePortForwardForm({ ...remoteValues, listenPort: 65536 }, emptyCtx).listenPort).toMatch(/远端监听端口/)
    expect(validatePortForwardForm({ ...remoteValues, listenPort: 9000.5 }, emptyCtx).listenPort).toMatch(/远端监听端口/)
    expect(validatePortForwardForm({ ...remoteValues, listenPort: Number.NaN }, emptyCtx).listenPort).toMatch(/远端监听端口/)
    for (const port of [0, 1, 65535]) {
      expect(validatePortForwardForm({ ...remoteValues, listenPort: port }, emptyCtx).listenPort).toBeUndefined()
    }
  })

  it('本机目标地址不能为空或包含空白', () => {
    expect(validatePortForwardForm({ ...remoteValues, targetHost: '' }, emptyCtx).targetHost).toMatch(/请输入本机目标地址/)
    expect(validatePortForwardForm({ ...remoteValues, targetHost: ' ' }, emptyCtx).targetHost).toMatch(/请输入本机目标地址/)
    expect(validatePortForwardForm({ ...remoteValues, targetHost: 'host name' }, emptyCtx).targetHost).toMatch(/不能包含空格/)
  })

  it('本机目标端口必须是 1-65535 的整数', () => {
    expect(validatePortForwardForm({ ...remoteValues, targetPort: 0 }, emptyCtx).targetPort).toMatch(/本机目标端口/)
    expect(validatePortForwardForm({ ...remoteValues, targetPort: 65536 }, emptyCtx).targetPort).toMatch(/本机目标端口/)
    expect(validatePortForwardForm({ ...remoteValues, targetPort: 8080.5 }, emptyCtx).targetPort).toMatch(/本机目标端口/)
    expect(validatePortForwardForm({ ...remoteValues, targetPort: Number.NaN }, emptyCtx).targetPort).toMatch(/本机目标端口/)
    expect(validatePortForwardForm({ ...remoteValues, targetPort: 1 }, emptyCtx).targetPort).toBeUndefined()
  })

  it('同一连接的远端监听端口重复才算冲突；其他连接不受影响；自动分配不校验冲突', () => {
    const running = [{ kind: 'remote' as const, connectionId: 'c1', listenPort: 9000 }]
    expect(
      validatePortForwardForm(remoteValues, { ...emptyCtx, running }).listenPort,
    ).toBe('远端监听端口 9000 已被运行中的远程转发占用')

    // 同一台服务器的监听端口在另一条连接上不冲突（不同远端主机）
    expect(validatePortForwardForm(remoteValues, {
      ...emptyCtx,
      running: [{ kind: 'remote', connectionId: 'c2', listenPort: 9000 }],
    })).toEqual({})

    // 本地转发占用的是本机端口，与远端监听无关
    expect(validatePortForwardForm(remoteValues, {
      ...emptyCtx,
      running: [{ kind: 'local', connectionId: 'c1', listenPort: 9000 }],
    })).toEqual({})

    expect(validatePortForwardForm({ ...remoteValues, listenPort: 0 }, {
      ...emptyCtx,
      running,
    })).toEqual({})
  })

  it('已保存的远程规则占用同一监听端口时提示规则名', () => {
    const errors = validatePortForwardForm(remoteValues, {
      ...emptyCtx,
      saved: [{ kind: 'remote', connectionId: 'c1', listenPort: 9000, name: '回连本机' }],
    })
    expect(errors.listenPort).toBe('远端监听端口 9000 已被已保存规则「回连本机」使用')
  })
})

describe('validatePortForwardForm 动态 -D', () => {
  it('合法输入没有任何错误；本地端口 0 表示自动分配', () => {
    expect(validatePortForwardForm(dynamicValues, emptyCtx)).toEqual({})
    expect(validatePortForwardForm({ ...dynamicValues, localPort: 0 }, emptyCtx)).toEqual({})
  })

  it('本地端口必须是 0-65535 的整数；不校验远程主机/端口字段', () => {
    expect(validatePortForwardForm({ ...dynamicValues, localPort: -1 }, emptyCtx).localPort).toMatch(/本地端口/)
    expect(validatePortForwardForm({ ...dynamicValues, localPort: 65536 }, emptyCtx).localPort).toMatch(/本地端口/)
    expect(validatePortForwardForm({ ...dynamicValues, localPort: 1.5 }, emptyCtx).localPort).toMatch(/本地端口/)
    expect(validatePortForwardForm({ ...dynamicValues, remoteHost: '', remotePort: 0 }, emptyCtx)).toEqual({})
  })

  it('与运行中的本地/动态转发端口冲突，与远程转发不冲突', () => {
    expect(validatePortForwardForm(dynamicValues, {
      ...emptyCtx,
      running: [{ kind: 'local', connectionId: 'c2', listenPort: 1080 }],
    }).localPort).toBe('本地端口 1080 已被运行中的转发占用')

    expect(validatePortForwardForm(dynamicValues, {
      ...emptyCtx,
      running: [{ kind: 'dynamic', connectionId: 'c1', listenPort: 1080 }],
    }).localPort).toBe('本地端口 1080 已被运行中的转发占用')

    expect(validatePortForwardForm(dynamicValues, {
      ...emptyCtx,
      running: [{ kind: 'remote', connectionId: 'c1', listenPort: 1080 }],
    })).toEqual({})
  })

  it('已保存的本地 / 动态规则占用同一端口时提示规则名', () => {
    const errors = validatePortForwardForm(dynamicValues, {
      ...emptyCtx,
      saved: [{ kind: 'dynamic', connectionId: 'c1', listenPort: 1080, name: '本机代理' }],
    })
    expect(errors.localPort).toBe('本地端口 1080 已被已保存规则「本机代理」使用')
  })
})

describe('端口转发展示辅助函数', () => {
  it('类型标签与已保存规则摘要按类型区分', () => {
    expect(forwardKindLabel('local')).toBe('本地 -L')
    expect(forwardKindLabel('remote')).toBe('远程 -R')
    expect(forwardKindLabel('dynamic')).toBe('动态 -D')

    expect(ruleSummary({
      id: 'r1', connectionId: 'c1', name: 'MySQL', localPort: 3306,
      remoteHost: 'db.internal', remotePort: 3306, autoStart: false,
    })).toBe(':3306 → db.internal:3306')
    expect(ruleSummary({
      id: 'r2', connectionId: 'c1', name: 'remote', kind: 'remote', localPort: 0,
      remoteHost: '', remotePort: 0, listenHost: '0.0.0.0', listenPort: 0,
      targetHost: '127.0.0.1', targetPort: 8080, autoStart: false,
    })).toBe('远端 0.0.0.0:随机 → 本机 127.0.0.1:8080')
    expect(ruleSummary({
      id: 'r3', connectionId: 'c1', name: 'socks', kind: 'dynamic', localPort: 1080,
      remoteHost: '', remotePort: 0, autoStart: false,
    })).toBe('SOCKS5 :1080')
  })

  it('运行中转发摘要 / 复制地址按类型生成', () => {
    const local = makeForward()
    const remote = makeForward({ kind: 'remote', listen_port: 9000, target_port: 8080 })
    const dynamic = makeForward({ kind: 'dynamic', listen_port: 1080, target_host: '', target_port: 0 })

    expect(forwardSummary(local)).toBe('127.0.0.1:8080 → 127.0.0.1:3306')
    expect(forwardSummary(remote)).toBe('127.0.0.1:9000（远端）→ 127.0.0.1:8080（本机）')
    expect(forwardSummary(dynamic)).toBe('127.0.0.1:1080 · SOCKS5 代理')

    expect(forwardCopyText(local)).toBe('127.0.0.1:8080')
    expect(forwardCopyText(remote)).toBe('127.0.0.1:9000')
    expect(forwardCopyText(dynamic)).toBe('socks5://127.0.0.1:1080')
  })

  it('规则名为空时按端点生成默认名', () => {
    expect(defaultRuleName(localValues)).toBe('127.0.0.1:3306')
    expect(defaultRuleName(remoteValues)).toBe('127.0.0.1:9000 → 127.0.0.1:8080')
    expect(defaultRuleName({ ...dynamicValues, localPort: 0 })).toBe('SOCKS5 :随机')
  })
})

// ---------------------------------------------------------------------------
// 面板交互：按模式提交的 invoke 请求 / 卡片渲染与复制
// ---------------------------------------------------------------------------

type StartRequest = Record<string, unknown>

/** 模拟后端：list 返回给定转发，start 按 request 回显生成 PortForwardInfo */
function mockPanelBackend(forwards: PortForwardInfo[] = []) {
  mockInvoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === 'list_port_forwards') return forwards
    if (cmd === 'start_port_forward') {
      const req = (args?.request ?? {}) as StartRequest
      const kind = req.kind as PortForwardInfo['kind']
      return {
        id: `pf-${kind}`,
        connection_id: String(req.connectionId),
        kind,
        listen_host: kind === 'remote' ? String(req.listenHost) : '127.0.0.1',
        listen_port: Number(kind === 'remote' ? req.listenPort : req.localPort),
        target_host: String(kind === 'remote' ? req.targetHost : req.remoteHost),
        target_port: Number(kind === 'remote' ? req.targetPort : req.remotePort),
      } satisfies PortForwardInfo
    }
    if (cmd === 'stop_port_forward') return true
    return null
  })
}

function renderPanel() {
  return render(
    <App>
      <PortForwardPanel connectionId="c1" onClose={() => {}} />
    </App>,
  )
}

async function openCreateModal() {
  renderPanel()
  // 等首屏 list 调用完成，避免 act 警告
  await waitFor(() => expect(mockInvoke).toHaveBeenCalledWith('list_port_forwards'))
  fireEvent.click(screen.getByRole('button', { name: '新建端口转发' }))
  await screen.findByText('转发类型')
}

function startCalls(): StartRequest[] {
  return mockInvoke.mock.calls
    .filter(([cmd]) => cmd === 'start_port_forward')
    .map(([, args]) => ((args as { request?: StartRequest }).request ?? {}))
}

function clickStart() {
  fireEvent.click(screen.getByRole('button', { name: /^启\s*动$/ }))
}

describe('PortForwardPanel 新建转发请求', () => {
  beforeEach(() => {
    localStorage.clear()
    mockInvoke.mockReset()
    writeTextMock.mockReset()
    writeTextMock.mockResolvedValue(undefined)
    openMock.mockReset()
    openMock.mockResolvedValue(undefined)
  })

  it('本地 -L：按表单提交 localPort/remoteHost/remotePort，保存规则并提示', async () => {
    mockPanelBackend()
    await openCreateModal()

    const portInput = screen.getByLabelText('本地端口')
    fireEvent.change(portInput, { target: { value: '18080' } })
    const hostInput = screen.getByLabelText('远程主机')
    fireEvent.change(hostInput, { target: { value: 'db.internal' } })
    fireEvent.change(screen.getByLabelText('远程端口'), { target: { value: '5432' } })

    clickStart()

    await waitFor(() => expect(startCalls()).toEqual([
      { connectionId: 'c1', kind: 'local', localPort: 18080, remoteHost: 'db.internal', remotePort: 5432 },
    ]))
    expect(await screen.findByText('本地转发已启动（127.0.0.1:18080）')).toBeInTheDocument()
    // 默认保存规则：类型 + 端点都落库
    const stored = JSON.parse(localStorage.getItem('iterminal_port_forward_rules') ?? '[]')
    expect(stored).toHaveLength(1)
    expect(stored[0]).toMatchObject({
      connectionId: 'c1',
      kind: 'local',
      localPort: 18080,
      remoteHost: 'db.internal',
      remotePort: 5432,
      name: 'db.internal:5432',
    })
  })

  it('远程 -R：提交远端监听 + 本机目标四元组，本地地址端口不出现在请求里', async () => {
    mockPanelBackend()
    await openCreateModal()

    fireEvent.click(screen.getByRole('radio', { name: '远程 -R' }))
    await act(async () => { await Promise.resolve() })

    expect((screen.getByLabelText('远端监听地址') as HTMLInputElement).value).toBe('127.0.0.1')
    expect((screen.getByLabelText('远端监听端口') as HTMLInputElement).value).toBe('9000')
    expect((screen.getByLabelText('本机目标地址') as HTMLInputElement).value).toBe('127.0.0.1')
    expect((screen.getByLabelText('本机目标端口') as HTMLInputElement).value).toBe('8080')
    // 本地转发字段不展示
    expect(screen.queryByLabelText('远程主机')).not.toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('远端监听端口'), { target: { value: '9527' } })
    fireEvent.change(screen.getByLabelText('本机目标端口'), { target: { value: '7070' } })

    clickStart()

    await waitFor(() => expect(startCalls()).toEqual([
      {
        connectionId: 'c1',
        kind: 'remote',
        listenHost: '127.0.0.1',
        listenPort: 9527,
        targetHost: '127.0.0.1',
        targetPort: 7070,
      },
    ]))
    expect(await screen.findByText('远程转发已启动（远端 127.0.0.1:9527）')).toBeInTheDocument()
    const stored = JSON.parse(localStorage.getItem('iterminal_port_forward_rules') ?? '[]')
    expect(stored[0]).toMatchObject({
      kind: 'remote',
      localPort: 0,
      remoteHost: '',
      remotePort: 0,
      listenHost: '127.0.0.1',
      listenPort: 9527,
      targetHost: '127.0.0.1',
      targetPort: 7070,
      name: '127.0.0.1:9527 → 127.0.0.1:7070',
    })
  })

  it('动态 -D：切到动态默认 1080，只提交 localPort 并提示 SOCKS5 地址', async () => {
    mockPanelBackend()
    await openCreateModal()

    fireEvent.click(screen.getByRole('radio', { name: '动态 -D' }))
    await act(async () => { await Promise.resolve() })

    expect((screen.getByLabelText('本地端口') as HTMLInputElement).value).toBe('1080')
    fireEvent.change(screen.getByLabelText('本地端口'), { target: { value: '1081' } })

    clickStart()

    await waitFor(() => expect(startCalls()).toEqual([
      { connectionId: 'c1', kind: 'dynamic', localPort: 1081 },
    ]))
    expect(await screen.findByText('SOCKS5 代理已启动（socks5://127.0.0.1:1081）')).toBeInTheDocument()
  })

  it('远端监听地址为空时内联报错、不调用 start', async () => {
    mockPanelBackend()
    await openCreateModal()

    fireEvent.click(screen.getByRole('radio', { name: '远程 -R' }))
    await act(async () => { await Promise.resolve() })
    fireEvent.change(screen.getByLabelText('远端监听地址'), { target: { value: '' } })

    clickStart()

    expect((await screen.findAllByText('请输入远端监听地址')).length).toBeGreaterThan(0)
    expect(startCalls()).toEqual([])
  })

  it('远端监听端口与运行中的远程转发冲突时报错、不调用 start', async () => {
    mockPanelBackend([
      makeForward({ kind: 'remote', listen_port: 9000, target_port: 8080 }),
    ])
    await openCreateModal()

    fireEvent.click(screen.getByRole('radio', { name: '远程 -R' }))
    await act(async () => { await Promise.resolve() })
    clickStart()

    expect(
      (await screen.findAllByText('远端监听端口 9000 已被运行中的远程转发占用')).length,
    ).toBeGreaterThan(0)
    expect(startCalls()).toEqual([])
  })
})

describe('PortForwardPanel 运行中 / 已保存规则卡片', () => {
  beforeEach(() => {
    localStorage.clear()
    mockInvoke.mockReset()
    writeTextMock.mockReset()
    writeTextMock.mockResolvedValue(undefined)
    openMock.mockReset()
    openMock.mockResolvedValue(undefined)
  })

  it('三种类型的运行中卡片：类型标签、端点摘要、复制地址；只有本地转发有打开浏览器', async () => {
    mockPanelBackend([
      makeForward(),
      makeForward({ id: 'pf-r', kind: 'remote', listen_port: 9000, target_port: 8080 }),
      makeForward({ id: 'pf-d', kind: 'dynamic', listen_port: 1080, target_host: '', target_port: 0 }),
    ])
    renderPanel()

    expect(await screen.findByText('127.0.0.1:8080 → 127.0.0.1:3306')).toBeInTheDocument()
    expect(screen.getByText('127.0.0.1:9000（远端）→ 127.0.0.1:8080（本机）')).toBeInTheDocument()
    expect(screen.getByText('127.0.0.1:1080 · SOCKS5 代理')).toBeInTheDocument()
    expect(screen.getAllByText('本地 -L').length).toBeGreaterThan(0)
    expect(screen.getAllByText('远程 -R').length).toBeGreaterThan(0)
    expect(screen.getAllByText('动态 -D').length).toBeGreaterThan(0)

    // 打开浏览器只有本地转发（远端监听在服务器上，SOCKS5 不是 HTTP 服务）
    expect(screen.getAllByRole('button', { name: /在浏览器打开/ })).toHaveLength(1)

    fireEvent.click(screen.getByRole('button', { name: '复制远端地址 127.0.0.1:9000' }))
    await waitFor(() => expect(writeTextMock).toHaveBeenCalledWith('127.0.0.1:9000'))

    fireEvent.click(screen.getByRole('button', { name: '复制SOCKS5 代理地址 socks5://127.0.0.1:1080' }))
    await waitFor(() => expect(writeTextMock).toHaveBeenCalledWith('socks5://127.0.0.1:1080'))
  })

  it('已保存规则显示类型标签与摘要，老规则按本地 -L；启动时按类型提交完整参数', async () => {
    localStorage.setItem('iterminal_port_forward_rules', JSON.stringify([
      {
        id: 'r-remote', connectionId: 'c1', name: '回连服务器', kind: 'remote',
        localPort: 0, remoteHost: '', remotePort: 0,
        listenHost: '127.0.0.1', listenPort: 9000, targetHost: '127.0.0.1', targetPort: 8080,
        autoStart: false,
      },
      {
        id: 'r-socks', connectionId: 'c1', name: '本机代理', kind: 'dynamic',
        localPort: 1080, remoteHost: '', remotePort: 0, autoStart: true,
      },
      {
        id: 'r-old', connectionId: 'c1', name: '老规则 MySQL',
        localPort: 3306, remoteHost: 'db.internal', remotePort: 3306, autoStart: false,
      },
    ]))
    // 远端规则对应的转发正在运行 → 卡片显示停止按钮；动态规则未运行 → 显示启动按钮
    mockPanelBackend([
      makeForward({ id: 'pf-r', kind: 'remote', listen_port: 9000, target_port: 8080 }),
    ])
    renderPanel()

    expect(await screen.findByText('回连服务器')).toBeInTheDocument()
    expect(screen.getByText('远端 127.0.0.1:9000 → 本机 127.0.0.1:8080')).toBeInTheDocument()
    expect(screen.getByText('SOCKS5 :1080')).toBeInTheDocument()
    // 老规则没有 kind 字段，按本地 -L 显示
    expect(screen.getByText(':3306 → db.internal:3306')).toBeInTheDocument()

    expect(screen.getByRole('button', { name: '停止规则「回连服务器」的转发' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '启动规则「本机代理」的转发' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '启动规则「本机代理」的转发' }))
    await waitFor(() => expect(startCalls()).toEqual([
      { connectionId: 'c1', kind: 'dynamic', localPort: 1080 },
    ]))

    fireEvent.click(screen.getByRole('button', { name: '启动规则「老规则 MySQL」的转发' }))
    await waitFor(() => expect(startCalls()).toEqual([
      { connectionId: 'c1', kind: 'dynamic', localPort: 1080 },
      { connectionId: 'c1', kind: 'local', localPort: 3306, remoteHost: 'db.internal', remotePort: 3306 },
    ]))
  })
})
