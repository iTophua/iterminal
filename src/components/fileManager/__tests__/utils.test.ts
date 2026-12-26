import { describe, expect, it } from 'vitest'
import {
  COMPRESS_SUFFIX,
  buildCompressFileName,
  stripCompressSuffix,
  isEditableEventTarget,
  resolveFileListShortcut,
} from '../utils'

describe('压缩文件名：后缀只展示/保留一次', () => {
  it('回填基础名时去掉末尾的 .tar.gz（大小写不敏感）', () => {
    expect(COMPRESS_SUFFIX).toBe('.tar.gz')
    expect(stripCompressSuffix('logs.tar.gz')).toBe('logs')
    expect(stripCompressSuffix('app.log.tar.gz')).toBe('app.log')
    expect(stripCompressSuffix('backup.TAR.GZ')).toBe('backup')
    expect(stripCompressSuffix('  logs.tar.gz  ')).toBe('logs')
    expect(stripCompressSuffix('README.md')).toBe('README.md')
    expect(stripCompressSuffix('archive.tar')).toBe('archive.tar')
    expect(stripCompressSuffix('logs.tar.gz.tar')).toBe('logs.tar.gz.tar')
    expect(stripCompressSuffix('.tar.gz')).toBe('')
    expect(stripCompressSuffix('')).toBe('')
    expect(stripCompressSuffix('   ')).toBe('')
  })

  it('最终输出名只保留一个 .tar.gz（用户自己写了后缀也不重复）', () => {
    expect(buildCompressFileName('logs')).toBe('logs.tar.gz')
    expect(buildCompressFileName('logs.tar.gz')).toBe('logs.tar.gz')
    expect(buildCompressFileName('logs.TAR.GZ')).toBe('logs.tar.gz')
    expect(buildCompressFileName('app.log')).toBe('app.log.tar.gz')
    expect(buildCompressFileName('app.log.tar.gz')).toBe('app.log.tar.gz')
    expect(buildCompressFileName('  改好的名字  ')).toBe('改好的名字.tar.gz')
    expect(buildCompressFileName('.tar.gz')).toBe('')
    expect(buildCompressFileName('')).toBe('')
    expect(buildCompressFileName('   ')).toBe('')
  })

  it('回填后原样放进输出名，与旧逻辑结果一致且无重复后缀', () => {
    for (const original of ['logs', 'app.log', 'backup.tar.gz', 'x.TAR.GZ']) {
      const prefilled = stripCompressSuffix(original)
      const output = buildCompressFileName(prefilled)
      expect(output.endsWith('.tar.gz')).toBe(true)
      expect(output.endsWith('.tar.gz.tar.gz')).toBe(false)
    }
  })
})

describe('文件列表键盘快捷键映射', () => {
  it('Enter 打开 / Delete 删除 / F2 重命名 / Escape 取消选择', () => {
    expect(resolveFileListShortcut('Enter', { isMac: false })).toBe('open')
    expect(resolveFileListShortcut('Delete', { isMac: false })).toBe('delete')
    expect(resolveFileListShortcut('F2', { isMac: false })).toBe('rename')
    expect(resolveFileListShortcut('Escape', { isMac: false })).toBe('clear-selection')
    expect(resolveFileListShortcut('a', { isMac: false })).toBeNull()
    expect(resolveFileListShortcut('ArrowDown', { isMac: false })).toBeNull()
  })

  it('Backspace 只在 mac 上等同删除', () => {
    expect(resolveFileListShortcut('Backspace', { isMac: true })).toBe('delete')
    expect(resolveFileListShortcut('Backspace', { isMac: false })).toBeNull()
  })

  it('焦点在输入框里或带修饰键时不抢快捷键', () => {
    expect(resolveFileListShortcut('Enter', { editable: true })).toBeNull()
    expect(resolveFileListShortcut('Delete', { hasModifier: true })).toBeNull()
    expect(resolveFileListShortcut('Backspace', { isMac: true, hasModifier: true })).toBeNull()
    expect(resolveFileListShortcut('F2', { editable: true })).toBeNull()
    expect(resolveFileListShortcut('Escape', { hasModifier: true })).toBeNull()
  })

  it('isEditableEventTarget 识别输入控件与 contentEditable', () => {
    const input = document.createElement('input')
    const textarea = document.createElement('textarea')
    const select = document.createElement('select')
    const div = document.createElement('div')
    expect(isEditableEventTarget(input)).toBe(true)
    expect(isEditableEventTarget(textarea)).toBe(true)
    expect(isEditableEventTarget(select)).toBe(true)
    expect(isEditableEventTarget(div)).toBe(false)
    Object.defineProperty(div, 'isContentEditable', { value: true, configurable: true })
    expect(isEditableEventTarget(div)).toBe(true)
    expect(isEditableEventTarget(null)).toBe(false)
  })
})
