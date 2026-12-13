export type HighlightColor = 'red' | 'yellow' | 'green' | 'cyan' | 'blue' | 'magenta'

export interface HighlightRule {
  id: string
  name: string
  pattern: string
  color: HighlightColor
  bold: boolean
  enabled: boolean
  caseSensitive?: boolean
}

const RULES_STORAGE_KEY = 'iterminal_highlight_rules'
const ENABLED_STORAGE_KEY = 'iterminal_highlight_enabled'

export const HIGHLIGHT_COLOR_META: Record<HighlightColor, { label: string; hex: string; ansi: number }> = {
  red: { label: '红色', hex: '#ef4444', ansi: 31 },
  yellow: { label: '黄色', hex: '#eab308', ansi: 33 },
  green: { label: '绿色', hex: '#22c55e', ansi: 32 },
  cyan: { label: '青色', hex: '#06b6d4', ansi: 36 },
  blue: { label: '蓝色', hex: '#3b82f6', ansi: 34 },
  magenta: { label: '紫色', hex: '#a855f7', ansi: 35 },
}

export const DEFAULT_HIGHLIGHT_RULES: HighlightRule[] = [
  {
    id: 'hl-error',
    name: '错误 / 异常',
    pattern: '\\b(ERROR|FATAL|CRITICAL|EXCEPTION|FAILED|PANIC)\\b',
    color: 'red',
    bold: true,
    enabled: true,
  },
  {
    id: 'hl-warn',
    name: '警告',
    pattern: '\\b(WARN|WARNING|DEPRECATED)\\b',
    color: 'yellow',
    bold: true,
    enabled: true,
  },
  {
    id: 'hl-success',
    name: '成功 / 通过',
    pattern: '\\b(SUCCESS|SUCCEEDED|PASSED|OK|READY)\\b',
    color: 'green',
    bold: false,
    enabled: true,
  },
  {
    id: 'hl-info',
    name: '信息级别',
    pattern: '\\b(INFO|DEBUG|NOTICE)\\b',
    color: 'blue',
    bold: false,
    enabled: true,
  },
  {
    id: 'hl-ip',
    name: 'IPv4 地址',
    pattern: '\\b(?:\\d{1,3}\\.){3}\\d{1,3}\\b',
    color: 'cyan',
    bold: false,
    enabled: true,
  },
]

// 匹配 ANSI 转义序列（CSI / OSC / 单字符 ESC），替换时原样保留不破坏控制码
const ANSI_TOKEN_RE = /(\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_])/g

interface CompiledRule {
  regex: RegExp
  prefix: string
}

let cachedEnabled: boolean | null = null
let cachedRules: HighlightRule[] | null = null
let compiledCache: CompiledRule[] | null = null

export function isHighlightEnabled(): boolean {
  if (cachedEnabled !== null) return cachedEnabled
  try {
    const raw = localStorage.getItem(ENABLED_STORAGE_KEY)
    cachedEnabled = raw === null ? true : raw === 'true'
  } catch {
    cachedEnabled = true
  }
  return cachedEnabled
}

export function setHighlightEnabled(enabled: boolean): void {
  cachedEnabled = enabled
  try {
    localStorage.setItem(ENABLED_STORAGE_KEY, String(enabled))
  } catch {
    // ignore
  }
}

export function getHighlightRules(): HighlightRule[] {
  if (cachedRules !== null) return cachedRules
  try {
    const raw = localStorage.getItem(RULES_STORAGE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) {
        cachedRules = parsed
        return cachedRules
      }
    }
  } catch {
    // ignore
  }
  cachedRules = DEFAULT_HIGHLIGHT_RULES
  return cachedRules
}

export function saveHighlightRules(rules: HighlightRule[]): void {
  cachedRules = rules
  compiledCache = null
  try {
    localStorage.setItem(RULES_STORAGE_KEY, JSON.stringify(rules))
  } catch {
    // ignore
  }
}

export function resetHighlightRules(): HighlightRule[] {
  saveHighlightRules(DEFAULT_HIGHLIGHT_RULES)
  return DEFAULT_HIGHLIGHT_RULES
}

export function isValidRegexPattern(pattern: string): boolean {
  if (!pattern.trim()) return false
  try {
    new RegExp(pattern, 'g')
    return true
  } catch {
    return false
  }
}

function getCompiledRules(rules: HighlightRule[]): CompiledRule[] {
  const compiled: CompiledRule[] = []
  for (const rule of rules) {
    if (!rule.enabled || !rule.pattern.trim()) continue
    const meta = HIGHLIGHT_COLOR_META[rule.color]
    if (!meta) continue
    try {
      const flags = rule.caseSensitive ? 'g' : 'gi'
      const regex = new RegExp(rule.pattern, flags)
      const prefix = rule.bold ? `\x1b[1;${meta.ansi}m` : `\x1b[${meta.ansi}m`
      compiled.push({ regex, prefix })
    } catch {
      // 跳过非法正则
    }
  }
  return compiled
}

function getActiveCompiledRules(): CompiledRule[] {
  if (!compiledCache) {
    compiledCache = getCompiledRules(getHighlightRules())
  }
  return compiledCache
}

/**
 * 对终端输出文本应用关键字高亮：
 * - 跳过所有 ANSI 转义序列，避免破坏终端颜色与光标控制
 * - 每条规则命中后包裹对应 ANSI 颜色并在末尾恢复默认样式
 */
export function highlightTerminalChunk(chunk: string, customRules?: HighlightRule[]): string {
  if (!chunk) return chunk
  const rules = customRules ? getCompiledRules(customRules) : getActiveCompiledRules()
  if (rules.length === 0) return chunk

  // 按 ANSI 序列切分：偶数索引为纯文本，奇数索引为 ANSI 控制码（原样保留）
  const parts = chunk.split(ANSI_TOKEN_RE)
  let changed = false

  for (let i = 0; i < parts.length; i += 2) {
    let text = parts[i]
    if (!text) continue
    for (const { regex, prefix } of rules) {
      regex.lastIndex = 0
      if (regex.test(text)) {
        regex.lastIndex = 0
        text = text.replace(regex, (m) => `${prefix}${m}\x1b[0m`)
        changed = true
      }
    }
    parts[i] = text
  }

  return changed ? parts.join('') : chunk
}
