import { describe, expect, it } from 'vitest'
import {
  DEFAULT_HIGHLIGHT_RULES,
  highlightTerminalChunk,
  isValidRegexPattern,
} from '../terminalHighlight'

describe('terminalHighlight', () => {
  it('高亮 ERROR 与 WARN 关键字', () => {
    const out = highlightTerminalChunk('2026-12-13 ERROR disk full, WARN retry', DEFAULT_HIGHLIGHT_RULES)
    expect(out).toContain('\x1b[1;31mERROR\x1b[0m')
    expect(out).toContain('\x1b[1;33mWARN\x1b[0m')
  })

  it('高亮 IPv4 地址', () => {
    const out = highlightTerminalChunk('connected to 192.0.2.10:22', DEFAULT_HIGHLIGHT_RULES)
    expect(out).toContain('\x1b[36m192.0.2.10\x1b[0m')
  })

  it('不破坏已有的 ANSI 转义序列', () => {
    const raw = '\x1b[32mOK\x1b[0m \x1b]7;file://host/var/log\x07 plain ERROR'
    const out = highlightTerminalChunk(raw, DEFAULT_HIGHLIGHT_RULES)
    expect(out).toContain('\x1b]7;file://host/var/log\x07')
    expect(out).toContain('\x1b[1;31mERROR\x1b[0m')
  })

  it('校验正则表达式合法性', () => {
    expect(isValidRegexPattern('\\bERROR\\b')).toBe(true)
    expect(isValidRegexPattern('[unclosed')).toBe(false)
    expect(isValidRegexPattern('   ')).toBe(false)
  })
})
