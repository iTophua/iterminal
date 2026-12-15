import { describe, it, expect, beforeEach } from 'vitest'
import { mockInvoke } from '../../test/setup'
import {
  getSavedPortForwardRules,
  savePortForwardRule,
  updateSavedPortForwardRule,
  removeSavedPortForwardRule,
  autoStartPortForwards,
} from '../portForward'

const rule = {
  connectionId: 'c1',
  name: 'MySQL',
  localPort: 3306,
  remoteHost: '127.0.0.1',
  remotePort: 3306,
  autoStart: false,
}

describe('端口转发规则持久化', () => {
  beforeEach(() => {
    localStorage.clear()
    mockInvoke.mockReset()
  })

  it('保存后能按主机读回；改名 / 切换自动开启后读回更新', () => {
    const saved = savePortForwardRule(rule)
    expect(saved.id).toMatch(/^pfr-/)
    expect(getSavedPortForwardRules('c1')).toEqual([saved])
    expect(getSavedPortForwardRules('c2')).toEqual([])

    updateSavedPortForwardRule(saved.id, { autoStart: true, name: '生产 MySQL' })
    const updated = getSavedPortForwardRules('c1')[0]
    expect(updated.autoStart).toBe(true)
    expect(updated.name).toBe('生产 MySQL')
    // 没改的字段保持原样
    expect(updated.localPort).toBe(3306)
  })

  it('同一主机相同的本地端口 / 远程地址视为更新，不重复添加', () => {
    const first = savePortForwardRule(rule)
    const second = savePortForwardRule({ ...rule, name: '改名', autoStart: true })
    expect(second.id).toBe(first.id)
    const all = getSavedPortForwardRules('c1')
    expect(all).toHaveLength(1)
    expect(all[0].name).toBe('改名')
    expect(all[0].autoStart).toBe(true)
  })

  it('不同主机或不同端口的规则相互独立；删除只删指定规则', () => {
    const a = savePortForwardRule(rule)
    const b = savePortForwardRule({ ...rule, connectionId: 'c2' })
    const c = savePortForwardRule({ ...rule, localPort: 3307 })
    expect(getSavedPortForwardRules('c1')).toHaveLength(2)

    removeSavedPortForwardRule(a.id)
    expect(getSavedPortForwardRules('c1').map(r => r.id)).toEqual([c.id])
    expect(getSavedPortForwardRules('c2').map(r => r.id)).toEqual([b.id])
  })

  it('损坏的 localStorage 内容当作没有规则，不抛错', () => {
    localStorage.setItem('iterminal_port_forward_rules', '{not json')
    expect(getSavedPortForwardRules('c1')).toEqual([])
    localStorage.setItem('iterminal_port_forward_rules', '{"a":1}')
    expect(getSavedPortForwardRules('c1')).toEqual([])
  })
})

describe('autoStartPortForwards', () => {
  beforeEach(() => {
    localStorage.clear()
    mockInvoke.mockReset()
  })

  it('同一连接并发调用只执行一轮（分屏/多会话同时初始化不会重复启动）', async () => {
    savePortForwardRule({ ...rule, autoStart: true })
    const active: Array<Record<string, unknown>> = []
    let listCalls = 0
    let startCalls = 0
    mockInvoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'list_port_forwards') {
        listCalls++
        return active
      }
      if (cmd === 'start_port_forward') {
        startCalls++
        active.push({
          id: `f${startCalls}`,
          connection_id: args?.connectionId,
          local_port: args?.localPort,
          remote_host: args?.remoteHost,
          remote_port: args?.remotePort,
        })
        return { id: `f${startCalls}`, local_port: args?.localPort }
      }
      return null
    })

    await Promise.all([autoStartPortForwards('c1'), autoStartPortForwards('c1')])
    expect(listCalls).toBe(1)
    expect(startCalls).toBe(1)
  })

  it('已经在运行的转发不会重复启动；不同连接互不影响', async () => {
    savePortForwardRule({ ...rule, autoStart: true })
    savePortForwardRule({ ...rule, connectionId: 'c2', autoStart: true })
    const startCalls: string[] = []
    mockInvoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'list_port_forwards') {
        return [
          {
            id: 'f1',
            connection_id: 'c1',
            local_port: 3306,
            remote_host: '127.0.0.1',
            remote_port: 3306,
          },
        ]
      }
      if (cmd === 'start_port_forward') {
        startCalls.push(String(args?.connectionId))
        return { id: 'f2', local_port: 3306 }
      }
      return null
    })

    await autoStartPortForwards('c1')
    expect(startCalls).toEqual([])

    await autoStartPortForwards('c2')
    expect(startCalls).toEqual(['c2'])
  })

  it('list_port_forwards 失败时静默返回，不影响后续重试', async () => {
    savePortForwardRule({ ...rule, autoStart: true })
    mockInvoke.mockRejectedValueOnce(new Error('not connected'))
    await expect(autoStartPortForwards('c1')).resolves.toBeUndefined()
    // 失败后 in-flight 标记已释放，再次调用仍会尝试（这次 list 成功 → 启动一次）
    mockInvoke.mockResolvedValueOnce([])
    mockInvoke.mockResolvedValueOnce({ id: 'f1', local_port: 3306 })
    await expect(autoStartPortForwards('c1')).resolves.toBeUndefined()
    expect(mockInvoke.mock.calls.map(c => c[0])).toEqual([
      'list_port_forwards',
      'list_port_forwards',
      'start_port_forward',
    ])
  })

  it('没有勾选自动开启的规则时不调用后端', async () => {
    savePortForwardRule({ ...rule, autoStart: false })
    await autoStartPortForwards('c1')
    expect(mockInvoke).not.toHaveBeenCalled()
  })
})