export type HighlightColor = 'red' | 'yellow' | 'green' | 'cyan' | 'blue' | 'magenta' | 'gray'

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
  gray: { label: '灰色', hex: '#94a3b8', ansi: 90 },
}

export const DEFAULT_HIGHLIGHT_RULES: HighlightRule[] = [
  {
    id: 'hl-error',
    name: '错误 / 异常',
    pattern: '\\b(ERROR|FATAL|CRITICAL|EXCEPTION|FAILED|PANIC|CRASH|CRASHLOOPBACKOFF|IMAGEPULLBACKOFF|ERRIMAGEPULL|TIMEOUT|REFUSED|DENIED|ENOSPC|OOM|OOMKILLED|SEGFAULT|ABORTED|UNHEALTHY|EXITED|DEAD)\\b',
    color: 'red',
    bold: true,
    enabled: true,
  },
  {
    id: 'hl-warn',
    name: '警告',
    pattern: '\\b(WARN|WARNING|DEPRECATED|RETRY|RETRYING|RESTARTING|PENDING|TERMINATING|DEGRADED|INACTIVE)\\b',
    color: 'yellow',
    bold: true,
    enabled: true,
  },
  {
    id: 'hl-success',
    name: '成功 / 通过',
    pattern: '\\b(SUCCESS|SUCCEEDED|PASSED|OK|READY|ACTIVE|RUNNING|CONNECTED|HEALTHY|LISTENING)\\b',
    color: 'green',
    bold: false,
    enabled: true,
  },
  {
    id: 'hl-info',
    name: '信息级别',
    pattern: '\\b(INFO|DEBUG|NOTICE|TRACE)\\b',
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
  {
    id: 'hl-timestamp',
    name: '时间戳',
    pattern: '\\b\\d{4}-\\d{2}-\\d{2}[T ]\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?(?:Z|[+-]\\d{2}:?\\d{2})?\\b',
    color: 'gray',
    bold: false,
    enabled: true,
  },
  {
    id: 'hl-url',
    name: 'URL 链接',
    pattern: 'https?://[^\\s"\'<>\\)\\]}]+',
    color: 'cyan',
    bold: false,
    enabled: true,
  },
  {
    id: 'hl-http-err',
    name: 'HTTP 4xx/5xx 状态码',
    // 只认带 HTTP 语境的 4xx/5xx（访问日志的 `HTTP/1.1" 404`、`status=500`、`404 Not Found`），
    // 不再用裸数字，否则「500 行」「timeout 500ms」这类普通文本会被误标
    pattern: '(?:HTTP/\\d(?:\\.\\d)?["\']?\\s+(?:4\\d\\d|5\\d\\d)\\b|\\b(?:status|status_code|statusCode|http_code|httpCode)["\']?\\s*[=:]\\s*["\']?(?:4\\d\\d|5\\d\\d)\\b|\\b(?:4\\d\\d|5\\d\\d)\\s+(?:Bad Request|Unauthorized|Forbidden|Not Found|Request Timeout|Too Many Requests|Internal Server Error|Bad Gateway|Service Unavailable|Gateway Timeout)\\b)',
    color: 'yellow',
    bold: true,
    enabled: true,
  },
  {
    id: 'hl-path',
    name: 'Unix 文件路径（可选）',
    pattern: '(?<![\\w/:])/(?:[\\w.-]+/)+[\\w.-]+',
    color: 'magenta',
    bold: false,
    enabled: false,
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

/**
 * 把新增的默认规则补进已保存的规则列表（按 id 判断是否缺失，不动用户已有的规则）。
 * 用户在旧版本里改过任意一条规则后，localStorage 里存的是当时的整份列表；
 * 之后版本新增的默认规则（如时间戳、HTTP 状态码）要靠这个补上，否则老用户永远看不到。
 */
export function mergeMissingDefaultRules(rules: HighlightRule[]): HighlightRule[] {
  const existingIds = new Set(rules.map(r => r.id))
  const missing = DEFAULT_HIGHLIGHT_RULES.filter(r => !existingIds.has(r.id))
  return missing.length === 0 ? rules : [...rules, ...missing]
}

export function getHighlightRules(): HighlightRule[] {
  if (cachedRules !== null) return cachedRules
  try {
    const raw = localStorage.getItem(RULES_STORAGE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) {
        cachedRules = mergeMissingDefaultRules(parsed)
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
// 单次超大块输出（如 cat 大文件 / 高频编译刷屏）跳过正则高亮，避免阻塞主线程
const MAX_HIGHLIGHT_CHUNK_LEN = 65536

export function highlightTerminalChunk(chunk: string, customRules?: HighlightRule[]): string {
  if (!chunk || chunk.length > MAX_HIGHLIGHT_CHUNK_LEN) return chunk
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
