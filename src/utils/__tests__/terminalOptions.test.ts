import { describe, it, expect } from 'vitest'
import { xtermDisplayOptions, FONT_WEIGHT_VALUE, LETTER_SPACING_PX } from '../terminalOptions'
import { DEFAULT_TERMINAL_SETTINGS, type TerminalSettings } from '../../stores/terminalStore'
import { BUNDLED_FONT_FAMILY } from '../terminalFont'

const base: TerminalSettings = { ...DEFAULT_TERMINAL_SETTINGS }

describe('xtermDisplayOptions', () => {
  it('默认值：自带字体、常规字重、标准字距、非活动光标细线、粗体不变亮色、不提亮对比度、不平滑滚动、缩放超宽字符', () => {
    expect(xtermDisplayOptions(base)).toEqual({
      fontFamily: expect.stringContaining(`"${BUNDLED_FONT_FAMILY}"`),
      fontWeight: 'normal',
      letterSpacing: 0,
      cursorStyle: 'block',
      cursorInactiveStyle: 'bar',
      drawBoldTextInBrightColors: false,
      minimumContrastRatio: 1,
      rescaleOverlappingGlyphs: true,
      smoothScrollDuration: 0,
    })
  })

  it('字重三档映射到 CSS 字重值', () => {
    expect(FONT_WEIGHT_VALUE).toEqual({ light: '300', normal: 'normal', medium: '500' })
    expect(xtermDisplayOptions({ ...base, fontWeight: 'light' }).fontWeight).toBe('300')
    expect(xtermDisplayOptions({ ...base, fontWeight: 'medium' }).fontWeight).toBe('500')
  })

  it('字距三档映射到像素值', () => {
    expect(LETTER_SPACING_PX).toEqual({ tight: -1, normal: 0, loose: 1 })
    expect(xtermDisplayOptions({ ...base, letterSpacing: 'tight' }).letterSpacing).toBe(-1)
    expect(xtermDisplayOptions({ ...base, letterSpacing: 'loose' }).letterSpacing).toBe(1)
  })

  it('四个开关各自独立切换', () => {
    const opts = xtermDisplayOptions({ ...base, boldAsBright: true, minContrast: true, smoothScroll: true, rescaleWideGlyphs: false })
    expect(opts.drawBoldTextInBrightColors).toBe(true)
    expect(opts.minimumContrastRatio).toBe(4.5)
    expect(opts.smoothScrollDuration).toBe(100)
    expect(opts.rescaleOverlappingGlyphs).toBe(false)
  })

  it('非活动光标三档原样传给 xterm', () => {
    expect(xtermDisplayOptions({ ...base, cursorInactiveStyle: 'outline' }).cursorInactiveStyle).toBe('outline')
    expect(xtermDisplayOptions({ ...base, cursorInactiveStyle: 'none' }).cursorInactiveStyle).toBe('none')
  })

  it('字体栈始终以所选字体开头，自带字体是第一个回落，中文落到各平台的黑体', () => {
    expect(xtermDisplayOptions({ ...base, fontFamily: 'Menlo' }).fontFamily).toBe(
      `"Menlo", "${BUNDLED_FONT_FAMILY}", Menlo, Monaco, "Courier New", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", monospace`,
    )
  })
})