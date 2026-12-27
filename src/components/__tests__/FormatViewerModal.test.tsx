import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import FormatViewerModal, { detectAndFormat, formatStructuredLog } from '../FormatViewerModal'
import { AI_SELECTION_MAX_CHARS, clipSelection } from '../../pages/terminal/terminalHelpers'

vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({ writeText: vi.fn() }))

describe('格式化查看：detectAndFormat', () => {
  it('整段合法 JSON 按两空格缩进格式化', () => {
    const { kind, formatted } = detectAndFormat('{"b":1,"a":[1,2]}')
    expect(kind).toBe('json')
    expect(formatted).toBe('{\n  "b": 1,\n  "a": [\n    1,\n    2\n  ]\n}')
  })

  it('日志行里内嵌的 JSON：保留前缀 / 后缀，只格式化花括号里的对象', () => {
    const { kind, formatted } = detectAndFormat('2026-12-10 INFO {"a":1,"b":{"c":2}} done')
    expect(kind).toBe('json')
    expect(formatted.startsWith('2026-12-10 INFO\n')).toBe(true)
    expect(formatted).toContain('"c": 2')
    expect(formatted.trimEnd().endsWith('done')).toBe(true)
  })

  it('纯文本原样返回，去掉首尾空白', () => {
    const { kind, formatted } = detectAndFormat('  just some text  ')
    expect(kind).toBe('plain')
    expect(formatted).toBe('just some text')
  })

  it('花括号够多但不是 JSON 的结构化日志走 bracket 缩进', () => {
    const { kind, formatted } = detectAndFormat("don't {a:{b:1}} don't {c:{d:2}}")
    expect(kind).toBe('structured')
    expect(formatted).toContain('\n')
    expect(formatted).toMatch(/\{\n {2}a:\{\n {4}b:1/)
  })
})

describe('formatStructuredLog', () => {
  it('英文撇号（don\'t）不会被当成单引号字符串，后面的花括号照常缩进', () => {
    const out = formatStructuredLog("don't {a:{b:1}}")
    expect(out).toBe("don't {\n  a:{\n    b:1\n  }\n}")
  })

  it('词边界上的单引号仍按字符串处理（Elixir / Erlang 的 \'atom\'）', () => {
    const out = formatStructuredLog("{'a':{b:1}}")
    expect(out).toBe("{\n  'a':{\n    b:1\n  }\n}")
  })

  it('空对象 / 空数组不展开', () => {
    expect(formatStructuredLog('{a:{},b:[]}')).toBe('{\n  a:{},\n  b:[]\n}')
  })
})

describe('FormatViewerModal · 交给 AI 分析', () => {
  // 400 行、每行 100 多个字符：既超过行数上限，也超过字符数上限
  const huge = Array.from({ length: 400 }, (_, i) => `log ${i} ${'x'.repeat(90)}`).join('\n')

  it('弹窗里展示全文，但交给 AI 的文本按选区上限截断', () => {
    const onSendToAi = vi.fn()
    const onClose = vi.fn()
    render(<FormatViewerModal visible rawText={huge} onClose={onClose} onSendToAi={onSendToAi} />)
    fireEvent.click(screen.getByRole('button', { name: /交给 AI 分析/ }))
    expect(onSendToAi).toHaveBeenCalledTimes(1)
    expect(onSendToAi).toHaveBeenCalledWith(clipSelection(huge))
    expect(String(onSendToAi.mock.calls[0][0]).length).toBeLessThanOrEqual(AI_SELECTION_MAX_CHARS)
    expect(onClose).toHaveBeenCalled()
  })

  it('没有提供 onSendToAi 时不显示这个按钮', () => {
    render(<FormatViewerModal visible rawText="{}" onClose={vi.fn()} />)
    expect(screen.queryByRole('button', { name: /交给 AI 分析/ })).toBeNull()
  })
})
