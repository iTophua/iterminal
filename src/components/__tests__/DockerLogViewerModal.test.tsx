import { describe, expect, it } from 'vitest'
import { detectLevel, parseLine } from '../DockerLogViewerModal'

const container = { id: 'abc123def', name: 'web' }

function parseWindow(rawLines: string[]) {
  // 每次拉取一整窗日志时计数从 0 开始（与组件里的用法一致）
  const counters = new Map<string, number>()
  return rawLines.map(line => parseLine(line, container, 0, counters))
}

describe('Docker 日志行解析', () => {
  it('拆出 docker logs --timestamps 的时间戳与正文，并按级别归类', () => {
    const [line] = parseWindow(['2026-12-14T03:08:12.123456789Z ERROR boom'])
    expect(line.timestamp).toBe('2026-12-14T03:08:12.123456789Z')
    expect(line.raw).toBe('ERROR boom')
    expect(line.level).toBe('error')
    expect(line.containerId).toBe('abc123def')
    expect(line.containerName).toBe('web')
  })

  it('JSON 日志会解析出来并取 msg/message/error 作为摘要', () => {
    const [line] = parseWindow(['2026-12-14T03:08:12Z {"level":"warn","msg":"slow query","ms":120}'])
    expect(line.level).toBe('warn')
    expect(line.jsonObj).toEqual({ level: 'warn', msg: 'slow query', ms: 120 })
    expect(line.summary).toBe('slow query')
    expect(line.raw).toBe('{"level":"warn","msg":"slow query","ms":120}')
  })

  it('不是合法 JSON 时按普通文本处理，不抛错', () => {
    const [line] = parseWindow(['{not json} WARN hello'])
    expect(line.jsonObj).toBeUndefined()
    expect(line.summary).toBeUndefined()
    expect(line.level).toBe('warn')
  })

  it('detectLevel 优先看 JSON 里的级别字段，其次看文本关键字', () => {
    expect(detectLevel('plain text', { level: 'ERROR' })).toBe('error')
    expect(detectLevel('plain text', { severity: 'warning' })).toBe('warn')
    expect(detectLevel('plain text', { lvl: 'trace' })).toBe('info')
    expect(detectLevel('kernel PANIC occurred')).toBe('error')
    expect(detectLevel('request FAILED with 503')).toBe('error')
    expect(detectLevel('all good')).toBe('other')
  })
})

describe('Docker 日志行 key', () => {
  const A = '2026-12-14T03:08:12Z line A'
  const B = '2026-12-14T03:08:13Z line B'
  const C = '2026-12-14T03:08:14Z line C'
  const D = '2026-12-14T03:08:15Z line D'

  it('tail 窗口滑动（新行进来、最老的被挤掉）时，已有行的 key 保持不变', () => {
    const first = parseWindow([A, B, C])
    const next = parseWindow([B, C, D])
    expect(next[0].key).toBe(first[1].key)
    expect(next[1].key).toBe(first[2].key)
    expect(next[2].key).not.toBe(first[0].key)
  })

  it('内容完全相同的多行也能拿到不同的 key（不会撞 React key）', () => {
    const [x, y] = parseWindow([A, A])
    expect(x.key).not.toBe(y.key)
    // 再次拉取时同内容同顺序，key 仍然稳定
    const again = parseWindow([A, A])
    expect(again.map(l => l.key)).toEqual([x.key, y.key])
  })

  it('不同容器的同内容行 key 不同（聚合日志时不会撞）', () => {
    const counters = new Map<string, number>()
    const one = parseLine(A, { id: 'c1', name: 'one' }, 0, counters)
    const two = parseLine(A, { id: 'c2', name: 'two' }, 1, new Map())
    expect(one.key).not.toBe(two.key)
  })
})