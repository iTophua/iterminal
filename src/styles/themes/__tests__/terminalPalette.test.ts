import { describe, it, expect } from 'vitest'
import { buildExtendedAnsi, getTerminalColorsForAppTheme } from '../terminal-themes'
import { COCKPIT_THEME_LIST } from '../cockpit-themes'
import type { AppTheme, ThemeName } from '../../../types/theme'

const THEMES: ThemeName[] = ['default', 'matrix', 'tokyo', 'gruvbox', 'nord', 'catppuccin', 'zen']
const MODES: AppTheme[] = ['light', 'dark']
const HEX = /^#[0-9a-f]{6}$/i

// WCAG 相对亮度，只用来核对灰阶方向
function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((s) => (s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

describe('终端 256 色扩展（16-255）', () => {
  it.each(THEMES.flatMap((theme) => MODES.map((mode) => [theme, mode] as const)))(
    '%s %s：补齐 240 个合法颜色，灰阶从背景过渡到前景',
    (theme, mode) => {
      const colors = getTerminalColorsForAppTheme(theme, mode)
      const ext = colors.extendedAnsi
      expect(ext).toHaveLength(240)
      expect(ext!.every((c) => HEX.test(c))).toBe(true)

      // 232-255 是 24 级灰阶：暗色主题由暗到亮，亮色主题由前景（深）到背景（浅）
      const ramp = ext!.slice(216)
      for (let i = 1; i < ramp.length; i++) {
        const prev = luminance(ramp[i - 1])
        const curr = luminance(ramp[i])
        expect(curr).toBeGreaterThanOrEqual(prev - 1e-9)
      }
      const bg = luminance(colors.background)
      const first = luminance(ramp[0])
      const last = luminance(ramp[ramp.length - 1])
      // 灰阶从「这套主题最深的一端」过渡到「最浅的一端」，背景落在两端之间
      expect(first).toBeLessThanOrEqual(bg + 0.01)
      expect(last).toBeGreaterThanOrEqual(bg - 0.01)
    },
  )

  it('同一主题/明暗重复取到的是同一份带扩展色的对象（缓存生效）', () => {
    const a = getTerminalColorsForAppTheme('default', 'dark')
    const b = getTerminalColorsForAppTheme('default', 'dark')
    expect(a).toBe(b)
    expect(a.extendedAnsi).toBeDefined()
  })

  it('驾驶舱主题的终端调色板同样带 240 个扩展色', () => {
    for (const cockpit of COCKPIT_THEME_LIST) {
      expect(cockpit.terminal.extendedAnsi).toHaveLength(240)
      expect(cockpit.terminal.extendedAnsi!.every((c) => HEX.test(c))).toBe(true)
    }
  })

  it('取不到合法颜色时返回空数组（不让 xterm 收到残缺调色板）', () => {
    const broken = { ...getTerminalColorsForAppTheme('default', 'dark'), background: 'not-a-color' }
    expect(buildExtendedAnsi(broken, true)).toEqual([])
  })
})
