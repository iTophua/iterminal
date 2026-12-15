import { describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_HIGHLIGHT_RULES,
  highlightTerminalChunk,
  isValidRegexPattern,
  mergeMissingDefaultRules,
} from '../terminalHighlight'

const httpErrRule = () => DEFAULT_HIGHLIGHT_RULES.find(r => r.id === 'hl-http-err')!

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

describe('HTTP 4xx/5xx 状态码高亮规则', () => {
  it('访问日志、status 字段、状态短语里的 4xx/5xx 都会高亮', () => {
    const rule = httpErrRule()
    expect(highlightTerminalChunk('GET /api HTTP/1.1" 404 123', [rule])).toContain('\x1b[1;33mHTTP/1.1" 404\x1b[0m')
    expect(highlightTerminalChunk('{"status": 500}', [rule])).toContain('\x1b[1;33mstatus": 500\x1b[0m')
    expect(highlightTerminalChunk('status=503 upstream busy', [rule])).toContain('\x1b[1;33mstatus=503\x1b[0m')
    expect(highlightTerminalChunk('upstream returned 404 Not Found', [rule])).toContain('\x1b[1;33m404 Not Found\x1b[0m')
  })

  it('普通文本里的裸数字不误标（500 行、500ms、端口 500）', () => {
    const rule = httpErrRule()
    for (const text of ['已输出 500 行', 'timeout after 500ms', 'connect port 500 ok', '共 404 条记录']) {
      expect(highlightTerminalChunk(text, [rule])).toBe(text)
    }
  })
})

describe('mergeMissingDefaultRules', () => {
  it('保留已保存的规则，补齐缺少的默认规则，且不产生重复 id', () => {
    const customError = { ...DEFAULT_HIGHLIGHT_RULES[0], pattern: 'CUSTOM' }
    const saved = [customError, DEFAULT_HIGHLIGHT_RULES[1]]
    const merged = mergeMissingDefaultRules(saved)
    expect(merged[0]).toBe(customError)
    expect(merged.some(r => r.id === 'hl-http-err')).toBe(true)
    expect(merged.some(r => r.id === 'hl-timestamp')).toBe(true)
    expect(new Set(merged.map(r => r.id)).size).toBe(merged.length)
  })

  it('规则已经齐全时原样返回（不新建数组）', () => {
    const all = [...DEFAULT_HIGHLIGHT_RULES]
    expect(mergeMissingDefaultRules(all)).toBe(all)
  })

  it('getHighlightRules 读到旧版保存的规则时会补上新增默认规则', async () => {
    vi.resetModules()
    localStorage.setItem(
      'iterminal_highlight_rules',
      JSON.stringify([{ ...DEFAULT_HIGHLIGHT_RULES[0], pattern: 'OLD' }]),
    )
    try {
      const fresh = await import('../terminalHighlight')
      const rules = fresh.getHighlightRules()
      expect(rules.find(r => r.id === 'hl-error')?.pattern).toBe('OLD')
      expect(rules.some(r => r.id === 'hl-http-err')).toBe(true)
    } finally {
      localStorage.removeItem('iterminal_highlight_rules')
      vi.resetModules()
    }
  })
})