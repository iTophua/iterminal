import { describe, it, expect, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import { App } from 'antd'
import McpLogs from '../McpLogs'
import { mockInvoke } from '../../test/setup'

// jsdom 无 ResizeObserver（antd Select / Input 的响应式 observer 会用到）
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
if (typeof globalThis.ResizeObserver === 'undefined') {
  ;(globalThis as any).ResizeObserver = ResizeObserverStub
}

interface LogPageArgs {
  limit?: number
  offset?: number
  filterSuccess?: boolean | null
}

function makePage(offset: number, limit: number, success = true) {
  return Array.from({ length: limit }, (_, i) => ({
    id: offset + i + 1,
    operation: 'exec',
    connectionId: 'conn-1',
    details: success ? `ls -la /tmp ${offset + i}` : `command failed ${offset + i}`,
    success,
    error: success ? null : 'command failed',
    result: null,
    createdAt: 1_700_000_000_000 - (offset + i) * 1000,
  }))
}

/** 渲染页面并等待首屏 list_mcp_logs 返回 */
async function renderPage() {
  const view = render(
    <App>
      <McpLogs />
    </App>,
  )
  await waitFor(() => {
    const listCalls = mockInvoke.mock.calls.filter(([cmd]) => cmd === 'list_mcp_logs')
    expect(listCalls.length).toBeGreaterThanOrEqual(1)
  })
  return view
}

function listCalls(): LogPageArgs[] {
  return mockInvoke.mock.calls
    .filter(([cmd]) => cmd === 'list_mcp_logs')
    .map(([, args]) => args as LogPageArgs)
}

describe('McpLogs 筛选分页', () => {
  let pendingHandler: ((args: LogPageArgs) => unknown) | null

  beforeEach(() => {
    pendingHandler = null
    mockInvoke.mockReset()
    mockInvoke.mockImplementation(async (cmd: string, args?: LogPageArgs) => {
      if (cmd === 'count_mcp_logs') return { total: 5000, success: 4000, failed: 1000 }
      if (cmd === 'list_mcp_logs') {
        if (pendingHandler) return pendingHandler(args ?? {})
        const limit = args?.limit ?? 200
        const offset = args?.offset ?? 0
        const success = args?.filterSuccess === false ? false : true
        return makePage(offset, limit, success)
      }
      if (cmd === 'clear_mcp_logs') return true
      return undefined
    })
  })

  it('筛选无匹配时自动翻页最多 5 页；之后可用「继续加载匹配日志」手动加载下一页', async () => {
    await renderPage()
    expect(listCalls().map(c => c.offset)).toEqual([0])

    // 输入一个任何日志都不包含的关键词 → 本地过滤为 0 条
    fireEvent.change(screen.getByPlaceholderText(/搜索操作\/详情\/连接ID/), {
      target: { value: 'zzz-no-such-keyword' },
    })

    // 首屏 1 页 + 自动翻页最多 5 页 = 6 次请求，offset 递增，不会无限翻下去
    await waitFor(() => expect(listCalls().length).toBe(6))
    expect(listCalls().map(c => c.offset)).toEqual([0, 200, 400, 600, 800, 1000])
    expect(screen.getByText(/已筛选已加载的 0 \/ 1200 条/)).toBeInTheDocument()
    expect(screen.getByText(/筛选仅搜索已加载的 1200 条日志/)).toBeInTheDocument()

    // 到达上限后停住，不会继续自动请求
    await act(async () => { await Promise.resolve() })
    expect(listCalls().length).toBe(6)

    // 手动「继续加载匹配日志」只再加载一页
    fireEvent.click(screen.getByRole('button', { name: '继续加载匹配日志' }))
    await waitFor(() => expect(listCalls().length).toBe(7))
    expect(listCalls()[6].offset).toBe(1200)
    await waitFor(() => expect(screen.getByText(/已筛选已加载的 0 \/ 1400 条/)).toBeInTheDocument())
  })

  it('切换状态筛选时重置请求在途期间不会用旧 offset 并发追加（只发一次 offset 0 的请求）', async () => {
    await renderPage()
    fireEvent.change(screen.getByPlaceholderText(/搜索操作\/详情\/连接ID/), {
      target: { value: 'zzz-no-such-keyword' },
    })
    await waitFor(() => expect(listCalls().length).toBe(6))
    expect(listCalls().every(c => c.filterSuccess === null || c.filterSuccess === undefined)).toBe(true)

    // 把「仅失败」筛选的响应挂起，模拟请求在途
    let releaseReset: () => void = () => {}
    pendingHandler = (args) => {
      if (args.filterSuccess === false && args.offset === 0) {
        return new Promise(resolve => {
          releaseReset = () => resolve(makePage(0, args.limit ?? 200, false))
        })
      }
      return makePage(args.offset ?? 0, args.limit ?? 200, args.filterSuccess !== false)
    }

    // 把状态下拉切到「仅失败」：会触发一次重置加载（offset 0）
    const statusSelect = screen.getAllByRole('combobox')[0]
    fireEvent.mouseDown(statusSelect)
    const failOption = await screen.findByText('仅失败', { selector: '.ant-select-item-option-content' })
    fireEvent.click(failOption)

    await waitFor(() => {
      const last = listCalls()[listCalls().length - 1]
      expect(last).toMatchObject({ offset: 0, filterSuccess: false })
    })
    // 重置请求在途时，绝不能同时再用旧 offset（1200）发一次追加请求
    expect(listCalls().length).toBe(7)
    expect(listCalls().some(c => c.offset === 1200)).toBe(false)

    // 放行重置请求：只保留这一页结果，之后自动翻页从 offset 200 继续
    await act(async () => { releaseReset() })
    await waitFor(() => expect(listCalls().length).toBe(12))
    // 索引 6 是挂起的重置请求（offset 0），之后 7..11 是自动翻页（offset 200..1000）
    expect(listCalls().slice(6).map(c => c.offset)).toEqual([0, 200, 400, 600, 800, 1000])
    expect(listCalls().slice(6).every(c => c.filterSuccess === false)).toBe(true)
    expect(screen.getByText(/已筛选已加载的 0 \/ 1200 条/)).toBeInTheDocument()
  })
})
