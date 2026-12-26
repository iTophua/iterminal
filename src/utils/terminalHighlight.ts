/* eslint-disable no-control-regex -- 终端协议需要匹配控制字符（ESC/BEL/CR 等） */
import { colorizeDockerTables, createTableHighlightState, isDockerTableHighlightEnabled, takeHeldText, type ChunkPart, type TableHighlightState } from './dockerTableHighlight'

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

let cachedRules: HighlightRule[] | null = null
let compiledCache: CompiledRule[] | null = null

// 每次都读存储、不在模块里缓存（同 dockerTableHighlight 的开关）：免得热更新、独立终端窗口里各记各的
export function isHighlightEnabled(): boolean {
  try {
    const raw = localStorage.getItem(ENABLED_STORAGE_KEY)
    return raw === null ? true : raw === 'true'
  } catch {
    return true
  }
}

export function setHighlightEnabled(enabled: boolean): void {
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
 * 对终端输出文本应用高亮：
 * - 跳过所有 ANSI 转义序列，避免破坏终端颜色与光标控制
 * - 传了 owner（终端实例）时，先给 docker ps / docker compose ps 表格按状态上色（见 dockerTableHighlight）
 * - 每条关键字规则命中后包裹对应 ANSI 颜色并在末尾恢复默认样式；表格已上色的片段不再过规则
 */
// 单次超大块输出（如 cat 大文件 / 高频编译刷屏）跳过高亮，避免阻塞主线程
const MAX_HIGHLIGHT_CHUNK_LEN = 65536

// 每个终端一份表格着色状态（认表头要跨输出块记），终端销毁后随之回收
const tableStates = new WeakMap<object, TableHighlightState>()

export function highlightTerminalChunk(chunk: string, customRules?: HighlightRule[], owner?: object): string {
  if (!chunk || chunk.length > MAX_HIGHLIGHT_CHUNK_LEN) return chunk
  const rules = customRules ? getCompiledRules(customRules) : getActiveCompiledRules()
  let parts = splitChunk(chunk)
  let changed = false
  // 规则编辑弹窗里的预览只看关键字规则
  const active = !!owner && !customRules && isDockerTableHighlightEnabled()
  let state = owner ? tableStates.get(owner) : undefined
  if (!state && active) {
    state = createTableHighlightState()
    tableStates.set(owner, state)
  }
  if (state) {
    if (active) {
      const colored = colorizeDockerTables(parts, state)
      if (colored !== parts) {
        parts = colored
        changed = true
      }
    } else if (state.held) {
      // 开关关了：扣着的半行等不到上色的机会了，先补出去
      parts.unshift({ text: takeHeldText(state), isAnsi: false })
      changed = true
    }
  }
  if (applyRules(parts, rules)) changed = true
  return changed ? parts.map(p => p.text).join('') : chunk
}

/** 连接结束时把扣着的半行交出来：表格里被切开的行等不到下一块输出，得原样补发 */
export function takeHeldTableText(owner: object): string {
  const state = tableStates.get(owner)
  return state ? takeHeldText(state) : ''
}

/** 按 ANSI 序列切分：纯文本与控制码交替，控制码原样保留 */
function splitChunk(chunk: string): ChunkPart[] {
  const raw = chunk.split(ANSI_TOKEN_RE)
  return raw.map((text, i) => ({ text, isAnsi: i % 2 === 1 }))
}

/** 就地改写没被锁定的文本片段，返回有没有改动 */
function applyRules(parts: ChunkPart[], rules: CompiledRule[]): boolean {
  let changed = false
  for (const part of parts) {
    if (part.isAnsi || part.locked || !part.text) continue
    let text = part.text
    for (const { regex, prefix } of rules) {
      regex.lastIndex = 0
      if (regex.test(text)) {
        regex.lastIndex = 0
        text = text.replace(regex, (m) => `${prefix}${m}\x1b[0m`)
        changed = true
      }
    }
    part.text = text
  }
  return changed
}
