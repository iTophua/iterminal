import { beforeEach, describe, expect, it } from 'vitest'
import { useTerminalActivityStore, noteSessionOutput } from '../terminalActivityStore'

/** 一个够用的假终端：只带 noteSessionOutput / bottomGapOf 会读的那几个缓冲区字段 */
function fakeTerminal(opts: { baseY?: number; viewportY?: number; cursorY?: number; type?: 'normal' | 'alternate' } = {}) {
  return {
    buffer: {
      active: {
        type: opts.type ?? 'normal',
        baseY: opts.baseY ?? 0,
        viewportY: opts.viewportY ?? 0,
        cursorY: opts.cursorY ?? 0,
      },
    },
  }
}

function fakeContainer(visible: boolean): HTMLElement {
  // jsdom 里 layout 相关属性恒为 0，所以直接用调用方读的那几个字段来模拟
  return { isConnected: true, clientWidth: visible ? 800 : 0, clientHeight: visible ? 600 : 0 } as HTMLElement
}

const activity = (key: string) => useTerminalActivityStore.getState().sessions[key]

describe('terminalActivityStore', () => {
  beforeEach(() => {
    useTerminalActivityStore.setState({ sessions: {}, commandStatus: null, askAi: null })
  })

  it('停在底部时距底部 0 行；向上翻后差多少行就记多少', () => {
    noteSessionOutput('k', fakeTerminal(), null, 5)
    // 本来就在底部、值没变：不会为这个会话建记录
    expect(activity('k')).toBeUndefined()

    // 用户停在原地，输出把内容往下推了 7 行
    noteSessionOutput('k', fakeTerminal({ baseY: 7 }), null, 5)
    expect(activity('k')?.bottomGap).toBe(7)
  })

  it('一屏以内的新输出按光标行号算，不看缓冲区总行数', () => {
    // 光标从第 3 行走到第 10 行：新增 7 行（缓冲区总行数这时是不变的）
    const before = 3
    const term = fakeTerminal({ baseY: 0, cursorY: 10 })
    noteSessionOutput('k', term, fakeContainer(false), before)
    expect(activity('k')?.unread).toBe(7)
  })

  it('终端可见时新输出不算未读，还会把之前的未读清零', () => {
    useTerminalActivityStore.getState().addUnread('k', 20)
    noteSessionOutput('k', fakeTerminal({ cursorY: 4 }), fakeContainer(true), 0)
    expect(activity('k')?.unread).toBe(0)
  })

  it('终端不可见时累计未读；看过一次就清零', () => {
    const store = useTerminalActivityStore.getState()
    noteSessionOutput('k', fakeTerminal({ cursorY: 3 }), fakeContainer(false), 0)
    noteSessionOutput('k', fakeTerminal({ cursorY: 8 }), fakeContainer(false), 3)
    expect(activity('k')?.unread).toBe(8)

    store.markSeen('k')
    expect(activity('k')?.unread).toBe(0)
  })

  it('用户停在上方时新输出照样计行：按滚到底时的位置算，不受当前视口影响', () => {
    // 视口停在顶部（viewportY 0），内容滚出了 6 行（baseY 6），光标仍在屏幕第 0 行
    const term = fakeTerminal({ baseY: 6, viewportY: 0, cursorY: 0 })
    noteSessionOutput('k', term, fakeContainer(false), 0)
    expect(activity('k')?.unread).toBe(6)
    expect(activity('k')?.bottomGap).toBe(6)
  })

  it('原地刷新（不换行）和清屏不计未读；备用屏上的输出也不计', () => {
    noteSessionOutput('k', fakeTerminal({ cursorY: 0 }), fakeContainer(false), 0)
    noteSessionOutput('k', fakeTerminal({ cursorY: 0 }), fakeContainer(false), 5)
    noteSessionOutput('k', fakeTerminal({ type: 'alternate', cursorY: 9 }), fakeContainer(false), 0)
    expect(activity('k')?.unread ?? 0).toBe(0)
  })

  it('markSeen 对没有记录的会话不产生条目；remove 清掉整个会话', () => {
    useTerminalActivityStore.getState().markSeen('nope')
    expect(useTerminalActivityStore.getState().sessions).toEqual({})

    useTerminalActivityStore.getState().setMouseCaptured('k', true)
    useTerminalActivityStore.getState().remove('k')
    expect(activity('k')).toBeUndefined()
  })

  it('值没变时不触发订阅更新', () => {
    let renders = 0
    const unsub = useTerminalActivityStore.subscribe(() => { renders++ })
    const store = useTerminalActivityStore.getState()
    store.setBottomGap('k', 0)
    store.setBottomGap('k', 0)
    store.markSeen('k')
    expect(renders).toBe(0)
    store.setBottomGap('k', 3)
    expect(renders).toBe(1)
    unsub()
  })

  it('命令状态角标：设置后能读到，清掉后为空', () => {
    const store = useTerminalActivityStore.getState()
    const ask = () => {}
    store.setCommandStatus({ sessionKey: 'k', durationMs: 420, exitCode: 1, canAskAi: true })
    store.setAskAi(ask)
    expect(useTerminalActivityStore.getState().commandStatus?.exitCode).toBe(1)
    expect(useTerminalActivityStore.getState().askAi).toBe(ask)
    store.setCommandStatus(null)
    expect(useTerminalActivityStore.getState().commandStatus).toBeNull()
  })
})
