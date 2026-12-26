import { describe, it, expect, beforeEach } from 'vitest'
import { mockInvoke } from '../../test/setup'
import {
  getSavedPortForwardRules,
  savePortForwardRule,
  updateSavedPortForwardRule,
  removeSavedPortForwardRule,
  autoStartPortForwards,
  startPortForward,
  ruleKind,
  ruleToStartParams,
  isSameForwardTarget,
  findRunningForRule,
  DEFAULT_LISTEN_HOST,
  type PortForwardInfo,
} from '../portForward'

/** 旧版（仅本地 -L）保存的规则：没有 kind / listen* / target* 字段 */
const localRule = {
  connectionId: 'c1',
  name: 'MySQL',
  localPort: 3306,
  remoteHost: '127.0.0.1',
  remotePort: 3306,
  autoStart: false,
}

const remoteRule = {
  connectionId: 'c1',
  name: '回连本机',
  kind: 'remote' as const,
  localPort: 0,
  remoteHost: '',
  remotePort: 0,
  listenHost: '127.0.0.1',
  listenPort: 9000,
  targetHost: '127.0.0.1',
  targetPort: 8080,
  autoStart: false,
}

const dynamicRule = {
  connectionId: 'c1',
  name: 'SOCKS5',
  kind: 'dynamic' as const,
  localPort: 1080,
  remoteHost: '',
  remotePort: 0,
  autoStart: false,
}

function makeForward(overrides: Partial<PortForwardInfo> = {}): PortForwardInfo {
  return {
    id: 'pf-1',
    connection_id: 'c1',
    kind: 'local',
    listen_host: '127.0.0.1',
    listen_port: 3306,
    target_host: '127.0.0.1',
    target_port: 3306,
    ...overrides,
  }
}

type StartRequest = Record<string, unknown>

/** 模拟后端：list 维护活跃转发，start 按 request 生成 PortForwardInfo 并并入活跃列表 */
function mockForwardBackend(initial: PortForwardInfo[] = []) {
  const starts: StartRequest[] = []
  const active = [...initial]
  let seq = 0
  mockInvoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === 'list_port_forwards') return active
    if (cmd === 'start_port_forward') {
      const req = (args?.request ?? {}) as StartRequest
      starts.push(req)
      seq++
      const requestedListen = req.kind === 'remote' ? Number(req.listenPort) : Number(req.localPort)
      const info: PortForwardInfo = {
        id: `pf-${seq}`,
        connection_id: String(req.connectionId),
        kind: req.kind as PortForwardInfo['kind'],
        listen_host: req.kind === 'remote' ? String(req.listenHost) : '127.0.0.1',
        listen_port: requestedListen || 40000 + seq,
        target_host: String(req.kind === 'remote' ? req.targetHost : req.remoteHost),
        target_port: Number(req.kind === 'remote' ? req.targetPort : req.remotePort),
      }
      active.push(info)
      return info
    }
    return null
  })
  return { starts, active }
}

describe('端口转发规则持久化', () => {
  beforeEach(() => {
    localStorage.clear()
    mockInvoke.mockReset()
  })

  it('保存后能按主机读回；改名 / 切换自动开启后读回更新（旧规则按本地 -L 处理）', () => {
    const saved = savePortForwardRule(localRule)
    expect(saved.id).toMatch(/^pfr-/)
    expect(saved.kind).toBe('local')
    expect(getSavedPortForwardRules('c1')).toEqual([saved])
    expect(getSavedPortForwardRules('c2')).toEqual([])

    updateSavedPortForwardRule(saved.id, { autoStart: true, name: '生产 MySQL' })
    const updated = getSavedPortForwardRules('c1')[0]
    expect(updated.autoStart).toBe(true)
    expect(updated.name).toBe('生产 MySQL')
    // 没改的字段保持原样
    expect(updated.localPort).toBe(3306)
    expect(ruleKind(updated)).toBe('local')
  })

  it('旧数据（没有 kind 字段）读出来算本地 -L，字段原样保留', () => {
    localStorage.setItem('iterminal_port_forward_rules', JSON.stringify([{ ...localRule, id: 'old-1' }]))
    const [rule] = getSavedPortForwardRules('c1')
    expect(rule.id).toBe('old-1')
    expect(rule.kind).toBe('local')
    expect(rule.localPort).toBe(3306)
    expect(rule.remoteHost).toBe('127.0.0.1')
    expect(rule.autoStart).toBe(false)
    expect(ruleKind(rule)).toBe('local')
  })

  it('同一主机相同的本地端口 / 远程地址视为更新，不重复添加', () => {
    const first = savePortForwardRule(localRule)
    const second = savePortForwardRule({ ...localRule, name: '改名', autoStart: true })
    expect(second.id).toBe(first.id)
    const all = getSavedPortForwardRules('c1')
    expect(all).toHaveLength(1)
    expect(all[0].name).toBe('改名')
    expect(all[0].autoStart).toBe(true)
  })

  it('不同主机或不同端口的规则相互独立；删除只删指定规则', () => {
    const a = savePortForwardRule(localRule)
    const b = savePortForwardRule({ ...localRule, connectionId: 'c2' })
    const c = savePortForwardRule({ ...localRule, localPort: 3307 })
    expect(getSavedPortForwardRules('c1')).toHaveLength(2)

    removeSavedPortForwardRule(a.id)
    expect(getSavedPortForwardRules('c1').map(r => r.id)).toEqual([c.id])
    expect(getSavedPortForwardRules('c2').map(r => r.id)).toEqual([b.id])
  })

  it('不同转发类型即使端口数字相同也互不覆盖', () => {
    // -L 3306:127.0.0.1:3306 与 -D 3306 本地端口相同，但是两条独立规则
    const l = savePortForwardRule({ ...localRule, localPort: 3306 })
    const d = savePortForwardRule({ ...dynamicRule, localPort: 3306 })
    expect(d.id).not.toBe(l.id)

    // -R 的远端监听端口 / 本机目标端口正好与 -L 的数字相同，也不能覆盖 -L
    const r = savePortForwardRule({
      ...remoteRule,
      listenPort: 3306,
      targetPort: 3306,
      targetHost: '127.0.0.1',
    })
    expect(r.id).not.toBe(l.id)

    const all = getSavedPortForwardRules('c1')
    expect(all.map(x => ruleKind(x)).sort()).toEqual(['dynamic', 'local', 'remote'])
  })

  it('同类型的规则按端点去重：远端按监听地址 + 监听端口 + 本机目标判断', () => {
    const first = savePortForwardRule(remoteRule)
    const renamed = savePortForwardRule({ ...remoteRule, name: '改名' })
    expect(renamed.id).toBe(first.id)

    // 远端监听端口不同 → 新规则
    const other = savePortForwardRule({ ...remoteRule, listenPort: 9001 })
    expect(other.id).not.toBe(first.id)
    // 本机目标不同 → 新规则
    const otherTarget = savePortForwardRule({ ...remoteRule, targetPort: 8081 })
    expect(otherTarget.id).not.toBe(first.id)
    expect(getSavedPortForwardRules('c1')).toHaveLength(3)
  })

  it('损坏的 localStorage 内容当作没有规则，不抛错', () => {
    localStorage.setItem('iterminal_port_forward_rules', '{not json')
    expect(getSavedPortForwardRules('c1')).toEqual([])
    localStorage.setItem('iterminal_port_forward_rules', '{"a":1}')
    expect(getSavedPortForwardRules('c1')).toEqual([])
    // 数组里混入非法条目时只丢掉坏条目
    localStorage.setItem(
      'iterminal_port_forward_rules',
      JSON.stringify([{ ...localRule, id: 'ok-1' }, { name: '缺 id' }, null]),
    )
    expect(getSavedPortForwardRules('c1').map(r => r.id)).toEqual(['ok-1'])
  })
})

describe('startPortForward 请求映射', () => {
  beforeEach(() => {
    localStorage.clear()
    mockInvoke.mockReset()
  })

  it('本地 -L 只带 connectionId / kind / localPort / remoteHost / remotePort', async () => {
    const info = makeForward()
    mockInvoke.mockResolvedValueOnce(info)
    await expect(
      startPortForward({ connectionId: 'c1', kind: 'local', localPort: 8080, remoteHost: ' db.internal ', remotePort: 3306 }),
    ).resolves.toEqual(info)
    expect(mockInvoke).toHaveBeenCalledWith('start_port_forward', {
      request: {
        connectionId: 'c1',
        kind: 'local',
        localPort: 8080,
        remoteHost: ' db.internal ',
        remotePort: 3306,
      },
    })
  })

  it('远程 -R 带远端监听地址端口 + 本机目标地址端口，缺省地址补 127.0.0.1', async () => {
    mockInvoke.mockResolvedValueOnce(makeForward({ kind: 'remote', listen_port: 9000, target_port: 8080 }))
    await startPortForward({
      connectionId: 'c1',
      kind: 'remote',
      listenHost: '',
      listenPort: 9000,
      targetHost: undefined,
      targetPort: 8080,
    })
    expect(mockInvoke).toHaveBeenCalledWith('start_port_forward', {
      request: {
        connectionId: 'c1',
        kind: 'remote',
        listenHost: DEFAULT_LISTEN_HOST,
        listenPort: 9000,
        targetHost: DEFAULT_LISTEN_HOST,
        targetPort: 8080,
      },
    })
  })

  it('动态 -D 只带本地端口（0 = 自动）', async () => {
    mockInvoke.mockResolvedValueOnce(makeForward({ kind: 'dynamic', listen_port: 1080 }))
    await startPortForward({ connectionId: 'c1', kind: 'dynamic', localPort: 0 })
    expect(mockInvoke).toHaveBeenCalledWith('start_port_forward', {
      request: { connectionId: 'c1', kind: 'dynamic', localPort: 0 },
    })
  })
})

describe('ruleToStartParams 规则还原为启动参数', () => {
  it('老规则（无 kind）按本地 -L', () => {
    const params = ruleToStartParams({
      id: 'r1',
      connectionId: 'c1',
      name: 'MySQL',
      localPort: 3306,
      remoteHost: 'db.internal',
      remotePort: 3306,
      autoStart: true,
    })
    expect(params).toEqual({
      connectionId: 'c1',
      kind: 'local',
      localPort: 3306,
      remoteHost: 'db.internal',
      remotePort: 3306,
    })
  })

  it('远端 -R 补齐默认地址；动态 -D 只带本地端口', () => {
    expect(
      ruleToStartParams({
        id: 'r2',
        connectionId: 'c1',
        name: 'remote',
        kind: 'remote',
        localPort: 0,
        remoteHost: '',
        remotePort: 0,
        listenPort: 9000,
        targetPort: 8080,
        autoStart: false,
      }),
    ).toEqual({
      connectionId: 'c1',
      kind: 'remote',
      listenHost: DEFAULT_LISTEN_HOST,
      listenPort: 9000,
      targetHost: DEFAULT_LISTEN_HOST,
      targetPort: 8080,
    })

    expect(
      ruleToStartParams({
        id: 'r3',
        connectionId: 'c1',
        name: 'socks',
        kind: 'dynamic',
        localPort: 1080,
        remoteHost: '',
        remotePort: 0,
        autoStart: false,
      }),
    ).toEqual({ connectionId: 'c1', kind: 'dynamic', localPort: 1080 })
  })
})

describe('isSameForwardTarget / findRunningForRule', () => {
  it('类型不同不算同一条（数字相同也不行）', () => {
    const rule = { id: 'r', connectionId: 'c1', name: 'x', localPort: 3306, remoteHost: '127.0.0.1', remotePort: 3306, autoStart: false }
    expect(isSameForwardTarget(rule, makeForward({ kind: 'dynamic', listen_port: 3306 }))).toBe(false)
    expect(isSameForwardTarget(rule, makeForward({ kind: 'local' }))).toBe(true)
  })

  it('本地 -L：端口固定时按端口 + 目标匹配，端口为 0 时只要目标一致就算同一条', () => {
    const rule = { id: 'r', connectionId: 'c1', name: 'x', localPort: 3306, remoteHost: '127.0.0.1', remotePort: 3306, autoStart: false }
    expect(isSameForwardTarget(rule, makeForward({ listen_port: 3307 }))).toBe(false)
    expect(isSameForwardTarget(rule, makeForward({ target_port: 5432 }))).toBe(false)
    expect(isSameForwardTarget(rule, makeForward({ target_host: 'db.internal' }))).toBe(false)
    expect(
      isSameForwardTarget({ ...rule, localPort: 0 }, makeForward({ listen_port: 45000 })),
    ).toBe(true)
  })

  it('远端 -R：按远端监听地址端口 + 本机目标匹配', () => {
    const rule = {
      id: 'r',
      connectionId: 'c1',
      name: 'x',
      kind: 'remote' as const,
      localPort: 0,
      remoteHost: '',
      remotePort: 0,
      listenHost: '0.0.0.0',
      listenPort: 9000,
      targetHost: '127.0.0.1',
      targetPort: 8080,
      autoStart: false,
    }
    const matching = makeForward({
      kind: 'remote',
      listen_host: '0.0.0.0',
      listen_port: 9000,
      target_host: '127.0.0.1',
      target_port: 8080,
    })
    expect(isSameForwardTarget(rule, matching)).toBe(true)
    expect(isSameForwardTarget(rule, { ...matching, listen_port: 9001 })).toBe(false)
    expect(isSameForwardTarget(rule, { ...matching, target_port: 8081 })).toBe(false)
    expect(
      findRunningForRule({ ...rule, listenPort: 0 }, [{ ...matching, listen_port: 9123 }]),
    ).toEqual({ ...matching, listen_port: 9123 })
  })
})

describe('autoStartPortForwards', () => {
  beforeEach(() => {
    localStorage.clear()
    mockInvoke.mockReset()
  })

  it('同一连接并发调用只执行一轮（分屏/多会话同时初始化不会重复启动）', async () => {
    savePortForwardRule({ ...localRule, autoStart: true })
    const { starts } = mockForwardBackend()
    let listCalls = 0
    const original = mockInvoke.getMockImplementation()!
    mockInvoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'list_port_forwards') {
        listCalls++
        return []
      }
      return original(cmd, args)
    })

    await Promise.all([autoStartPortForwards('c1'), autoStartPortForwards('c1')])
    expect(listCalls).toBe(1)
    expect(starts).toHaveLength(1)
    expect(starts[0]).toMatchObject({ kind: 'local', connectionId: 'c1', localPort: 3306 })
  })

  it('已经在运行的转发不会重复启动；不同连接互不影响', async () => {
    savePortForwardRule({ ...localRule, autoStart: true })
    savePortForwardRule({ ...localRule, connectionId: 'c2', autoStart: true })
    const { starts } = mockForwardBackend([makeForward({ connection_id: 'c1' })])

    await autoStartPortForwards('c1')
    expect(starts).toEqual([])

    await autoStartPortForwards('c2')
    expect(starts).toHaveLength(1)
    expect(starts[0]).toMatchObject({ connectionId: 'c2', kind: 'local', localPort: 3306 })
  })

  it('混合类型规则各自按类型组装请求', async () => {
    savePortForwardRule({ ...localRule, autoStart: true })
    savePortForwardRule({ ...remoteRule, autoStart: true })
    savePortForwardRule({ ...dynamicRule, autoStart: true })
    const { starts } = mockForwardBackend()

    await autoStartPortForwards('c1')

    expect(starts).toEqual([
      { connectionId: 'c1', kind: 'local', localPort: 3306, remoteHost: '127.0.0.1', remotePort: 3306 },
      {
        connectionId: 'c1',
        kind: 'remote',
        listenHost: '127.0.0.1',
        listenPort: 9000,
        targetHost: '127.0.0.1',
        targetPort: 8080,
      },
      { connectionId: 'c1', kind: 'dynamic', localPort: 1080 },
    ])
  })

  it('已存在同类型同目标的转发时跳过；不同类型 / 不同远端端口的仍会启动', async () => {
    savePortForwardRule({ ...remoteRule, autoStart: true })
    savePortForwardRule({ ...remoteRule, listenPort: 9001, autoStart: true })
    savePortForwardRule({ ...dynamicRule, autoStart: true })
    const { starts } = mockForwardBackend([
      makeForward({ kind: 'remote', listen_host: '127.0.0.1', listen_port: 9000, target_host: '127.0.0.1', target_port: 8080 }),
      makeForward({ kind: 'dynamic', listen_port: 1080, target_host: '', target_port: 0 }),
    ])

    await autoStartPortForwards('c1')

    // 9000 的远端转发和 1080 的 SOCKS5 已在运行，只剩 9001 要启动
    expect(starts).toEqual([
      {
        connectionId: 'c1',
        kind: 'remote',
        listenHost: '127.0.0.1',
        listenPort: 9001,
        targetHost: '127.0.0.1',
        targetPort: 8080,
      },
    ])
  })

  it('端口填 0（自动）时：已有同类型同目标的转发就不再启动，本轮刚启动的也不会重复启动', async () => {
    // 两条自动端口的本地规则指向同一目标，用原始数据绕过保存去重
    localStorage.setItem(
      'iterminal_port_forward_rules',
      JSON.stringify([
        { id: 'a1', ...localRule, localPort: 0, autoStart: true },
        { id: 'a2', ...localRule, localPort: 0, autoStart: true },
      ]),
    )
    const { starts } = mockForwardBackend()

    await autoStartPortForwards('c1')

    expect(starts).toHaveLength(1)
    expect(starts[0]).toMatchObject({ kind: 'local', localPort: 0, remoteHost: '127.0.0.1', remotePort: 3306 })
  })

  it('远端 -R 监听端口填 0（服务器自动分配）时，已有同目标的远端转发就不再启动', async () => {
    savePortForwardRule({ ...remoteRule, listenPort: 0, autoStart: true })
    const { starts } = mockForwardBackend([
      makeForward({
        kind: 'remote',
        listen_host: '127.0.0.1',
        listen_port: 34567,
        target_host: '127.0.0.1',
        target_port: 8080,
      }),
    ])

    await autoStartPortForwards('c1')

    expect(starts).toEqual([])
  })

  it('list_port_forwards 失败时静默返回，不影响后续重试', async () => {
    savePortForwardRule({ ...localRule, autoStart: true })
    mockInvoke.mockRejectedValueOnce(new Error('not connected'))
    await expect(autoStartPortForwards('c1')).resolves.toBeUndefined()
    // 失败后 in-flight 标记已释放，再次调用仍会尝试（这次 list 成功 → 启动一次）
    mockInvoke.mockResolvedValueOnce([])
    mockInvoke.mockResolvedValueOnce(makeForward())
    await expect(autoStartPortForwards('c1')).resolves.toBeUndefined()
    expect(mockInvoke.mock.calls.map(c => c[0])).toEqual([
      'list_port_forwards',
      'list_port_forwards',
      'start_port_forward',
    ])
  })

  it('没有勾选自动开启的规则时不调用后端', async () => {
    savePortForwardRule({ ...localRule, autoStart: false })
    await autoStartPortForwards('c1')
    expect(mockInvoke).not.toHaveBeenCalled()
  })
})
