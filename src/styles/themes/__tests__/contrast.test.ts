import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { contrastRatio, readableOn, themes } from '../app-themes'
import type { AppTheme, ThemeVariableSet } from '../../../types/theme'
import { COCKPIT_THEME_LIST, buildCockpitThemeDefinition, buildFollowCockpitVars } from '../cockpit-themes'

/**
 * 主题配色的可读性底线。阈值对应 WCAG AA：普通文字对背景 4.5:1；
 * 边框不属于文字，按「能看清输入框和卡片的边界」定为 2:1。
 * 改主题颜色时如果这里报错，说明该颜色在某个模式的某个背景上不够清楚。
 */
const TEXT = 4.5
const BORDER = 2
const MODES: AppTheme[] = ['light', 'dark']
const STATUSES = ['--color-success', '--color-error', '--color-warning', '--color-info'] as const
const TEXT_TOKENS = ['--color-text', '--color-text-secondary', '--color-text-tertiary', '--color-primary', ...STATUSES] as const
/** 会被画成实心底、上面压反色文字的 token */
const FILLS = ['--color-primary', ...STATUSES] as const
/** 文字可能落在的三层背景，取最差的那个 */
const surfaces = (v: ThemeVariableSet) => [v['--color-bg-base'], v['--color-bg-container'], v['--color-bg-elevated']]
const weakest = (fg: string, v: ThemeVariableSet) => Math.min(...surfaces(v).map((bg) => contrastRatio(fg, bg)))

describe.each(Object.values(themes))('主题 $name 的可读性', (theme) => {
  it.each(MODES)('%s 模式：各层文字、主色、状态色当文字用都够清楚', (mode) => {
    const v = theme.colors[mode]
    for (const token of TEXT_TOKENS) {
      expect(weakest(v[token], v), `${mode} ${token}=${v[token]}`).toBeGreaterThanOrEqual(TEXT)
    }
  })

  it.each(MODES)('%s 模式：文字层级之间拉得开（三级不能反超次级）', (mode) => {
    const v = theme.colors[mode]
    const secondary = weakest(v['--color-text-secondary'], v)
    const tertiary = weakest(v['--color-text-tertiary'], v)
    expect(tertiary).toBeLessThan(secondary)
    expect(tertiary).toBeGreaterThanOrEqual(TEXT)
  })

  it.each(MODES)('%s 模式：主色和状态色的实心底上，反色文字够清楚', (mode) => {
    const v = theme.colors[mode]
    const inverse = v['--color-text-inverse']
    expect(inverse).toBe(readableOn(v['--color-primary']))
    for (const token of FILLS) {
      expect(contrastRatio(inverse, v[token]), `${mode} ${token} 上压 ${inverse}`).toBeGreaterThanOrEqual(TEXT)
    }
  })

  it.each(MODES)('%s 模式：边框在三层背景上都看得见', (mode) => {
    const v = theme.colors[mode]
    expect(weakest(v['--color-border'], v)).toBeGreaterThanOrEqual(BORDER)
  })

  it.each(MODES)('%s 模式：最弱文字层（占位/空态/禁用图标）仍然看得见', (mode) => {
    const v = theme.colors[mode]
    expect(weakest(v['--color-text-quaternary'], v)).toBeGreaterThanOrEqual(2.5)
  })

  it.each(MODES)('%s 模式：antd 主色与 CSS 主色是同一个值', (mode) => {
    const v = theme.colors[mode]
    expect(theme.antdPrimary[mode].toLowerCase()).toBe(v['--color-primary'].toLowerCase())
  })
})

describe('驾驶舱主题', () => {
  const baseThemes = Object.values(themes)
  // 由主色派生、驾驶舱主题必须一并覆盖的 token
  const derived = [
    '--color-primary-hover',
    '--color-primary-active',
    '--color-text-inverse',
    '--color-text-link',
    '--state-hover-bg',
    '--state-active-bg',
    '--state-selected-bg',
    '--state-focus-shadow',
    '--shadow-glow',
    '--shadow-glow-strong',
  ] as const

  it.each(COCKPIT_THEME_LIST)('$name：换底层主题不会改变驾驶舱的主色及其派生色', (cockpit) => {
    const built = baseThemes.map((base) => buildCockpitThemeDefinition(cockpit, base))
    for (const token of derived) {
      const values = new Set(built.map((t) => t.colors.dark[token]))
      expect(values.size, `${token} 随底层主题变化：${[...values].join(' / ')}`).toBe(1)
    }
    expect(built[0].colors.dark['--color-primary']).toBe(cockpit.swatch)
    expect(built[0].antdPrimary).toEqual({ light: cockpit.swatch, dark: cockpit.swatch })
  })

  it.each(COCKPIT_THEME_LIST)('$name：强调色的实心底上反色文字够清楚，悬停底色来自强调色', (cockpit) => {
    const v = buildCockpitThemeDefinition(cockpit, baseThemes[0]).colors.dark
    expect(v['--color-text-inverse']).toBe(readableOn(cockpit.swatch))
    expect(contrastRatio(v['--color-text-inverse'], cockpit.swatch)).toBeGreaterThanOrEqual(TEXT)
    expect(contrastRatio(v['--color-primary'], v['--color-bg-container'])).toBeGreaterThanOrEqual(TEXT)
    expect(v['--state-hover-bg']).toContain(
      cockpit.swatch
        .slice(1)
        .match(/.{2}/g)!
        .map((h) => parseInt(h, 16))
        .join(', '),
    )
  })
})

describe('global.css 里的分组强调色', () => {
  const css = readFileSync(resolve(__dirname, '../../global.css'), 'utf-8')
  const valueOf = (group: string, mode: AppTheme) => {
    // 行首锚定，避免匹配到极简主题自己的覆盖（[data-color-theme='zen'][data-theme=…] .group-accent-*）
    const selector = mode === 'dark' ? `^\\[data-theme='dark'\\] ` : '^'
    const m = css.match(new RegExp(`${selector}\\.group-accent-${group}\\s*\\{\\s*--group-accent-color:\\s*([^;]+);`, 'm'))
    return m?.[1].trim()
  }

  it.each(['production', 'development', 'test'])('%s：当连接名文字用，在全部主题的背景上都够清楚', (group) => {
    for (const mode of MODES) {
      const color = valueOf(group, mode)
      expect(color, `${mode} 模式缺少 .group-accent-${group}`).toBeTruthy()
      for (const theme of Object.values(themes)) {
        expect(weakest(color!, theme.colors[mode]), `${theme.name} ${mode}`).toBeGreaterThanOrEqual(TEXT)
      }
    }
  })
})

describe('index.html 的回退值', () => {
  const html = readFileSync(resolve(__dirname, '../../../../index.html'), 'utf-8')
  const block = (open: string) => {
    const start = html.indexOf(open)
    expect(start, `index.html 里找不到 ${open}`).toBeGreaterThan(-1)
    return html.slice(start, html.indexOf('}', start))
  }
  const vars = (text: string) =>
    Object.fromEntries([...text.matchAll(/(--[a-z-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].replace(/\s+/g, '').toLowerCase()]))
  const fallback = {
    light: vars(block(`:root, [data-theme='light'] {`)),
    dark: vars(block(`[data-theme='dark'] {`)),
  }
  const compared = ['--color-primary', '--color-primary-hover', '--color-primary-active', '--color-text', '--color-text-secondary', '--color-text-tertiary', '--color-text-quaternary', '--color-border', ...STATUSES] as const

  it.each(MODES)('%s：与默认主题保持一致，避免注入前后颜色跳变', (mode) => {
    const v = themes.default.colors[mode]
    for (const token of compared) {
      expect(fallback[mode][token], `${mode} ${token}`).toBe(v[token].replace(/\s+/g, '').toLowerCase())
    }
  })
})

describe('驾驶舱跟随应用主题', () => {
  const CK_KEYS = [
    '--ck-bg', '--ck-canvas', '--ck-panel', '--ck-panel2', '--ck-card', '--ck-card2',
    '--ck-accent', '--ck-accent-dim', '--ck-accent-tint', '--ck-accent-tint2',
    '--ck-glow1', '--ck-glow2', '--ck-term-bg', '--ck-win-bg',
    '--ck-line', '--ck-line-soft', '--ck-t1', '--ck-t2', '--ck-t3',
    '--ck-danger', '--ck-danger-dim', '--ck-warn',
  ] as const

  it.each(Object.values(themes).flatMap((theme) => MODES.map((mode) => [theme.id, mode] as const)))(
    '%s %s：所有 --ck-* 变量都从应用主题派生出来且非空',
    (themeName, mode) => {
      const vars = buildFollowCockpitVars(themeName, mode)
      for (const key of CK_KEYS) {
        expect(vars[key], `${themeName} ${mode} ${key}`).toBeTruthy()
      }
      // 驾驶舱底色与终端背景都取应用主题，而不是写死的暗色
      expect(vars['--ck-bg']).toBe(themes[themeName].colors[mode]['--color-bg-base'])
      expect(vars['--ck-accent']).toBe(themes[themeName].colors[mode]['--color-primary'])
    },
  )

  it('亮色/暗色两套变量确实不同（明暗跟随应用）', () => {
    for (const theme of Object.values(themes)) {
      const light = buildFollowCockpitVars(theme.id, 'light')
      const dark = buildFollowCockpitVars(theme.id, 'dark')
      expect(light['--ck-panel']).not.toBe(dark['--ck-panel'])
      expect(light['--ck-t1']).not.toBe(dark['--ck-t1'])
    }
  })
})
