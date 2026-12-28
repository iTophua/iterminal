import { describe, it, expect, vi } from 'vitest'
import type { FitAddon } from '@xterm/addon-fit'
import {
  AI_OUTPUT_MAX_CHARS,
  AI_OUTPUT_MAX_LINES,
  activeSessionsKey,
  AI_SELECTION_MAX_CHARS,
  AI_SELECTION_MAX_LINES,
  captureCommandOutput,
  clipSelection,
  cursorBufferLine,
  fitQuietly,
  getGroupClass,
  noteCommandStart,
  paneLayoutKey,
  paneTreeKey,
  readBufferLine,
  readTerminalContext,
  snippetContextOf,
  terminalRowPlan,
  truncateChars,
  visibleSessionsKeyOf,
  type BufferReader,
} from '../terminalHelpers'
import type { ConnectedConnection, Session, SplitPane } from '../../../stores/terminalStore'

// ---------- 伪造 xterm 缓冲区 ----------

/** 用字符串数组伪造 xterm 缓冲区：getLine 越界返回 undefined、translateToString(trimRight) 去掉行尾空白，与真实实现一致 */
function makeBuffer(lines: string[], cursor: { baseY: number; cursorY: number } = { baseY: 0, cursorY: 0 }): BufferReader {
  const getLine = (line: number) => {
    const text = lines[line]
    if (text === undefined) return undefined
    return { translateToString: (trimRight?: boolean) => (trimRight ? text.replace(/\s+$/, '') : text) }
  }
  return {
    buffer: {
      active: {
        length: lines.length,
        baseY: cursor.baseY,
        cursorY: cursor.cursorY,
        getLine,
      },
    },
  }
}

// ---------- 分屏树 / 会话夹具 ----------

const session = (id: string, shellId = `sh-${id}`, connectionId = 'c1'): Session => ({ id, connectionId, shellId, title: id })

const leaf = (id: string, sessions: Session[] = []): SplitPane => ({ id, sessions, activeSessionId: sessions[0]?.id ?? null })

const group = (id: string, children: SplitPane[]): SplitPane => ({ id, sessions: [], activeSessionId: null, children })

const connected = (connectionId: string, rootPane: SplitPane): ConnectedConnection => ({
  connectionId,
  connection: { id: connectionId, name: connectionId, host: 'h', port: 22, username: 'u', group: '', tags: [], status: 'online' },
  rootPane,
})

describe('terminalHelpers · snippetContextOf', () => {
  it('片段里的 {{host}} / {{port}} / {{user}} / {{name}} 按连接展开，{{cursor}} 把片段切成前后两段', () => {
    const render = snippetContextOf({ host: '10.0.0.8', port: 2222, username: 'deploy', name: 'web-01' })
    expect(render('ssh -p {{port}} {{user}}@{{host}}')).toEqual({ before: 'ssh -p 2222 deploy@10.0.0.8', after: '' })
    expect(render('tail -f /var/log/{{name}}.log{{cursor}} | grep ERROR')).toEqual({
      before: 'tail -f /var/log/web-01.log',
      after: ' | grep ERROR',
    })
  })

  it('不认识的占位原样保留，$HOME 之类交给远端 shell 的变量不碰', () => {
    const render = snippetContextOf({ host: 'h', port: 22, username: 'u', name: 'n' })
    expect(render('echo {{unknown}} $HOME {{host}}')).toEqual({ before: 'echo {{unknown}} $HOME h', after: '' })
  })
})

describe('terminalHelpers · activeSessionsKey', () => {
  it('叶子 pane 返回活动会话 id；没有活动会话时是空串', () => {
    expect(activeSessionsKey(leaf('p1', [session('s1'), session('s2')]))).toBe('s1')
    expect(activeSessionsKey({ ...leaf('p1', [session('s1')]), activeSessionId: 's2' })).toBe('s2')
    expect(activeSessionsKey(leaf('p1'))).toBe('')
  })

  it('有子 pane 时按子树顺序用 | 连接，嵌套逐层展开', () => {
    const tree = group('root', [
      leaf('a', [session('s1')]),
      group('b', [leaf('c'), leaf('d', [session('s2'), session('s3')])]),
    ])
    expect(activeSessionsKey(tree)).toBe('s1||s2')
  })

  it('children 是空数组时按叶子处理', () => {
    expect(activeSessionsKey({ ...leaf('p1', [session('s1')]), children: [] })).toBe('s1')
  })
})

describe('terminalHelpers · readBufferLine / cursorBufferLine', () => {
  it('readBufferLine 返回去掉首尾空白的行文本', () => {
    const term = makeBuffer(['  $ ls -la  ', 'out'])
    expect(readBufferLine(term, 0)).toBe('$ ls -la')
    expect(readBufferLine(term, 1)).toBe('out')
  })

  it('readBufferLine 在行号越界或读取抛错时返回空串而不是抛出', () => {
    const term = makeBuffer(['a'])
    expect(readBufferLine(term, 5)).toBe('')
    expect(readBufferLine(term, -1)).toBe('')
    const disposed = {
      buffer: {
        active: {
          getLine: () => {
            throw new Error('terminal disposed')
          },
        },
      },
    }
    expect(readBufferLine(disposed, 0)).toBe('')
  })

  it('cursorBufferLine 是滚屏偏移加上屏幕内的光标行', () => {
    expect(cursorBufferLine({ baseY: 40, cursorY: 3 })).toBe(43)
    expect(cursorBufferLine({ baseY: 0, cursorY: 0 })).toBe(0)
  })
})

describe('terminalHelpers · noteCommandStart', () => {
  it('光标还停在命令行上时：命令就是光标所在行，输出从下一行开始', () => {
    const term = makeBuffer(['$ npm test', ''])
    expect(noteCommandStart(term, 0)).toEqual({ command: '$ npm test', outputStart: 1 })
  })

  it('光标已到命令行下一行的行首时：命令取上一行，输出从光标行开始', () => {
    const term = makeBuffer(['$', '$ npm test', ''])
    expect(noteCommandStart(term, 2)).toEqual({ command: '$ npm test', outputStart: 2 })
  })

  it('上一行也是空的时命令为空串，不抛错', () => {
    expect(noteCommandStart(makeBuffer(['', '']), 1)).toEqual({ command: '', outputStart: 1 })
  })
})

describe('terminalHelpers · captureCommandOutput', () => {
  it('取输出起始行到光标所在行的缓冲区内容，去掉首尾空行', () => {
    const term = makeBuffer(['$ ls', '', 'a.txt', 'b.txt', '', ''], { baseY: 0, cursorY: 3 })
    expect(captureCommandOutput(term, 1)).toBe('a.txt\nb.txt')
  })

  it('光标行号超过缓冲区末尾时按末尾截断；滚屏后按绝对行号读取', () => {
    expect(captureCommandOutput(makeBuffer(['$ ls', 'x', 'y'], { baseY: 0, cursorY: 10 }), 1)).toBe('x\ny')
    // baseY=2、cursorY=1 → 光标绝对行 3，读取第 2..3 行
    expect(captureCommandOutput(makeBuffer(['old', '$ ls', 'x', 'y', 'z'], { baseY: 2, cursorY: 1 }), 2)).toBe('x\ny')
  })

  it('没有输出时返回空串：全是空行，或光标在输出起始行之上', () => {
    expect(captureCommandOutput(makeBuffer(['$ ls', '', ''], { baseY: 0, cursorY: 2 }), 1)).toBe('')
    expect(captureCommandOutput(makeBuffer(['$ ls', 'x'], { baseY: 0, cursorY: 0 }), 1)).toBe('')
  })

  it('超过行数上限时只保留最后一段，并注明前面省略了多少行', () => {
    const lines = ['$ for i in $(seq 1 160); do echo line-$i; done', ...Array.from({ length: 160 }, (_, i) => `line-${i + 1}`)]
    const out = captureCommandOutput(makeBuffer(lines, { baseY: 0, cursorY: lines.length - 1 }), 1)
    const prefix = `…（前面省略 ${lines.length - 1 - AI_OUTPUT_MAX_LINES} 行）\n`
    expect(out.slice(0, prefix.length)).toBe(prefix)
    const body = out.slice(prefix.length).split('\n')
    expect(body).toHaveLength(AI_OUTPUT_MAX_LINES)
    expect(body[0]).toBe('line-11')
    expect(body[body.length - 1]).toBe('line-160')
  })

  it('不超过行数上限时不加省略提示', () => {
    const lines = Array.from({ length: AI_OUTPUT_MAX_LINES }, (_, i) => `line-${i + 1}`)
    const out = captureCommandOutput(makeBuffer(lines, { baseY: 0, cursorY: lines.length - 1 }), 0)
    expect(out.split('\n')).toHaveLength(AI_OUTPUT_MAX_LINES)
    expect(out).not.toContain('省略')
  })

  it('超过字符数上限时截断并注明', () => {
    const out = captureCommandOutput(makeBuffer(['$ cat big', 'x'.repeat(13000)], { baseY: 0, cursorY: 1 }), 1)
    expect(out).toBe(`${'x'.repeat(AI_OUTPUT_MAX_CHARS)}\n…（已截断）`)
  })

  it('截断点落在 emoji 中间时退一个字符，不留半个代理项', () => {
    const out = captureCommandOutput(
      makeBuffer(['$ cat big', `${'x'.repeat(AI_OUTPUT_MAX_CHARS - 1)}😀${'y'.repeat(50)}`], { baseY: 0, cursorY: 1 }),
      1,
    )
    expect(out.startsWith('x'.repeat(AI_OUTPUT_MAX_CHARS - 1))).toBe(true)
    expect(out.endsWith('\n…（已截断）')).toBe(true)
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(out)).toBe(false)
  })

  it('行数与字符数上限先后生效，两条提示都保留', () => {
    const lines = Array.from({ length: 160 }, (_, i) => `${String(i).padStart(4, '0')}-${'y'.repeat(100)}`)
    const out = captureCommandOutput(makeBuffer(lines, { baseY: 0, cursorY: 159 }), 0)
    expect(out.slice(0, '…（前面省略 10 行）\n'.length)).toBe('…（前面省略 10 行）\n')
    expect(out.slice(-'\n…（已截断）'.length)).toBe('\n…（已截断）')
    // 截断发生在拼接省略提示之后：总长 = 字符上限 + 截断提示
    expect(out).toHaveLength(AI_OUTPUT_MAX_CHARS + '\n…（已截断）'.length)
  })
})

describe('terminalHelpers · getGroupClass', () => {
  it.each([
    ['生产环境', 'group-accent-production'],
    ['开发环境', 'group-accent-development'],
    ['测试环境', 'group-accent-test'],
    ['自定义分组', 'group-accent-default'],
    ['', 'group-accent-default'],
  ])('「%s」→ %s', (group, expected) => {
    expect(getGroupClass(group)).toBe(expected)
  })
})

/**
 * 按 xterm DOM 渲染器的行为伪造 FitAddon：字符格宽度由「当前列数」反推（round(8.4 × 列数) / 列数），
 * fit() 只在提议的尺寸与当前不同时才 resize
 */
function makeFitAddon(startCols: number, availableWidth = 1196) {
  const cellWidthOf = (cols: number) => Math.round(8.4 * cols) / cols
  const state = { cols: startCols, resizes: [] as number[] }
  const propose = () => ({ cols: Math.max(2, Math.floor(availableWidth / cellWidthOf(state.cols))), rows: 44 })
  const addon = {
    proposeDimensions: vi.fn(propose),
    fit: vi.fn(() => {
      const dims = propose()
      if (dims.cols !== state.cols) {
        state.cols = dims.cols
        state.resizes.push(dims.cols)
      }
    }),
  }
  return { state, addon: addon as unknown as FitAddon }
}

describe('terminalHelpers · fitQuietly', () => {
  it('没有 addon 时什么都不做', () => {
    expect(() => fitQuietly(undefined)).not.toThrow()
  })

  it('fit() 抛错时静默；批量适配时一个失败不影响其余', () => {
    const ok1 = makeFitAddon(80)
    const bad = { fit: vi.fn(() => { throw new Error('terminal is not mounted') }) }
    const ok2 = makeFitAddon(80)
    const addons = [ok1.addon, bad, undefined, ok2.addon]
    expect(() => addons.forEach(a => fitQuietly(a as unknown as FitAddon | undefined))).not.toThrow()
    expect(bad.fit).toHaveBeenCalledTimes(1)
    expect(ok1.state.resizes).toEqual([142])
    expect(ok2.state.resizes).toEqual([142])
  })

  it('首次适配已经正确时只 resize 一次（之后的核对不改尺寸）', () => {
    const { state, addon } = makeFitAddon(80) // 80 列时反推的格宽 8.4，与实际一致
    fitQuietly(addon)
    expect(state.resizes).toEqual([142])
  })

  it('终端从 2 列放大：格宽被取整成 8.5，第一次算出 140 列，核对后纠正为 142 列', () => {
    const { state, addon } = makeFitAddon(2)
    fitQuietly(addon)
    expect(state.resizes).toEqual([140, 142])
  })

  it('终端从 6 列放大：格宽被取整成 8.33，第一次多算出 143 列，核对后纠正为 142 列', () => {
    const { state, addon } = makeFitAddon(6)
    fitQuietly(addon)
    expect(state.resizes).toEqual([143, 142])
  })

  it('提议一直是没出现过的尺寸时最多核对 3 轮就停，不会死循环', () => {
    let calls = 0
    const addon = {
      fit: vi.fn(),
      proposeDimensions: vi.fn(() => ({ cols: 100 + ++calls, rows: 44 })),
    }
    fitQuietly(addon as unknown as FitAddon)
    expect(addon.fit).toHaveBeenCalledTimes(4) // 首次 + 3 轮
    expect(addon.proposeDimensions).toHaveBeenCalledTimes(6)
  })

  it('提议回到出现过的尺寸（两个列数之间来回）时就停，不再反复 resize', () => {
    let calls = 0
    const addon = {
      fit: vi.fn(),
      proposeDimensions: vi.fn(() => ({ cols: ++calls % 2 ? 100 : 101, rows: 44 })),
    }
    fitQuietly(addon as unknown as FitAddon)
    expect(addon.fit).toHaveBeenCalledTimes(2) // 首次 + 1 轮；第二轮发现 100 又出现就停
    expect(addon.proposeDimensions).toHaveBeenCalledTimes(3)
  })

  it('真实映射下没有不动点的宽度（可用 832px：98 ↔ 99 来回）：在轮数上限内停下，结果与准确值至多差一列', () => {
    const { state, addon } = makeFitAddon(80, 832)
    fitQuietly(addon)
    expect(state.resizes.length).toBeLessThanOrEqual(3)
    expect([98, 99]).toContain(state.cols)
  })

  it('终端未挂载（提议不出尺寸）时不再核对，也不抛错', () => {
    const addon = { fit: vi.fn(), proposeDimensions: vi.fn(() => undefined) }
    expect(() => fitQuietly(addon as unknown as FitAddon)).not.toThrow()
    expect(addon.fit).toHaveBeenCalledTimes(1)
  })

  it('核对阶段抛错（容器在适配途中被卸载）时静默', () => {
    const addon = {
      fit: vi.fn(),
      proposeDimensions: vi.fn(() => { throw new Error('container removed') }),
    }
    expect(() => fitQuietly(addon as unknown as FitAddon)).not.toThrow()
    expect(addon.fit).toHaveBeenCalledTimes(1)
  })
})

describe('terminalHelpers · terminalRowPlan', () => {
  // 可用高度 = 父容器高 - 上下 padding；余量 = 可用高度 - 行数 × 行高；向上多算一行，超出的像素从顶部裁掉
  it('有余量时多算一行，clip 等于多出来的像素', () => {
    expect(terminalRowPlan(492, 28, 17)).toEqual({ rows: 29, clip: 1 }) // 29×17=493，超出 1
    expect(terminalRowPlan(500, 29, 17)).toEqual({ rows: 30, clip: 10 }) // 30×17=510，超出 10
  })

  it('刚好整除时不多行、不裁', () => {
    expect(terminalRowPlan(493, 29, 17)).toEqual({ rows: 29, clip: 0 })
  })

  it('小数行高的 clip 取整（CSS 位移像素对齐，避免亚像素文字模糊）', () => {
    // 余量 2，向上加一行后 29×17.5=507.5，超出 15.5 → 16
    expect(terminalRowPlan(492, 28, 17.5)).toEqual({ rows: 29, clip: 16 })
  })

  it('余量不到半个像素当作刚好整除', () => {
    expect(terminalRowPlan(490.4, 28, 17.5)).toEqual({ rows: 28, clip: 0 })
  })

  it('尺寸异常（余量为负 / 超出一行 / 非法值 / 行数为 0）时不动', () => {
    expect(terminalRowPlan(500, 30, 17)).toEqual({ rows: 30, clip: 0 }) // 行数比可用高度能放下的还多
    expect(terminalRowPlan(492, 28, 15)).toEqual({ rows: 28, clip: 0 }) // 余量 72 ≥ 一行，说明尺寸还没稳定
    expect(terminalRowPlan(500, 0, 17)).toEqual({ rows: 0, clip: 0 })
    expect(terminalRowPlan(500, 28, 0)).toEqual({ rows: 28, clip: 0 })
    expect(terminalRowPlan(Number.NaN, 28, 17)).toEqual({ rows: 28, clip: 0 })
  })
})

describe('terminalHelpers · paneTreeKey / paneLayoutKey', () => {
  it('paneTreeKey：叶子是 pane id，有子 pane 时只由 id 与嵌套关系决定', () => {
    expect(paneTreeKey(leaf('p1'))).toBe('p1')
    const tree = group('root', [leaf('p1'), group('p2', [leaf('p3'), leaf('p4')])])
    expect(paneTreeKey(tree)).toBe('root-[p1,p2-[p3,p4]]')
  })

  it('paneTreeKey 不含会话数；paneLayoutKey 的叶子带会话数', () => {
    const before = leaf('p1', [session('s1')])
    const after = leaf('p1', [session('s1'), session('s2')])
    expect(paneTreeKey(before)).toBe('p1')
    expect(paneTreeKey(before)).toBe(paneTreeKey(after))
    expect(paneLayoutKey(before)).toBe('p1-1')
    expect(paneLayoutKey(after)).toBe('p1-2')
  })

  it('paneLayoutKey：嵌套结构里每个叶子都带会话数', () => {
    const tree = group('root', [leaf('p1', [session('s1')]), group('p2', [leaf('p3', [session('s1'), session('s2'), session('s3')]), leaf('p4')])])
    expect(paneLayoutKey(tree)).toBe('root-[p1-1,p2-[p3-3,p4-0]]')
  })

  it('children 是空数组时两者都按叶子处理', () => {
    const pane = { ...leaf('p1', [session('s1')]), children: [] }
    expect(paneTreeKey(pane)).toBe('p1')
    expect(paneLayoutKey(pane)).toBe('p1-1')
  })
})

describe('terminalHelpers · visibleSessionsKeyOf', () => {
  it('按「连接_会话_shellId」拼出所有可见会话的签名，嵌套分屏按顺序展开', () => {
    const key = visibleSessionsKeyOf([
      connected('c1', leaf('p1', [session('s1', 'sh-a')])),
      connected('c2', group('root', [leaf('p2', [session('s2', 'sh-b', 'c2')]), leaf('p3', [session('s3', 'sh-c', 'c2')])])),
    ])
    expect(key).toBe('c1_s1_sh-a|c2_s2_sh-b|c2_s3_sh-c')
  })

  it('签名里的连接 id 取自会话对象自身的 connectionId 字段', () => {
    // 会话挂在 c2 的分屏树下、但自身 connectionId 仍是 c1：签名按会话自带的字段算
    expect(visibleSessionsKeyOf([connected('c2', leaf('p1', [session('s1', 'sh-a', 'c1')]))])).toBe('c1_s1_sh-a')
  })

  it('没有可见会话时是空串', () => {
    expect(visibleSessionsKeyOf([])).toBe('')
    expect(visibleSessionsKeyOf([connected('c1', leaf('p1'))])).toBe('')
  })

  it('shellId 还没拿到时以空串占位', () => {
    const pending = { ...session('s1'), shellId: undefined as unknown as string }
    expect(visibleSessionsKeyOf([connected('c1', leaf('p1', [pending]))])).toBe('c1_s1_')
  })
})

describe('terminalHelpers · clipSelection（交给 AI 的选区上限）', () => {
  const line = (i: number) => `line-${i} ${'x'.repeat(40)}`
  const LINES_NOTE = `…（选区共 400 行，已省略后面的 250 行）\n`
  const CHARS_NOTE = '\n…（选区过长，已截断）'
  /** 文本里没有落单的代理项（半个 emoji） */
  const wellFormed = (text: string) => !/(?:[\uD800-\uDBFF](?![\uDC00-\uDFFF]))|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text)

  it('不超过上限的选区原样保留', () => {
    const text = Array.from({ length: AI_SELECTION_MAX_LINES }, (_, i) => line(i)).join('\n')
    expect(clipSelection(text)).toBe(text)
  })

  it('恰好等于上限（150 行、12000 字符）时也原样保留', () => {
    const lines150 = Array.from({ length: AI_SELECTION_MAX_LINES }, () => 'l').join('\n')
    expect(clipSelection(lines150)).toBe(lines150)
    const chars12000 = 'z'.repeat(AI_SELECTION_MAX_CHARS)
    expect(clipSelection(chars12000)).toBe(chars12000)
  })

  it('超过行数上限时只保留开头一段，说明放在最前面，注明总共多少行、省略了多少行', () => {
    const text = Array.from({ length: 400 }, (_, i) => line(i)).join('\n')
    const out = clipSelection(text)
    expect(out.startsWith(LINES_NOTE)).toBe(true)
    expect(out.slice(LINES_NOTE.length)).toBe(text.split('\n').slice(0, AI_SELECTION_MAX_LINES).join('\n'))
  })

  it('没有换行但超长（一整行日志）时截到字符数上限并注明；说明计入上限，总长正好 12000', () => {
    const out = clipSelection('y'.repeat(AI_SELECTION_MAX_CHARS + 5000))
    expect(out.endsWith(CHARS_NOTE)).toBe(true)
    expect(out).toBe('y'.repeat(AI_SELECTION_MAX_CHARS - CHARS_NOTE.length) + CHARS_NOTE)
    expect(out.length).toBe(AI_SELECTION_MAX_CHARS)
  })

  it('两个上限先后生效时两条说明都保留：行数说明在最前，字符截断说明在最后', () => {
    const text = Array.from({ length: 400 }, (_, i) => `${String(i).padStart(3, '0')} ${'x'.repeat(110)}`).join('\n')
    const out = clipSelection(text)
    expect(out.startsWith(LINES_NOTE)).toBe(true)
    expect(out.endsWith(CHARS_NOTE)).toBe(true)
    expect(out.length).toBe(AI_SELECTION_MAX_CHARS)
    expect(out.slice(LINES_NOTE.length, LINES_NOTE.length + 4)).toBe('000 ')
  })

  it('截断点落在 emoji 中间时退一个字符，不会留下半个代理项', () => {
    // 截断位置（第 12000 - 说明长度 个字符）正好落在 😀 的高位代理项上
    const text = `${'a'.repeat(AI_SELECTION_MAX_CHARS - CHARS_NOTE.length - 1)}😀${'b'.repeat(300)}`
    const out = clipSelection(text)
    expect(wellFormed(out)).toBe(true)
    expect(out.endsWith(CHARS_NOTE)).toBe(true)
    expect(out.startsWith('a'.repeat(AI_SELECTION_MAX_CHARS - CHARS_NOTE.length - 1))).toBe(true)
    // emoji 完整落在保留范围内时原样保留
    const kept = `${'a'.repeat(100)}😀${'c'.repeat(AI_SELECTION_MAX_CHARS - 103)}`
    expect(clipSelection(kept)).toBe(kept)
  })

  it('Windows 选区的 \\r\\n 统一成 \\n', () => {
    expect(clipSelection('a\r\nb\r\n')).toBe('a\nb\n')
  })

  it('全是空白的选区返回空串，不会把截断说明当成内容', () => {
    expect(clipSelection('')).toBe('')
    expect(clipSelection('   \n\n\t ')).toBe('')
    expect(clipSelection('\r\n\r\n')).toBe('')
  })
})

describe('terminalHelpers · truncateChars', () => {
  it('截断位置是完整字符的边界时原样截取；ASCII 与多字节字符不受影响', () => {
    expect(truncateChars('abcdef', 3)).toBe('abc')
    expect(truncateChars('中文测试', 2)).toBe('中文')
    expect(truncateChars('short', 100)).toBe('short')
    expect(truncateChars('abc', 0)).toBe('')
  })

  it('截断位置落在代理对中间时退一个字符', () => {
    expect(truncateChars('ab😀cd', 3)).toBe('ab')
    expect(truncateChars('ab😀cd', 4)).toBe('ab😀')
  })
})

describe('terminalHelpers · readTerminalContext', () => {
  function makeContextTerm(lines: string[], selection?: string) {
    return {
      buffer: {
        active: {
          length: lines.length,
          getLine: (line: number) => {
            const text = lines[line]
            if (text === undefined) return undefined
            return { translateToString: (trimRight?: boolean) => (trimRight ? text.replace(/\s+$/, '') : text) }
          },
        },
      },
      getSelection: () => selection,
    }
  }

  it('没有选区时只带最近输出与当前目录', () => {
    expect(readTerminalContext(makeContextTerm(['$ ls', 'a.txt']), '/srv/app')).toEqual({
      recentOutput: '$ ls\na.txt',
      cwd: '/srv/app',
    })
  })

  it('有选区时原样带上 selection；只有空白的选区不算选区', () => {
    expect(readTerminalContext(makeContextTerm(['out'], '  ERROR timeout  '), '/')).toEqual({
      recentOutput: 'out',
      selection: '  ERROR timeout  ',
      cwd: '/',
    })
    const blank = readTerminalContext(makeContextTerm(['out'], '   '), '/')
    expect(blank).toEqual({ recentOutput: 'out', cwd: '/' })
    expect('selection' in blank).toBe(false)
  })

  it('只取最近 200 行', () => {
    const lines = Array.from({ length: 250 }, (_, i) => `line-${i}`)
    const ctx = readTerminalContext(makeContextTerm(lines), undefined)
    expect(Object.keys(ctx)).toEqual(['recentOutput'])
    const recent = ctx.recentOutput?.split('\n') ?? []
    expect(recent).toHaveLength(200)
    expect(recent[0]).toBe('line-50')
    expect(recent[199]).toBe('line-249')
  })

  it('输出加选区达到 8000 字符就不再附带 recentOutput，选区与目录照常', () => {
    const justUnder = 'a'.repeat(7999)
    expect(readTerminalContext(makeContextTerm([justUnder]), '/').recentOutput).toBe(justUnder)
    const atLimit = 'a'.repeat(8000)
    expect(readTerminalContext(makeContextTerm([atLimit]), '/')).toEqual({ cwd: '/' })
    // 输出 7000 + 选区 1000 = 8000：同样不带
    const selection = 'c'.repeat(1000)
    const ctx = readTerminalContext(makeContextTerm(['b'.repeat(7000)], selection), '/')
    expect(ctx).toEqual({ selection, cwd: '/' })
  })

  it('没有 cwd、或输出全是空白时省略对应字段；读不到的行按空串', () => {
    expect(readTerminalContext(makeContextTerm(['   ', '\t']), undefined)).toEqual({})
    expect(readTerminalContext(makeContextTerm(['out']), '')).toEqual({ recentOutput: 'out' })
    const sparse = makeContextTerm(['l0', 'l1', 'l2'])
    sparse.buffer.active.getLine = (line: number) => (line === 1 ? undefined : { translateToString: () => `l${line}` })
    expect(readTerminalContext(sparse, '/')).toEqual({ recentOutput: 'l0\n\nl2', cwd: '/' })
  })

  it('行内容原样保留行首缩进（不做 trim），与 readBufferLine 不同', () => {
    const lines = ['    indented', 'plain']
    const ctx = readTerminalContext(makeContextTerm(lines), undefined)
    expect(ctx.recentOutput).toBe('    indented\nplain')
    expect(readBufferLine(makeBuffer(lines), 0)).toBe('indented')
  })

  it('终端里的选区经 readTerminalContext 也会被截断，不会原样进入请求', () => {
    const huge = Array.from({ length: AI_SELECTION_MAX_LINES * 3 }, (_, i) => `log ${i} ${'x'.repeat(90)}`).join('\n')
    const ctx = readTerminalContext(makeContextTerm(['$ ls'], huge), '/')
    expect(ctx.selection).toBe(clipSelection(huge))
    expect(ctx.selection?.length).toBeLessThanOrEqual(AI_SELECTION_MAX_CHARS + 80)
    // 行数上限之后还被字符数上限截了一刀
    expect(ctx.selection?.endsWith('\n…（选区过长，已截断）')).toBe(true)
    // 截断后的选区仍然超过 8000 字符：不再附带最近输出
    expect(ctx.recentOutput).toBeUndefined()
  })
})
