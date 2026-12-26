import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react'
import { App } from 'antd'
import MonitorPanel from '../MonitorPanel'
import { mockInvoke } from '../../test/setup'

// jsdom 无 ResizeObserver（antd Tabs / Tooltip 的响应式 observer 会用到）
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
if (typeof globalThis.ResizeObserver === 'undefined') {
  ;(globalThis as any).ResizeObserver = ResizeObserverStub
}

const monitorData = {
  system: { hostname: 'web-01', os: 'Ubuntu 24.04', kernel: '6.8.0', uptime: '3 days' },
  cpu: { usage: 12.5, cores: 4, load_avg: '0.10 0.20 0.30', per_core_usage: [10, 12, 14, 15] },
  memory: { total: 8192, used: 2048, free: 6144, usage_percent: 25, swap_total: 0, swap_used: 0 },
  disks: [{ filesystem: '/dev/sda1', mount_point: '/', total: 100000, used: 40000, available: 60000, usage_percent: 40 }],
}

const processes = [
  { pid: 4321, user: 'root', cpu: 12.5, mem: 3.4, vsz: 1000, rss: 500, command: 'nginx: worker process' },
]

function countCalls(cmd: string): number {
  return mockInvoke.mock.calls.filter(([c]) => c === cmd).length
}

describe('MonitorPanel 进程页', () => {
  beforeEach(() => {
    window.localStorage.clear()
    mockInvoke.mockReset()
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_system_monitor') return monitorData
      if (cmd === 'get_network_stats') return { interfaces: [] }
      if (cmd === 'list_processes') return processes
      if (cmd === 'kill_process') return null
      return null
    })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('切到进程页立即拉取，之后每 10 秒自动刷新（而不是只在切页时拉一次）', async () => {
    vi.useFakeTimers()
    render(
      <App>
        <MonitorPanel visible connectionId="conn-1" onClose={() => {}} />
      </App>,
    )
    await act(async () => { vi.advanceTimersByTime(250) })
    expect(countCalls('get_system_monitor')).toBe(1)
    expect(countCalls('list_processes')).toBe(0)

    fireEvent.click(screen.getByRole('tab', { name: /进程/ }))
    await act(async () => { await Promise.resolve() })
    expect(countCalls('list_processes')).toBe(1)

    // 9 秒时还没到进程页的 10 秒周期
    await act(async () => { vi.advanceTimersByTime(9000) })
    expect(countCalls('list_processes')).toBe(1)
    // 10 秒触发一次
    await act(async () => { vi.advanceTimersByTime(1000) })
    expect(countCalls('list_processes')).toBe(2)
    // 再 10 秒再触发一次
    await act(async () => { vi.advanceTimersByTime(10000) })
    expect(countCalls('list_processes')).toBe(3)

    // 底栏文案如实说明进程页刷新节奏
    expect(screen.getByText(/系统\/网络每 3 秒刷新 · 进程每 10 秒刷新/)).toBeInTheDocument()
  })

  it('换连接后，旧主机迟到的系统信息被丢弃，网络计数器也随连接重置', async () => {
    vi.useFakeTimers()
    // 假定时器下 invoke 的 Promise 链要多刷几轮才会提交到界面
    const flush = async () => {
      await act(async () => {
        for (let i = 0; i < 6; i++) await Promise.resolve()
      })
    }
    // A 的系统信息一直挂起，等切到 B 之后才返回；A 的网络统计在切换前已经正常返回
    let resolveMonitorA!: (value: unknown) => void
    const pendingMonitorA = new Promise(resolve => { resolveMonitorA = resolve })
    mockInvoke.mockImplementation(async (cmd: string, args: { id?: string }) => {
      const isA = args?.id === 'conn-a'
      if (cmd === 'get_system_monitor') {
        return isA ? pendingMonitorA : { ...monitorData, system: { ...monitorData.system, hostname: 'web-02' } }
      }
      if (cmd === 'get_network_stats') {
        // A 的计数器远大于 B：换连接后若还拿它当上一次采样，B 的第一帧会算出负的速率
        return {
          interfaces: [{
            name: isA ? 'eth9' : 'eth0',
            rx_bytes: isA ? 9000000000 : 2000, tx_bytes: isA ? 9000000000 : 700,
            rx_packets: 10, tx_packets: 10, rx_errors: 0, tx_errors: 0,
          }],
        }
      }
      if (cmd === 'list_processes') return processes
      return null
    })

    const { rerender } = render(
      <App>
        <MonitorPanel visible connectionId="conn-a" onClose={() => {}} />
      </App>,
    )
    await act(async () => { vi.advanceTimersByTime(250) })
    await flush()
    // 系统页：A 的系统信息还挂着，没有主机名；网络页：A 的网卡已经显示
    expect(screen.queryByText('web-01')).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: /网络/ }))
    await flush()
    expect(screen.getByText('eth9')).toBeInTheDocument()

    rerender(
      <App>
        <MonitorPanel visible connectionId="conn-b" onClose={() => {}} />
      </App>,
    )
    await act(async () => { vi.advanceTimersByTime(250) })
    await flush()
    // 新主机的首次采样没有可比较的上一次计数器，不显示速率
    expect(screen.getByText('eth0')).toBeInTheDocument()
    expect(screen.queryByText('速率')).toBeNull()

    fireEvent.click(screen.getByRole('tab', { name: /系统/ }))
    await flush()
    expect(screen.getByText('web-02')).toBeInTheDocument()

    // 旧主机的系统信息这时才返回：不能盖到新主机上
    await act(async () => { resolveMonitorA(monitorData) })
    await flush()
    expect(screen.queryByText('web-01')).toBeNull()
    expect(screen.getByText('web-02')).toBeInTheDocument()
  })

  it('终止确认展示 PID/用户/命令；默认 SIGTERM，可选 SIGKILL', async () => {
    render(
      <App>
        <MonitorPanel visible connectionId="conn-1" onClose={() => {}} />
      </App>,
    )
    fireEvent.click(screen.getByRole('tab', { name: /进程/ }))
    const stopBtn = await screen.findByRole('button', { name: /终止进程 4321/ })

    // 第一次：选 SIGKILL
    fireEvent.click(stopBtn)
    const confirmContent = await screen.findByText(/PID 4321 · root/)
    expect(confirmContent.textContent).toContain('nginx: worker process')
    fireEvent.click(screen.getByText('SIGKILL（强制终止）'))
    fireEvent.click(screen.getByRole('button', { name: /^终\s*止$/ }))
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith('kill_process', { id: 'conn-1', pid: 4321, signal: 'KILL' })
    })

    // 第二次：不切换信号，默认 SIGTERM
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /^终\s*止$/ })).not.toBeInTheDocument()
    })
    fireEvent.click(stopBtn)
    expect(await screen.findByText(/PID 4321 · root/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^终\s*止$/ }))
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith('kill_process', { id: 'conn-1', pid: 4321, signal: 'TERM' })
    })
  })
})
