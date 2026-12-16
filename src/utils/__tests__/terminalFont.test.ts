import { describe, it, expect } from 'vitest'
import {
  BUNDLED_FONT_FAMILY,
  terminalFontStack,
  withBundledFont,
  ensureBundledFontLoaded,
} from '../terminalFont'
import { DEFAULT_TERMINAL_SETTINGS, useTerminalStore } from '../../stores/terminalStore'

describe('terminalFont', () => {
  it('自带字体排在字体栈第一位，后面依次回落到系统等宽字体与中文黑体', () => {
    expect(terminalFontStack(BUNDLED_FONT_FAMILY)).toBe(
      `"${BUNDLED_FONT_FAMILY}", "${BUNDLED_FONT_FAMILY}", Menlo, Monaco, "Courier New", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", monospace`,
    )
  })

  it('选了别的字体时，所选字体在前、自带字体是第一个回落（本机没装也不会掉到 Courier）', () => {
    const stack = terminalFontStack('Cascadia Code')
    expect(stack.startsWith('"Cascadia Code", "JetBrains Mono", Menlo')).toBe(true)
  })

  it('带空格的字体名会被引号包住，不会被拆成两个字体', () => {
    expect(terminalFontStack('Source Code Pro')).toContain('"Source Code Pro"')
  })

  it('把自带字体并到列表最前，其余顺序不变', () => {
    expect(withBundledFont(['Menlo', 'Monaco'])).toEqual([BUNDLED_FONT_FAMILY, 'Menlo', 'Monaco'])
    expect(withBundledFont([])).toEqual([BUNDLED_FONT_FAMILY])
  })

  it('本机装了同名字体时只保留一个', () => {
    expect(withBundledFont(['jetbrains mono', 'Menlo', 'JetBrains Mono'])).toEqual([
      BUNDLED_FONT_FAMILY,
      'Menlo',
    ])
  })
})

describe('ensureBundledFontLoaded', () => {
  it('没有 FontFaceSet 的环境（jsdom）直接放行，不会抛错也不会卡住', async () => {
    await expect(ensureBundledFontLoaded()).resolves.toBeUndefined()
  })

  it('重复调用共用同一次加载', () => {
    expect(ensureBundledFontLoaded()).toBe(ensureBundledFontLoaded())
  })

  it('字体加载失败也放行，不把终端卡死', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const load = vi.fn().mockRejectedValue(new Error('boom'))
    Object.defineProperty(document, 'fonts', { configurable: true, value: { load } })
    try {
      vi.resetModules()
      const fresh = await import('../terminalFont')
      await expect(fresh.ensureBundledFontLoaded()).resolves.toBeUndefined()
      expect(load).toHaveBeenCalledTimes(2)
      expect(warn).toHaveBeenCalledTimes(1)
    } finally {
      warn.mockRestore()
      delete (document as { fonts?: unknown }).fonts
    }
  })

  it('加载迟迟不结束时，到时间就放行', async () => {
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    Object.defineProperty(document, 'fonts', { configurable: true, value: { load: () => new Promise(() => {}) } })
    try {
      vi.resetModules()
      const fresh = await import('../terminalFont')
      let released = false
      const ready = fresh.ensureBundledFontLoaded().then(() => { released = true })
      await vi.advanceTimersByTimeAsync(1999)
      expect(released).toBe(false)
      await vi.advanceTimersByTimeAsync(2)
      await ready
      expect(released).toBe(true)
      expect(warn).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
      warn.mockRestore()
      delete (document as { fonts?: unknown }).fonts
    }
  })
})

describe('内置字体接入设置', () => {
  it('新用户的默认字体就是自带字体', () => {
    expect(DEFAULT_TERMINAL_SETTINGS.fontFamily).toBe(BUNDLED_FONT_FAMILY)
  })

  it('字体列表的各个来源都带上自带字体', () => {
    useTerminalStore.getState().setAvailableFonts(['Menlo', 'Monaco'])
    expect(useTerminalStore.getState().availableFonts).toEqual([BUNDLED_FONT_FAMILY, 'Menlo', 'Monaco'])

    useTerminalStore.getState().setAvailableFonts([])
    expect(useTerminalStore.getState().availableFonts).toEqual([BUNDLED_FONT_FAMILY])
  })
})
