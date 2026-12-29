import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { Terminal as XTerm } from '@xterm/xterm'
import type { CommandTracker } from '../../../utils/shellOutputParser'
import { highlightTerminalChunk, isHighlightEnabled, takeHeldTableText } from '../../../utils/terminalHighlight'
import { noteSessionOutput } from '../../../stores/terminalActivityStore'
import { mockListen } from '../../../test/setup'
import { createShellOutputHandler, listenShellOutput, AUTO_FREEZE_BYTES, type ShellOutputDeps } from '../shellOutput'
import type { ShellOutputPayload } from '../terminalHelpers'
import { clearTerminalFreeze, toggleTerminalFreeze, useTerminalFreezeStore } from '../../../utils/terminalFreeze'

// 着色器与未读计数在各自模块里有测试；这里只替换 shell-output 处理用到的那几个函数，其余保持原样
vi.mock('../../../utils/terminalHighlight', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../utils/terminalHighlight')>()
  return {
    ...actual,
    highlightTerminalChunk: vi.fn(),
    isHighlightEnabled: vi.fn(),
    takeHeldTableText: vi.fn(),
  }
})

vi.mock('../../../stores/terminalActivityStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../stores/terminalActivityStore')>()
  return { ...actual, noteSessionOutput: vi.fn() }
})

const KEY = 'conn-1_sess-1'

// ---------- 夹具 ----------

/**
 * 伪造 xterm：write() 只把回调攒起来，由测试调用 flush() 触发，
 * 以此验证「写完回调」里的逻辑确实发生在数据解析完成之后
 */
function makeTerm(opts: { type?: 'normal' | 'alternate'; baseY?: number; cursorY?: number } = {}) {
  const pending = new Set<() => void>()
  const write = vi.fn((_data: string, callback?: () => void) => {
    if (callback) pending.add(callback)
  })
  const term = {
    write,
    buffer: {
      active: {
        type: opts.type ?? 'normal',
        baseY: opts.baseY ?? 0,
        cursorY: opts.cursorY ?? 0,
        viewportY: 0,
        length: 0,
        getLine: () => undefined,
      },
    },
  }
  return {
    term: term as unknown as XTerm,
    write,
    pendingCount: () => pending.size,
    /** 模拟 xterm 解析完已写入的数据：触发所有等着的写完回调 */
    flush: () => {
      const callbacks = [...pending]
      pending.clear()
      callbacks.forEach(cb => cb())
    },
  }
}

type TrackerResult = ReturnType<CommandTracker['processOutput']>

/** 伪造命令追踪器：processOutput 返回给定的识别结果（没给的字段按「什么都没识别到」） */
function makeTracker(result: Partial<TrackerResult> = {}) {
  const processOutput = vi.fn(
    (): TrackerResult => ({ command: null, promptDetected: false, cwd: null, ...result }),
  )
  return { tracker: { processOutput } as unknown as CommandTracker, processOutput }
}

function makeDeps(overrides: Partial<ShellOutputDeps> = {}): ShellOutputDeps {
  return {
    key: KEY,
    logSessionOutput: vi.fn(),
    scheduleGhostRender: vi.fn(),
    terminalInstances: { current: {} },
    terminalRefs: { current: {} },
    commandTrackersRef: { current: {} },
    addCommand: vi.fn(),
    setCurrentPath: vi.fn(),
    ...overrides,
  }
}

/**
 * 登记好终端的 deps，返回值里带上终端桩的句柄。
 * 第二个参数传了（哪怕是 {}）就给该会话登记一个命令追踪器，识别结果由它决定
 */
function setup(opts: Parameters<typeof makeTerm>[0] = {}, trackerResult?: Partial<TrackerResult>) {
  const fake = makeTerm(opts)
  const made = trackerResult ? makeTracker(trackerResult) : undefined
  const deps = makeDeps(made ? { commandTrackersRef: { current: { [KEY]: made.tracker } } } : {})
  deps.terminalInstances.current[KEY] = fake.term
  return { ...fake, deps, processOutput: made?.processOutput }
}

afterEach(() => {
  clearTerminalFreeze(KEY)
})

beforeEach(() => {
  vi.mocked(isHighlightEnabled).mockReturnValue(false)
  vi.mocked(highlightTerminalChunk).mockImplementation(chunk => chunk)
  vi.mocked(takeHeldTableText).mockReturnValue('')
})

describe('createShellOutputHandler · 文本载荷', () => {
  it('把载荷写进该会话的终端，并在写完回调里刷新命令提示、同步会话状态', () => {
    const container = document.createElement('div')
    const { term, write, flush, pendingCount, deps } = setup({ baseY: 4, cursorY: 2 })
    deps.terminalRefs.current[KEY] = container

    createShellOutputHandler(deps)({ payload: 'hello\r\n' })

    expect(write).toHaveBeenCalledTimes(1)
    expect(write.mock.calls[0][0]).toBe('hello\r\n')
    // 数据还没解析完：回调先攒着，什么都不做
    expect(pendingCount()).toBe(1)
    expect(deps.scheduleGhostRender).not.toHaveBeenCalled()
    expect(noteSessionOutput).not.toHaveBeenCalled()

    flush()

    expect(pendingCount()).toBe(0)
    expect(deps.scheduleGhostRender).toHaveBeenCalledTimes(1)
    expect(deps.scheduleGhostRender).toHaveBeenCalledWith(KEY)
    // 传入的是写入前光标所在的绝对行（baseY + cursorY）与该会话的挂载容器
    expect(noteSessionOutput).toHaveBeenCalledTimes(1)
    expect(noteSessionOutput).toHaveBeenCalledWith(KEY, term, container, 6)
  })

  it('会话日志记的是原始载荷，且不等写完就记', () => {
    const { deps, pendingCount } = setup()
    createShellOutputHandler(deps)({ payload: 'raw text' })
    expect(pendingCount()).toBe(1)
    expect(deps.logSessionOutput).toHaveBeenCalledTimes(1)
    expect(deps.logSessionOutput).toHaveBeenCalledWith(KEY, 'raw text')
  })

  it('终端实例按事件时刻查找：处理器建好之后才登记的终端也能写入', () => {
    const deps = makeDeps()
    const handler = createShellOutputHandler(deps)
    handler({ payload: 'too early' })

    const { term, write } = makeTerm()
    deps.terminalInstances.current[KEY] = term
    handler({ payload: 'now' })

    expect(write.mock.calls.map(call => call[0])).toEqual(['now'])
  })

  it('处理器按会话 key 路由：两个终端各自只收到自己的那条输出，日志按各自的 key 记', () => {
    const OTHER_KEY = 'conn-1_sess-2'
    const { write: writeA, deps } = setup()
    const other = makeTerm()
    deps.terminalInstances.current[OTHER_KEY] = other.term
    // 两个会话共用同一份终端表与回调，只有 key 不同
    const depsB = { ...deps, key: OTHER_KEY }

    createShellOutputHandler(deps)({ payload: 'for A' })
    createShellOutputHandler(depsB)({ payload: 'for B' })

    expect(writeA.mock.calls.map(call => call[0])).toEqual(['for A'])
    expect(other.write.mock.calls.map(call => call[0])).toEqual(['for B'])
    expect(deps.logSessionOutput).toHaveBeenCalledWith(KEY, 'for A')
    expect(deps.logSessionOutput).toHaveBeenCalledWith(OTHER_KEY, 'for B')
    expect(deps.logSessionOutput).toHaveBeenCalledTimes(2)
  })
})

describe('createShellOutputHandler · 高亮开关与备用屏', () => {
  it.each([
    { name: '开着色、普通屏：载荷先过着色器再写入', enabled: true, type: 'normal', expectHighlight: true },
    { name: '关着色：原样写入', enabled: false, type: 'normal', expectHighlight: false },
    { name: '开着色但处在备用屏（vim / less 等）：原样写入，不过着色器', enabled: true, type: 'alternate', expectHighlight: false },
    { name: '关着色、备用屏：原样写入', enabled: false, type: 'alternate', expectHighlight: false },
  ] as const)('$name', ({ enabled, type, expectHighlight }) => {
    vi.mocked(isHighlightEnabled).mockReturnValue(enabled)
    vi.mocked(highlightTerminalChunk).mockImplementation(chunk => `\u001b[31m${chunk}\u001b[0m`)
    const { term, write, deps, processOutput } = setup({ type }, {})

    createShellOutputHandler(deps)({ payload: 'ERROR boom' })

    if (expectHighlight) {
      expect(highlightTerminalChunk).toHaveBeenCalledWith('ERROR boom', undefined, term)
      expect(write.mock.calls[0][0]).toBe('\u001b[31mERROR boom\u001b[0m')
    } else {
      expect(highlightTerminalChunk).not.toHaveBeenCalled()
      expect(write.mock.calls[0][0]).toBe('ERROR boom')
    }
    // 写进终端的可能是着色后的文本；日志与命令追踪拿到的始终是原始载荷
    expect(deps.logSessionOutput).toHaveBeenCalledWith(KEY, 'ERROR boom')
    expect(processOutput).toHaveBeenCalledWith('ERROR boom', term)
  })

  it('备用屏上把写入前的光标行记为 -1，让未读计数跳过', () => {
    const { term, flush, deps } = setup({ type: 'alternate', baseY: 3, cursorY: 2 })
    createShellOutputHandler(deps)({ payload: 'text' })
    expect(noteSessionOutput).not.toHaveBeenCalled()
    flush()
    expect(noteSessionOutput).toHaveBeenCalledWith(KEY, term, undefined, -1)
  })
})

describe('createShellOutputHandler · { eof: true }', () => {
  it('只把扣在着色器里的半行补发进终端：不走写完回调、不记日志、不喂命令追踪', () => {
    vi.mocked(takeHeldTableText).mockReturnValue('CONTAINER ID   NAME   STATUS')
    const { term, write, flush, pendingCount, deps, processOutput } = setup({}, { command: 'should not be recorded', cwd: '/should/not' })

    createShellOutputHandler(deps)({ payload: { eof: true } })

    expect(takeHeldTableText).toHaveBeenCalledTimes(1)
    expect(takeHeldTableText).toHaveBeenCalledWith(term)
    // 补发是一次不带回调的裸 write
    expect(write.mock.calls).toEqual([['CONTAINER ID   NAME   STATUS']])
    flush()
    expect(pendingCount()).toBe(0)
    expect(deps.scheduleGhostRender).not.toHaveBeenCalled()
    expect(noteSessionOutput).not.toHaveBeenCalled()
    expect(deps.logSessionOutput).not.toHaveBeenCalled()
    expect(processOutput).not.toHaveBeenCalled()
    expect(deps.addCommand).not.toHaveBeenCalled()
    expect(deps.setCurrentPath).not.toHaveBeenCalled()
    expect(highlightTerminalChunk).not.toHaveBeenCalled()
    expect(isHighlightEnabled).not.toHaveBeenCalled()
  })

  it('没有扣着的半行就什么都不写', () => {
    const { term, write, deps } = setup()
    createShellOutputHandler(deps)({ payload: { eof: true } })
    expect(takeHeldTableText).toHaveBeenCalledWith(term)
    expect(write).not.toHaveBeenCalled()
  })
})

describe('createShellOutputHandler · 什么都不做的情形', () => {
  it.each([
    { name: '空字符串载荷', payload: '' },
    { name: '缺失的载荷', payload: undefined },
    { name: 'null 载荷', payload: null },
  ])('$name', ({ payload }) => {
    const { write, deps, processOutput } = setup({}, {})
    createShellOutputHandler(deps)({ payload: payload as ShellOutputPayload })
    expect(write).not.toHaveBeenCalled()
    expect(processOutput).not.toHaveBeenCalled()
    expect(deps.logSessionOutput).not.toHaveBeenCalled()
    expect(deps.scheduleGhostRender).not.toHaveBeenCalled()
    expect(takeHeldTableText).not.toHaveBeenCalled()
    expect(noteSessionOutput).not.toHaveBeenCalled()
  })

  it('没有终端实例时什么都不做（文本与 eof 载荷都一样）', () => {
    const { tracker, processOutput } = makeTracker()
    const deps = makeDeps({ commandTrackersRef: { current: { [KEY]: tracker } } })
    const handler = createShellOutputHandler(deps)
    handler({ payload: 'text' })
    handler({ payload: { eof: true } })

    expect(processOutput).not.toHaveBeenCalled()
    expect(deps.logSessionOutput).not.toHaveBeenCalled()
    expect(deps.scheduleGhostRender).not.toHaveBeenCalled()
    expect(deps.addCommand).not.toHaveBeenCalled()
    expect(deps.setCurrentPath).not.toHaveBeenCalled()
    expect(takeHeldTableText).not.toHaveBeenCalled()
    expect(noteSessionOutput).not.toHaveBeenCalled()
  })
})

describe('createShellOutputHandler · 命令追踪', () => {
  it('识别出一条命令时记入历史：addCommand(连接 id, 命令)', () => {
    const payload = 'done\x1b]133;D\x07'
    const { term, write, deps, processOutput } = setup({}, { command: 'kubectl get pods -A' })
    createShellOutputHandler(deps)({ payload })

    // 追踪器拿到的是原始载荷与终端
    expect(processOutput).toHaveBeenCalledWith(payload, term)
    expect(deps.addCommand).toHaveBeenCalledTimes(1)
    expect(deps.addCommand).toHaveBeenCalledWith('conn-1', 'kubectl get pods -A')
    expect(deps.setCurrentPath).not.toHaveBeenCalled()
    // 不影响写入
    expect(write.mock.calls[0][0]).toBe(payload)
  })

  it('shell 经 OSC 7 上报目录时更新当前路径：setCurrentPath(连接 id, 目录)', () => {
    const { deps } = setup({}, { cwd: '/srv/app' })
    createShellOutputHandler(deps)({ payload: '\x1b]7;file://host/srv/app\x07' })
    expect(deps.setCurrentPath).toHaveBeenCalledTimes(1)
    expect(deps.setCurrentPath).toHaveBeenCalledWith('conn-1', '/srv/app')
    expect(deps.addCommand).not.toHaveBeenCalled()
  })

  it('命令与目录同时识别到时各调各的；连接 id 取自会话 key 的下划线前一段', () => {
    const { term } = makeTerm()
    const { tracker, processOutput } = makeTracker({ command: 'cd /srv/app', cwd: '/srv/app' })
    const deps = makeDeps({ key: 'conn-42_sess-7', commandTrackersRef: { current: { 'conn-42_sess-7': tracker } } })
    deps.terminalInstances.current['conn-42_sess-7'] = term

    createShellOutputHandler(deps)({ payload: 'payload' })

    expect(processOutput).toHaveBeenCalledTimes(1)
    expect(deps.addCommand).toHaveBeenCalledTimes(1)
    expect(deps.addCommand).toHaveBeenCalledWith('conn-42', 'cd /srv/app')
    expect(deps.setCurrentPath).toHaveBeenCalledTimes(1)
    expect(deps.setCurrentPath).toHaveBeenCalledWith('conn-42', '/srv/app')
  })

  it('什么都没识别到时两个回调都不调，但终端照常写入', () => {
    const { flush, write, deps } = setup({}, {})
    createShellOutputHandler(deps)({ payload: 'plain output' })
    flush()
    expect(write).toHaveBeenCalledTimes(1)
    expect(deps.addCommand).not.toHaveBeenCalled()
    expect(deps.setCurrentPath).not.toHaveBeenCalled()
    expect(deps.scheduleGhostRender).toHaveBeenCalledTimes(1)
  })

  it('没有追踪器的会话只写终端、记日志，不调历史与路径', () => {
    const { flush, write, deps } = setup()
    createShellOutputHandler(deps)({ payload: 'plain output' })
    flush()
    expect(write).toHaveBeenCalledTimes(1)
    expect(deps.logSessionOutput).toHaveBeenCalledWith(KEY, 'plain output')
    expect(deps.scheduleGhostRender).toHaveBeenCalledTimes(1)
    expect(deps.addCommand).not.toHaveBeenCalled()
    expect(deps.setCurrentPath).not.toHaveBeenCalled()
  })
})

describe('listenShellOutput', () => {
  it('按 shellId 订阅 shell-output 事件，并把 listen 返回的取消函数原样交回', async () => {
    const unlisten = vi.fn()
    mockListen.mockResolvedValueOnce(unlisten)

    await expect(listenShellOutput('shell-9', makeDeps())).resolves.toBe(unlisten)

    expect(mockListen).toHaveBeenCalledTimes(1)
    const [event, handler] = mockListen.mock.calls[0] as unknown as [string, unknown]
    expect(event).toBe('shell-output-shell-9')
    expect(typeof handler).toBe('function')
  })

  it('注册的处理器就是 createShellOutputHandler 那套逻辑', async () => {
    const { write, deps } = setup()
    await listenShellOutput('shell-9', deps)
    const handler = (mockListen.mock.calls[0] as unknown as [string, (event: { payload: ShellOutputPayload }) => void])[1]

    handler({ payload: 'via listen' })
    expect(write.mock.calls.map(call => call[0])).toEqual(['via listen'])
    expect(deps.logSessionOutput).toHaveBeenCalledWith(KEY, 'via listen')

    // 空载荷照旧被忽略
    handler({ payload: '' })
    expect(write).toHaveBeenCalledTimes(1)
  })
})

describe('createShellOutputHandler · 输出冻结', () => {
  it('冻结期间不写终端、不跑追踪但日志照常记录；恢复后按顺序补写并补跑追踪', () => {
    const { term, write, flush, deps, processOutput } = setup({}, { command: 'ls -la' })
    const handler = createShellOutputHandler(deps)

    expect(toggleTerminalFreeze(KEY)).toBe(true)
    handler({ payload: 'a' })
    handler({ payload: 'b' })

    expect(write).not.toHaveBeenCalled()
    expect(processOutput).not.toHaveBeenCalled()
    expect(deps.logSessionOutput).toHaveBeenCalledTimes(2)
    expect(deps.logSessionOutput).toHaveBeenNthCalledWith(1, KEY, 'a')
    expect(deps.logSessionOutput).toHaveBeenNthCalledWith(2, KEY, 'b')

    expect(toggleTerminalFreeze(KEY)).toBe(false)
    // 恢复先补写第一块，等它解析完（flush）再补第二块
    expect(write).toHaveBeenCalledTimes(1)
    expect(write.mock.calls[0][0]).toBe('a')
    flush()
    expect(write.mock.calls[1][0]).toBe('b')
    expect(processOutput).toHaveBeenNthCalledWith(1, 'a', term)
    flush()
    expect(processOutput).toHaveBeenNthCalledWith(2, 'b', term)
    expect(deps.addCommand).toHaveBeenCalledWith('conn-1', 'ls -la')
  })

  it('冻结期间的 { eof: true } 也等恢复后再触发取半行补发', () => {
    const { term, write, deps } = setup()
    const handler = createShellOutputHandler(deps)
    toggleTerminalFreeze(KEY)
    vi.mocked(takeHeldTableText).mockReturnValue('held-tail')
    handler({ payload: { eof: true } })
    expect(write).not.toHaveBeenCalled()

    toggleTerminalFreeze(KEY)
    expect(write).toHaveBeenCalledWith('held-tail', expect.any(Function))
    void term
  })
})

describe('createShellOutputHandler · 输出过快自动暂停', () => {
  const bigChunk = (ch: string, size = AUTO_FREEZE_BYTES / 2 + 1024) => ch.repeat(size)

  it('短时间内超过阈值自动冻结：触发块进缓冲不写终端，后续块继续缓冲，日志照常记录', () => {
    const { write, flush, deps } = setup()
    const handler = createShellOutputHandler(deps)

    handler({ payload: bigChunk('a') })
    flush()
    expect(write).toHaveBeenCalledTimes(1)
    expect(useTerminalFreezeStore.getState().frozen[KEY]).toBeFalsy()

    // 第二块累计超过阈值：触发自动暂停，这一块不写终端而是进冻结缓冲
    handler({ payload: bigChunk('b') })
    expect(write).toHaveBeenCalledTimes(1)
    expect(useTerminalFreezeStore.getState().frozen[KEY]).toBe(true)
    expect(useTerminalFreezeStore.getState().auto[KEY]).toBe(true)
    expect(useTerminalFreezeStore.getState().pending[KEY]?.bytes).toBeGreaterThan(0)
    expect(deps.logSessionOutput).toHaveBeenCalledTimes(2)

    // 后续输出继续进缓冲、不写终端
    handler({ payload: 'later' })
    expect(write).toHaveBeenCalledTimes(1)
    const pending = useTerminalFreezeStore.getState().pending[KEY]
    expect(pending?.chunks).toBe(2)
    expect(pending?.bytes).toBe(bigChunk('b').length + 'later'.length)
  })

  it('手动恢复后按顺序补写自动暂停期间攒下的输出，并清掉自动标记', () => {
    const { write, flush, deps } = setup()
    const handler = createShellOutputHandler(deps)
    const b = bigChunk('b')

    handler({ payload: bigChunk('a') })
    flush()
    handler({ payload: b })
    handler({ payload: 'later' })
    expect(useTerminalFreezeStore.getState().auto[KEY]).toBe(true)

    expect(toggleTerminalFreeze(KEY)).toBe(false)
    expect(useTerminalFreezeStore.getState().frozen[KEY]).toBeFalsy()
    expect(useTerminalFreezeStore.getState().auto[KEY]).toBeFalsy()
    expect(write).toHaveBeenLastCalledWith(b, expect.any(Function))
    flush()
    expect(write).toHaveBeenLastCalledWith('later', expect.any(Function))
    expect(write).toHaveBeenCalledTimes(3)
  })

  it('手动冻结不会带上自动标记，正常小流量不会触发自动暂停', () => {
    const handler = createShellOutputHandler(setup().deps)
    for (let i = 0; i < 10; i++) handler({ payload: 'small line\r\n' })
    expect(useTerminalFreezeStore.getState().frozen[KEY]).toBeFalsy()

    expect(toggleTerminalFreeze(KEY)).toBe(true)
    expect(useTerminalFreezeStore.getState().auto[KEY]).toBeFalsy()
  })
})

describe('createShellOutputHandler · 解冻补写期间新输出排队', () => {
  it('新输出不会插在旧缓冲前面，等缓冲补写完按顺序写出', () => {
    const { write, flush, deps } = setup()
    const handler = createShellOutputHandler(deps)

    toggleTerminalFreeze(KEY)
    handler({ payload: 'old-1' })
    handler({ payload: 'old-2' })
    expect(write).not.toHaveBeenCalled()

    // 恢复：先写缓冲第一块，等它解析完
    expect(toggleTerminalFreeze(KEY)).toBe(false)
    expect(write.mock.calls.map(c => c[0])).toEqual(['old-1'])

    // 补写还没结束，新到的输出不能直接写，先排队并照常记日志
    handler({ payload: 'new-1' })
    expect(write.mock.calls.map(c => c[0])).toEqual(['old-1'])
    expect(deps.logSessionOutput).toHaveBeenLastCalledWith(KEY, 'new-1')

    flush()
    expect(write.mock.calls.map(c => c[0])).toEqual(['old-1', 'old-2'])
    flush()
    expect(write.mock.calls.map(c => c[0])).toEqual(['old-1', 'old-2', 'new-1'])
    flush()
    expect(deps.scheduleGhostRender).toHaveBeenCalledTimes(3)

    // 队列排空后恢复正常直写
    handler({ payload: 'after' })
    expect(write.mock.calls.map(c => c[0])).toEqual(['old-1', 'old-2', 'new-1', 'after'])
  })
})
