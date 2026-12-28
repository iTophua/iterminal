import { describe, expect, it } from 'vitest'
import { sanitizeTerminalTitle } from '../terminalTitle'

describe('sanitizeTerminalTitle', () => {
  it('去掉控制字符、合并空白并截断到 120 字', () => {
    expect(sanitizeTerminalTitle('  admin@host:\x1b]0;\x07 ~/app \n')).toBe('admin@host: ]0; ~/app')
    expect(sanitizeTerminalTitle('\x00\x07\x1b')).toBe('')
    expect(sanitizeTerminalTitle('a'.repeat(200)).length).toBe(120)
  })
})
