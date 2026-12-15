import type { ITerminalOptions } from '@xterm/xterm'
import type { TerminalFontWeight, TerminalSettings, TerminalSpacing } from '../stores/terminalStore'
import { terminalFontStack } from './terminalFont'

/** 字重设置 → xterm 的 fontWeight（CSS 字重值） */
export const FONT_WEIGHT_VALUE: Record<TerminalFontWeight, '300' | 'normal' | '500'> = {
  light: '300',
  normal: 'normal',
  medium: '500',
}

/** 字距设置 → 每个字符后面额外加的像素 */
export const LETTER_SPACING_PX: Record<TerminalSpacing, number> = {
  tight: -1,
  normal: 0,
  loose: 1,
}

// WCAG AA 对正文的要求
const MIN_CONTRAST_RATIO = 4.5
const SMOOTH_SCROLL_MS = 100

export type XtermDisplayOptions = Pick<
  ITerminalOptions,
  | 'fontFamily'
  | 'fontWeight'
  | 'letterSpacing'
  | 'cursorStyle'
  | 'cursorInactiveStyle'
  | 'drawBoldTextInBrightColors'
  | 'minimumContrastRatio'
  | 'rescaleOverlappingGlyphs'
  | 'smoothScrollDuration'
>

/**
 * 由终端设置决定的 xterm 显示选项。创建终端和设置变更时都从这里取，两处不会走样。
 * 字号、光标闪烁、回滚行数不在这里：它们随布局和焦点变化，由调用方单独设。
 */
export function xtermDisplayOptions(settings: TerminalSettings): XtermDisplayOptions {
  return {
    fontFamily: terminalFontStack(settings.fontFamily),
    fontWeight: FONT_WEIGHT_VALUE[settings.fontWeight],
    letterSpacing: LETTER_SPACING_PX[settings.letterSpacing],
    cursorStyle: settings.cursorStyle,
    cursorInactiveStyle: settings.cursorInactiveStyle,
    drawBoldTextInBrightColors: settings.boldAsBright,
    // 1 是 xterm 的「不处理」
    minimumContrastRatio: settings.minContrast ? MIN_CONTRAST_RATIO : 1,
    rescaleOverlappingGlyphs: settings.rescaleWideGlyphs,
    smoothScrollDuration: settings.smoothScroll ? SMOOTH_SCROLL_MS : 0,
  }
}
