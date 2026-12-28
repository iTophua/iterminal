import type { AppTheme, TerminalThemeColors, ThemeName } from '../../types/theme'

interface AppThemeTerminalPair {
  dark: TerminalThemeColors
  light: TerminalThemeColors
}

/**
 * 终端配色跟随应用配色主题：每套应用主题配暗色、亮色两档终端 16 色。
 * 没有单独的终端主题设置——切应用主题、切明暗，终端一起换。
 */
const appThemeTerminalMap: Record<ThemeName, AppThemeTerminalPair> = {
  default: {
    dark: {
      foreground: '#d8e0e8', background: '#161b22', cursor: '#2fd39b',
      cursorAccent: '#161b22', selectionForeground: '#e6edf3',
      selectionBackground: 'rgba(47, 211, 155, 0.24)',
      black: '#3b4552', red: '#ff7b72', green: '#34d399', yellow: '#e3b341',
      blue: '#58a6ff', magenta: '#bc8cff', cyan: '#39c5cf', white: '#b1bac4',
      brightBlack: '#75808c', brightRed: '#ffa198', brightGreen: '#6ee7b7',
      brightYellow: '#f2cc60', brightBlue: '#79c0ff', brightMagenta: '#d2a8ff',
      brightCyan: '#56d4dd', brightWhite: '#f0f6fc',
    },
    light: {
      foreground: '#1f2328', background: '#ffffff', cursor: '#0d7550',
      cursorAccent: '#ffffff', selectionForeground: '#1f2328',
      selectionBackground: 'rgba(13, 117, 80, 0.16)',
      black: '#24292f', red: '#cf222e', green: '#0d7550', yellow: '#8a5a00',
      blue: '#0969da', magenta: '#8250df', cyan: '#1b7c83', white: '#6e7781',
      brightBlack: '#57606a', brightRed: '#a40e26', brightGreen: '#1a7f37',
      brightYellow: '#9a6700', brightBlue: '#0550ae', brightMagenta: '#6639ba',
      brightCyan: '#0c6f78', brightWhite: '#24292f',
    },
  },
  matrix: {
    dark: {
      foreground: '#00FF41', background: '#000000', cursor: '#00FF41',
      cursorAccent: '#000000', selectionForeground: '#000000',
      selectionBackground: 'rgba(0, 255, 65, 0.35)',
      black: '#000000', red: '#FF2020', green: '#00FF41', yellow: '#FFFF00',
      blue: '#0080FF', magenta: '#FF0080', cyan: '#00FFFF', white: '#C0FFC8',
      brightBlack: '#002200', brightRed: '#FF5555', brightGreen: '#55FF55',
      brightYellow: '#FFFF55', brightBlue: '#5599FF', brightMagenta: '#FF55AA',
      brightCyan: '#55FFFF', brightWhite: '#E0FFE0',
    },
    light: {
      foreground: '#002200', background: '#F0FFF0', cursor: '#00B32D',
      cursorAccent: '#F0FFF0', selectionForeground: '#002200',
      selectionBackground: 'rgba(0, 179, 45, 0.20)',
      black: '#001800', red: '#CC1111', green: '#008811', yellow: '#888800',
      blue: '#0055AA', magenta: '#AA0055', cyan: '#008888', white: '#555533',
      brightBlack: '#224422', brightRed: '#A80F0F', brightGreen: '#00701A',
      brightYellow: '#737300', brightBlue: '#004A99', brightMagenta: '#880033',
      brightCyan: '#007575', brightWhite: '#1A2A1A',
    },
  },
  tokyo: {
    dark: {
      foreground: '#C0CAF5', background: '#1A1B26', cursor: '#7AA2F7',
      cursorAccent: '#1A1B26', selectionForeground: '#C0CAF5',
      selectionBackground: 'rgba(122, 162, 247, 0.20)',
      black: '#15161E', red: '#F7768E', green: '#9ECE6A', yellow: '#E0AF68',
      blue: '#7AA2F7', magenta: '#BB9AF7', cyan: '#7DCFFF', white: '#A9B1D6',
      brightBlack: '#737aa2', brightRed: '#F7768E', brightGreen: '#9ECE6A',
      brightYellow: '#E0AF68', brightBlue: '#7AA2F7', brightMagenta: '#BB9AF7',
      brightCyan: '#7DCFFF', brightWhite: '#C0CAF5',
    },
    light: {
      foreground: '#1A1B35', background: '#FFFFFF', cursor: '#5365CC',
      cursorAccent: '#FFFFFF', selectionForeground: '#1A1B35',
      selectionBackground: 'rgba(83, 101, 204, 0.12)',
      black: '#1A1B35', red: '#C93A4E', green: '#4F7F2A', yellow: '#94620A',
      blue: '#5365CC', magenta: '#7E52BC', cyan: '#2A7599', white: '#555566',
      brightBlack: '#3A4060', brightRed: '#B02E42', brightGreen: '#43701F',
      brightYellow: '#82550A', brightBlue: '#3A4FB5', brightMagenta: '#6E42AD',
      brightCyan: '#1F6485', brightWhite: '#2A2B45',
    },
  },
  gruvbox: {
    dark: {
      foreground: '#EBDBB2', background: '#1D2021', cursor: '#FE8019',
      cursorAccent: '#1D2021', selectionForeground: '#EBDBB2',
      selectionBackground: 'rgba(254, 128, 25, 0.18)',
      black: '#1D2021', red: '#FB4934', green: '#B8BB26', yellow: '#FABD2F',
      blue: '#83A598', magenta: '#D3869B', cyan: '#8EC07C', white: '#D5C4A1',
      brightBlack: '#928374', brightRed: '#FB4934', brightGreen: '#B8BB26',
      brightYellow: '#FABD2F', brightBlue: '#83A598', brightMagenta: '#D3869B',
      brightCyan: '#8EC07C', brightWhite: '#EBDBB2',
    },
    light: {
      foreground: '#3C3836', background: '#FBF1C7', cursor: '#CC6A18',
      cursorAccent: '#FBF1C7', selectionForeground: '#3C3836',
      selectionBackground: 'rgba(204, 106, 24, 0.12)',
      black: '#3C3836', red: '#CC241D', green: '#66700D', yellow: '#96620E',
      blue: '#2F6E71', magenta: '#93455F', cyan: '#3F7A45', white: '#7C6F64',
      brightBlack: '#665C54', brightRed: '#A82018', brightGreen: '#555E0A',
      brightYellow: '#7E510A', brightBlue: '#275C5F', brightMagenta: '#803A52',
      brightCyan: '#35693B', brightWhite: '#3C3836',
    },
  },
  nord: {
    dark: {
      foreground: '#D8DEE9', background: '#2E3440', cursor: '#88C0D0',
      cursorAccent: '#2E3440', selectionForeground: '#D8DEE9',
      selectionBackground: 'rgba(136, 192, 208, 0.25)',
      black: '#3B4252', red: '#BF616A', green: '#A3BE8C', yellow: '#EBCB8B',
      blue: '#81A1C1', magenta: '#B48EAD', cyan: '#88C0D0', white: '#E5E9F0',
      brightBlack: '#7b88a1', brightRed: '#d38693', brightGreen: '#A3BE8C',
      brightYellow: '#EBCB8B', brightBlue: '#81A1C1', brightMagenta: '#B48EAD',
      brightCyan: '#8FBCBB', brightWhite: '#ECEFF4',
    },
    light: {
      foreground: '#2E3440', background: '#ECEFF4', cursor: '#5E81AC',
      cursorAccent: '#ECEFF4', selectionForeground: '#2E3440',
      selectionBackground: 'rgba(94, 129, 172, 0.20)',
      black: '#3B4252', red: '#9F3B46', green: '#5C7F3C', yellow: '#8A6A1F',
      blue: '#3F6C8F', magenta: '#7A4F78', cyan: '#2F6F7A', white: '#4C566A',
      brightBlack: '#4C566A', brightRed: '#8A2F39', brightGreen: '#4C6C30',
      brightYellow: '#755818', brightBlue: '#355C7B', brightMagenta: '#6A4268',
      brightCyan: '#285F68', brightWhite: '#2E3440',
    },
  },
  catppuccin: {
    dark: {
      foreground: '#CDD6F4', background: '#1E1E2E', cursor: '#CBA6F7',
      cursorAccent: '#1E1E2E', selectionForeground: '#CDD6F4',
      selectionBackground: 'rgba(203, 166, 247, 0.25)',
      black: '#181825', red: '#F38BA8', green: '#A6E3A1', yellow: '#F9E2AF',
      blue: '#89B4FA', magenta: '#F5C2E7', cyan: '#94E2D5', white: '#BAC2DE',
      brightBlack: '#6c6f85', brightRed: '#F38BA8', brightGreen: '#A6E3A1',
      brightYellow: '#F9E2AF', brightBlue: '#89B4FA', brightMagenta: '#F5C2E7',
      brightCyan: '#94E2D5', brightWhite: '#CDD6F4',
    },
    light: {
      foreground: '#4C4F69', background: '#EFF1F5', cursor: '#8839EF',
      cursorAccent: '#EFF1F5', selectionForeground: '#4C4F69',
      selectionBackground: 'rgba(136, 57, 239, 0.18)',
      black: '#5C5F77', red: '#D20F39', green: '#2E8020', yellow: '#A5650A',
      blue: '#1A5DD6', magenta: '#A83AA0', cyan: '#0E6F75', white: '#7C7F93',
      brightBlack: '#6C6F85', brightRed: '#B00D30', brightGreen: '#266E1A',
      brightYellow: '#8C5508', brightBlue: '#174FB8', brightMagenta: '#8D2F86',
      brightCyan: '#0B5D62', brightWhite: '#4C4F69',
    },
  },
  zen: {
    dark: {
      foreground: 'rgba(255, 255, 255, 0.92)',
      background: '#000000',
      cursor: '#9ca3af',
      cursorAccent: '#000000',
      selectionForeground: '#000000',
      selectionBackground: 'rgba(156, 163, 175, 0.30)',
      black: '#0a0a0a',
      red: '#f87171',
      green: '#34d399',
      yellow: '#fbbf24',
      blue: '#60a5fa',
      magenta: '#f472b6',
      cyan: '#22d3ee',
      white: 'rgba(255, 255, 255, 0.70)',
      brightBlack: '#5f6670',
      brightRed: '#fca5a5',
      brightGreen: '#6ee7b7',
      brightYellow: '#fcd34d',
      brightBlue: '#93c5fd',
      brightMagenta: '#fbcfe8',
      brightCyan: '#67e8f9',
      brightWhite: '#ffffff',
    },
    light: {
      foreground: 'rgba(17, 24, 39, 0.90)',
      background: '#ffffff',
      cursor: '#374151',
      cursorAccent: '#ffffff',
      selectionForeground: '#111827',
      selectionBackground: 'rgba(55, 65, 81, 0.25)',
      black: '#f2f2f4',
      red: '#dc2626',
      green: '#0d8f66',
      yellow: '#b26a05',
      blue: '#2470e8',
      magenta: '#cf3a86',
      cyan: '#0b8aa3',
      white: '#767d89',
      brightBlack: '#8a919c',
      brightRed: '#b91c1c',
      brightGreen: '#0a7453',
      brightYellow: '#925804',
      brightBlue: '#1d5cc4',
      brightMagenta: '#ab2d71',
      brightCyan: '#0e7082',
      brightWhite: '#111827',
    },
  },
}

export function getTerminalColorsForAppTheme(appThemeName: ThemeName, mode: AppTheme): TerminalThemeColors {
  const pair = appThemeTerminalMap[appThemeName] ?? appThemeTerminalMap.default
  return withExtendedPalette(pair[mode], mode === 'dark')
}

// ============================================================================
// 256 色扩展（16-255）：TUI 程序（vim / htop / bat / diff）输出 256 色时，
// 不再落到 xterm 自带的标准调色板，而是由主题自己的 16 色派生，跟着主题走
// ============================================================================

interface Rgb {
  r: number
  g: number
  b: number
  a: number
}

/** 解析 #rgb / #rrggbb / rgb() / rgba()；解析不了返回 null */
function parseRgb(color: string): Rgb | null {
  const text = color.trim()
  if (text.startsWith('#')) {
    const hex = text.length === 4
      ? text.slice(1).split('').map((c) => c + c).join('')
      : text.slice(1)
    if (!/^[0-9a-fA-F]{6}$/.test(hex)) return null
    return {
      r: parseInt(hex.slice(0, 2), 16),
      g: parseInt(hex.slice(2, 4), 16),
      b: parseInt(hex.slice(4, 6), 16),
      a: 1,
    }
  }
  const match = text.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)/)
  if (!match) return null
  return { r: Number(match[1]), g: Number(match[2]), b: Number(match[3]), a: match[4] === undefined ? 1 : Number(match[4]) }
}

/** rgb → hsl（h 0-360，s/l 0-1） */
function rgbToHsl({ r, g, b }: Rgb): [number, number, number] {
  const rn = r / 255
  const gn = g / 255
  const bn = b / 255
  const max = Math.max(rn, gn, bn)
  const min = Math.min(rn, gn, bn)
  const l = (max + min) / 2
  if (max === min) return [0, 0, l]
  const d = max - min
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
  let h: number
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0)
  else if (max === gn) h = (bn - rn) / d + 2
  else h = (rn - gn) / d + 4
  return [h * 60, s, l]
}

/** hsl → #rrggbb */
function hslToHex(h: number, s: number, l: number): string {
  const channel = (p: number, q: number, t: number): number => {
    let tt = t
    if (tt < 0) tt += 1
    if (tt > 1) tt -= 1
    if (tt < 1 / 6) return p + (q - p) * 6 * tt
    if (tt < 1 / 2) return q
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6
    return p
  }
  const toByte = (v: number) => Math.max(0, Math.min(255, Math.round(v * 255))).toString(16).padStart(2, '0')
  if (s === 0) {
    const v = toByte(l)
    return `#${v}${v}${v}`
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s
  const p = 2 * l - q
  const hn = (h % 360) / 360
  return `#${toByte(channel(p, q, hn + 1 / 3))}${toByte(channel(p, q, hn))}${toByte(channel(p, q, hn - 1 / 3))}`
}

/** 两色线性混合 */
function mixRgb(a: Rgb, b: Rgb, t: number): Rgb {
  return {
    r: Math.round(a.r + (b.r - a.r) * t),
    g: Math.round(a.g + (b.g - a.g) * t),
    b: Math.round(a.b + (b.b - a.b) * t),
    a: 1,
  }
}

function rgbToHex({ r, g, b }: Rgb): string {
  return '#' + [r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('')
}

const clamp01 = (v: number) => Math.max(0, Math.min(1, v))

/** 标准 6×6×6 色立方每一档的取值 */
const CUBE_LEVELS = [0, 95, 135, 175, 215, 255] as const
/** 标准色立方里带色相的颜色，HSL 明度的大致区间（用来把明度重映射到主题的可读区间） */
const CUBE_L_MIN = 0.186
const CUBE_L_MAX = 0.922

/**
 * 由主题 16 色派生 16-255 号色（xterm 的 extendedAnsi，240 个）。
 * - 232-255：24 级灰阶，从主题背景到前景线性插值（暗色主题暗→亮，亮色主题反向）
 * - 16-231：6×6×6 色立方。纯灰档走同样的灰阶；带色相的档把色相按主题 6 个彩色锚点重定位、
 *   饱和度按主题整体饱和度量调整、明度映射到该明暗模式下的可读区间，暗底不刺眼、亮底不发白
 */
export function buildExtendedAnsi(colors: TerminalThemeColors, isDark: boolean): string[] {
  const bgParsed = parseRgb(colors.background)
  const fgParsed = parseRgb(colors.foreground)
  if (!bgParsed || !fgParsed) return []
  const bg: Rgb = { ...bgParsed, a: 1 }
  // 前景带透明度（如 zen 的 rgba）时先叠到背景上，当不透明色用
  const fg: Rgb = {
    r: Math.round(fgParsed.r * fgParsed.a + bg.r * (1 - fgParsed.a)),
    g: Math.round(fgParsed.g * fgParsed.a + bg.g * (1 - fgParsed.a)),
    b: Math.round(fgParsed.b * fgParsed.a + bg.b * (1 - fgParsed.a)),
    a: 1,
  }
  const bgLum = rgbToHsl(bg)[2]
  const fgLum = rgbToHsl(fg)[2]
  const darkAnchor = bgLum <= fgLum ? bg : fg
  const lightAnchor = bgLum <= fgLum ? fg : bg

  // 主题 6 个彩色锚点的色相与平均饱和度（按 红黄绿青蓝品红 排列，对应标准色相 0/60/.../300）
  const anchorKeys = ['red', 'yellow', 'green', 'cyan', 'blue', 'magenta'] as const
  const anchorHues = anchorKeys.map((k) => rgbToHsl(parseRgb(colors[k]) ?? bg)[0])
  const avgSat = anchorKeys.reduce((sum, k) => {
    const parsed = parseRgb(colors[k])
    return sum + (parsed ? rgbToHsl(parsed)[1] : 0)
  }, 0) / anchorKeys.length
  const satScale = clamp01(avgSat * 0.8)
  // 可读明度区间：暗色主题抬一点暗端、压住亮端；亮色主题整体压深（白底上才看得清）
  const lMin = isDark ? 0.32 : 0.24
  const lMax = isDark ? 0.80 : 0.68

  const mapHue = (hue: number): number => {
    const seg = Math.floor(hue / 60) % 6
    const frac = (hue - seg * 60) / 60
    const h0 = anchorHues[seg]
    let h1 = anchorHues[(seg + 1) % 6]
    if (h1 < h0) h1 += 360
    let target = h0 + (h1 - h0) * frac
    if (target >= 360) target -= 360
    return target
  }

  const gray = (t: number) => mixRgb(darkAnchor, lightAnchor, clamp01(t))

  const out: string[] = []
  for (let i = 0; i < 216; i++) {
    const r = CUBE_LEVELS[Math.floor(i / 36)]
    const g = CUBE_LEVELS[Math.floor((i % 36) / 6)]
    const b = CUBE_LEVELS[i % 6]
    if (r === g && g === b) {
      out.push(rgbToHex(gray(r / 255)))
      continue
    }
    const [h, s, l] = rgbToHsl({ r, g, b, a: 1 })
    const lNorm = clamp01((l - CUBE_L_MIN) / (CUBE_L_MAX - CUBE_L_MIN))
    const s2 = clamp01(s * satScale)
    const l2 = lMin + lNorm * (lMax - lMin)
    out.push(hslToHex(mapHue(h), s2, l2))
  }
  for (let i = 0; i < 24; i++) {
    out.push(rgbToHex(gray(i / 23)))
  }
  return out
}

const extendedCache = new WeakMap<TerminalThemeColors, TerminalThemeColors>()

/**
 * 给一份终端主题配色补上 16-255 号色（extendedAnsi）。同一份配色对象缓存结果，
 * 各调用方（经典布局、驾驶舱、独立窗口）拿到的都是带扩展色的同一份引用
 */
export function withExtendedPalette(colors: TerminalThemeColors, isDark: boolean): TerminalThemeColors {
  const cached = extendedCache.get(colors)
  if (cached) return cached
  const extended = { ...colors, extendedAnsi: buildExtendedAnsi(colors, isDark) }
  extendedCache.set(colors, extended)
  return extended
}
