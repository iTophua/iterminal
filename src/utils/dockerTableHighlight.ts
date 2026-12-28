/**
 * 命令输出语义着色（不再局限于 docker）：
 * - docker ps / docker compose ps 表格：STATUS 列按状态上色、容器名加粗
 * - kubectl get 表格：STATUS / READY / IP 列按状态上色、资源名加粗
 * - git status / systemctl status / npm、pnpm 日志：按行内语义着色
 *
 * 输出进 xterm 之前处理，完全在终端这一侧做，不改服务器上的任何东西；格式对不上就什么都不做。
 * 已上色的片段会锁住，不再过关键字规则，否则「Exited (0)」会被通用的 EXITED 规则标成红色。
 */

/** 输出块按 ANSI 序列切开后的片段：纯文本与控制码交替，控制码原样保留 */
export interface ChunkPart {
  text: string
  isAnsi: boolean
  /** 已经处理过的文本，后面的关键字规则不再改它 */
  locked?: boolean
}

type TableKind = 'docker' | 'compose' | 'kubectl'

interface HeaderSpec {
  kind: TableKind
  /** 列名按顺序；带 true 的列可以没有 */
  columns: [name: string, optional?: true][]
}

// docker ps / docker container ls：没有端口映射时没有 PORTS 列，--size 时末尾多一列 SIZE
const DOCKER_PS: HeaderSpec = {
  kind: 'docker',
  columns: [['CONTAINER ID'], ['IMAGE'], ['COMMAND'], ['CREATED'], ['STATUS'], ['PORTS', true], ['NAMES'], ['SIZE', true]],
}
// docker compose ps
const COMPOSE_PS: HeaderSpec = {
  kind: 'compose',
  columns: [['NAME'], ['IMAGE'], ['COMMAND'], ['SERVICE'], ['CREATED'], ['STATUS'], ['PORTS', true]],
}

export interface DockerTable {
  kind: TableKind
  /**
   * 列之间是制表符（--format 'table …' 的自定义表格），否则是空格对齐。
   * docker ps 接了管道也是空格对齐（Docker 27 实测），不是制表符。
   */
  tabular: boolean
  /** 每列在行里的起始位置；tabular 时是列号 */
  offsets: Record<string, number>
  order: string[]
}

export interface TableHighlightState {
  /** 上一块输出末尾没换行的半行（已经原样输出过），拼到下一块开头一起判断 */
  pending: string
  /**
   * 表格里被输出块切开的半行（还没输出）：扣到下一块拼成整行再上色，
   * 否则状态列正好落在前半行里的那些行永远上不了色。连接结束时由 takeHeldTableText 补发
   */
  held: string
  table: DockerTable | null
}

const SGR = {
  reset: '\x1b[0m',
  green: '\x1b[32m',
  red: '\x1b[1;31m',
  yellow: '\x1b[33m',
  yellowBold: '\x1b[1;33m',
  name: '\x1b[1;34m',
  cyan: '\x1b[36m',
  dim: '\x1b[2m',
} as const

const DOCKER_ENABLED_KEY = 'iterminal_highlight_docker_ps'

/**
 * 每次都读存储、不在模块里缓存：每个输出块读一次 localStorage 没什么开销，
 * 缓存却会让同时存在的两份模块（热更新、独立终端窗口）各记各的，开关明明开着、终端里却不生效
 */
export function isDockerTableHighlightEnabled(): boolean {
  try {
    const raw = localStorage.getItem(DOCKER_ENABLED_KEY)
    return raw === null ? true : raw === 'true'
  } catch {
    return true
  }
}

export function setDockerTableHighlightEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(DOCKER_ENABLED_KEY, String(enabled))
  } catch {
    // ignore
  }
}

export function createTableHighlightState(): TableHighlightState {
  return { pending: '', held: '', table: null }
}

/** 取走扣着的半行（连接结束时补发用） */
export function takeHeldText(state: TableHighlightState): string {
  const held = state.held
  state.held = ''
  return held
}

interface Atom {
  text: string
  at: number
}

function matchColumns(
  atoms: Atom[],
  spec: HeaderSpec,
  tabular: boolean,
): { offsets: Record<string, number>; order: string[] } | null {
  const offsets: Record<string, number> = {}
  const order: string[] = []
  let i = 0
  for (const [name, optional] of spec.columns) {
    const words = tabular ? [name] : name.split(' ')
    const ok = words.every((word, k) => atoms[i + k]?.text === word)
    if (!ok) {
      if (optional) continue
      return null
    }
    offsets[name] = tabular ? i : atoms[i].at
    order.push(name)
    i += words.length
  }
  return i === atoms.length ? { offsets, order } : null
}

/** 是 docker ps / docker compose ps 的表头就返回表格描述，否则 null */
export function parseTableHeader(line: string): DockerTable | null {
  if (!line.startsWith('CONTAINER ID') && !line.startsWith('NAME')) return null
  const tabular = line.includes('\t')
  const atoms: Atom[] = []
  if (tabular) {
    let at = 0
    for (const cell of line.split('\t')) {
      const text = cell.trim()
      if (text) atoms.push({ text, at })
      at += cell.length + 1
    }
  } else {
    for (const m of line.matchAll(/\S+/g)) atoms.push({ text: m[0], at: m.index ?? 0 })
  }
  for (const spec of [DOCKER_PS, COMPOSE_PS]) {
    const matched = matchColumns(atoms, spec, tabular)
    if (matched) return { kind: spec.kind, tabular, offsets: matched.offsets, order: matched.order }
  }
  if (!tabular) {
    const kubectl = parseKubectlTable(line)
    if (kubectl) return kubectl
  }
  return null
}

/**
 * kubectl get 系列表头：首列 NAME、含 AGE，且有 STATUS 或 READY 列。
 * 列数随资源类型变化（pods 有 STATUS，deploy 只有 READY/UP-TO-DATE/AVAILABLE），按表头自己给的位置定位。
 */
function parseKubectlTable(line: string): DockerTable | null {
  const atoms: Atom[] = []
  for (const m of line.matchAll(/\S+/g)) atoms.push({ text: m[0], at: m.index ?? 0 })
  if (atoms.length < 3 || atoms[0].text !== 'NAME') return null
  if (!atoms.some(a => a.text === 'AGE')) return null
  if (!atoms.some(a => a.text === 'STATUS' || a.text === 'READY')) return null
  const offsets: Record<string, number> = {}
  const order: string[] = []
  for (const a of atoms) {
    order.push(a.text)
    if (offsets[a.text] === undefined) offsets[a.text] = a.at
  }
  return { kind: 'kubectl', tabular: false, offsets, order }
}

/**
 * 容器状态 → SGR。用 xterm 的 16 色，跟着终端配色走。
 * 正常停止（退出码 0）用「变淡」而不是调色板里的灰色：暗色主题的亮黑往往和背景糊在一起。
 */
export function dockerStatusStyle(status: string): string | null {
  const m = /^(Up|Exited|Restarting|Paused|Created|Dead|Removal in progress|running|exited|restarting|paused|created|dead)\b([\s\S]*)$/i.exec(status)
  if (!m) return null
  const rest = m[2]
  // 括号内容不要求右括号：前面的列里有全角字符时状态列会偏一格，末尾的右括号可能被切掉
  switch (m[1].toLowerCase()) {
    case 'up':
    case 'running':
      if (/\(unhealthy\b/i.test(rest)) return SGR.red
      if (/\(health:\s*starting\b/i.test(rest) || /\(Paused\b/i.test(rest)) return SGR.yellow
      return SGR.green
    case 'exited': {
      const code = /\((-?\d+)/.exec(rest)
      return code && Number(code[1]) !== 0 ? SGR.red : SGR.dim
    }
    case 'restarting':
      return SGR.yellowBold
    case 'paused':
    case 'created':
    case 'removal in progress':
      return SGR.yellow
    case 'dead':
      return SGR.red
    default:
      return null
  }
}

/**
 * kubectl STATUS 列 / 节点状态 → SGR
 * 运行/完成/就绪绿色，过渡中黄色，失败红色
 */
export function kubectlStatusStyle(status: string): string | null {
  const s = status.trim()
  if (!s) return null
  if (/^Init:\d+\/\d+/.test(s)) return SGR.yellow
  if (/^Init:(Error|CrashLoopBackOff|ExitCode:\d+)/i.test(s)) return SGR.red
  const head = (/^[A-Za-z]+(?:\s[A-Za-z]+)?/.exec(s)?.[0] ?? '').toLowerCase()
  if (/^(running|completed|succeeded|bound|active|ready|available)\b/.test(head)) return SGR.green
  if (/^(pending|containercreating|podinitializing|terminating|unknown|schedulingdisabled|schedulinggated|containerstatusunknown|notready|warning)\b/.test(head)) {
    return head.startsWith('notready') ? SGR.red : SGR.yellow
  }
  if (/^(crashloopbackoff|error|imagepullbackoff|errimagepull|createcontainererror|createcontainerconfigerror|invalidimagename|oomkilled|evicted|failed|runcontainererror)/.test(head)) {
    return SGR.red
  }
  return null
}

const KUBECTL_FALLBACK_STATUS_RE = /(?:^|\s{2,}|\t)(Init:\d+\/\d+|Init:[A-Za-z]+(?:LoopBackOff)?|CrashLoopBackOff|ImagePullBackOff|ErrImagePull|ContainerCreating|PodInitializing|CreateContainerError|CreateContainerConfigError|RunContainerError|InvalidImageName|OOMKilled|Evicted|Terminating|Pending|Running|Completed|Succeeded|Failed|Error|Unknown|NotReady|Ready)(?=\s{2,}|\s*$)/

function parseKubectlRow(line: string, table: DockerTable): Span[] | null {
  const spans: Span[] = []
  const order = table.order
  const colEnd = (name: string): number => {
    const idx = order.indexOf(name)
    if (idx === -1) return line.length
    for (let i = idx + 1; i < order.length; i++) {
      const next = order[i]
      if (next && table.offsets[next] !== undefined) return table.offsets[next]
    }
    return line.length
  }
  const nameRange = trimRange(line, table.offsets.NAME ?? 0, colEnd('NAME'))
  if (nameRange.end <= nameRange.start) return null
  spans.push({ ...nameRange, sgr: SGR.name })

  const statusCol = table.offsets.STATUS
  if (statusCol !== undefined) {
    const range = trimRange(line, statusCol, colEnd('STATUS'))
    const sgr = range.end > range.start ? kubectlStatusStyle(line.slice(range.start, range.end)) : null
    if (sgr) {
      spans.push({ ...range, sgr })
    } else {
      const m = KUBECTL_FALLBACK_STATUS_RE.exec(line)
      if (m) {
        const start = m.index + m[0].length - m[1].length
        const fb = kubectlStatusStyle(m[1])
        if (fb) spans.push({ start, end: start + m[1].length, sgr: fb })
      }
    }
  }
  const readyCol = table.offsets.READY
  if (readyCol !== undefined) {
    const range = trimRange(line, readyCol, colEnd('READY'))
    const m = /^(\d+)\/(\d+)$/.exec(line.slice(range.start, range.end))
    if (m) {
      const ready = Number(m[1])
      const total = Number(m[2])
      const sgr = total > 0 && ready === total ? SGR.green : total === 0 ? SGR.dim : SGR.yellow
      spans.push({ ...range, sgr })
    }
  }
  const ipCol = table.offsets.IP
  if (ipCol !== undefined) {
    const range = trimRange(line, ipCol, colEnd('IP'))
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(line.slice(range.start, range.end))) {
      spans.push({ ...range, sgr: SGR.cyan })
    }
  }
  return spans.sort((a, b) => a.start - b.start)
}

/** 行内要上色的片段，左闭右开 */
interface Span {
  start: number
  end: number
  sgr: string
}

const DOCKER_ID_RE = /^[0-9a-f]{12,64}(?=\s{2,}|$)/
const COMPOSE_NAME_RE = /^[\w.-]+(?=\s{2,}|$)/
const SEPARATOR_RE = /^-{3,}$/
// 列位置对不上时用：状态词前面必须是行首 / 制表符 / 两个以上空格，后面同理
const STATUS_TOKEN_RE = /(^|\s{2}|\t)(Up\b[^\t]*?|Exited \(-?\d+\)?[^\t]*?|Restarting\b[^\t]*?|Removal in progress|Paused|Created|Dead|running|exited(?: \(-?\d+\)?)?|restarting|paused|created|dead)(?=\s{2,}|\t|$)/i

function nameColumn(kind: TableKind): string {
  return kind === 'docker' ? 'NAMES' : 'NAME'
}

const KUBECTL_NAME_RE = /^[A-Za-z0-9][\w./-]*(?=\s{2,})/
const KUBECTL_NAME_ONLY_RE = /^[A-Za-z0-9][\w./-]*$/

function isRowStart(line: string, table: DockerTable): boolean {
  if (table.kind === 'kubectl') return KUBECTL_NAME_RE.test(line)
  const first = table.tabular ? line.split('\t', 1)[0] : line
  return table.kind === 'docker' ? DOCKER_ID_RE.test(first) : COMPOSE_NAME_RE.test(first)
}

/**
 * 半行是不是这张表某一行的开头。
 * unknown = 太短还看不出来（比如输出块正好切在容器 ID 中间），这时不能据此结束表格。
 */
function rowStartVerdict(line: string, table: DockerTable): 'yes' | 'no' | 'unknown' {
  if (table.kind === 'kubectl') {
    if (KUBECTL_NAME_RE.test(line)) return 'yes'
    return KUBECTL_NAME_ONLY_RE.test(line) ? 'unknown' : 'no'
  }
  if (table.tabular) {
    const first = line.split('\t', 1)[0]
    if (table.kind === 'docker') return DOCKER_ID_RE.test(first) ? 'yes' : /^[0-9a-f]+$/.test(first) ? 'unknown' : 'no'
    return line.includes('\t') ? (COMPOSE_NAME_RE.test(first) ? 'yes' : 'no') : /^[A-Za-z0-9][\w.-]*$/.test(first) ? 'unknown' : 'no'
  }
  if (table.kind === 'docker') {
    // ID 之后可能已经带了一个空格（第二个空格还在下一块里）
    return DOCKER_ID_RE.test(line) ? 'yes' : /^[0-9a-f]{1,64} ?$/.test(line) ? 'unknown' : 'no'
  }
  return COMPOSE_NAME_RE.test(line) ? 'yes' : /^[\w.-]+$/.test(line) ? 'unknown' : 'no'
}

function trimRange(line: string, start: number, end: number): { start: number; end: number } {
  const from = Math.max(0, Math.min(start, line.length))
  const to = Math.max(from, Math.min(end, line.length))
  const text = line.slice(from, to)
  return {
    start: from + (text.length - text.trimStart().length),
    end: to - (text.length - text.trimEnd().length),
  }
}

function findStatusToken(line: string): Span | null {
  const m = STATUS_TOKEN_RE.exec(line)
  if (!m) return null
  const sgr = dockerStatusStyle(m[2])
  return sgr ? { start: m.index + m[1].length, end: m.index + m[1].length + m[2].length, sgr } : null
}

/** 解析表格的一行。返回 null 表示不是这张表的行（表格到此结束） */
function parseRow(line: string, table: DockerTable): Span[] | null {
  if (!isRowStart(line, table)) return null
  if (table.kind === 'kubectl') return parseKubectlRow(line, table)
  const spans: Span[] = []

  if (table.tabular) {
    let at = 0
    line.split('\t').forEach((cell, i) => {
      const start = at
      at += cell.length + 1
      const col = table.order[i]
      const sgr = !col
        ? null
        : col === 'STATUS'
          ? dockerStatusStyle(cell.trim())
          : col === nameColumn(table.kind) && cell.trim() ? SGR.name : null
      if (sgr) spans.push({ ...trimRange(line, start, start + cell.length), sgr })
    })
  } else {
    const statusStart = table.offsets.STATUS
    const next = table.order[table.order.indexOf('STATUS') + 1]
    const statusEnd = next ? table.offsets[next] : line.length
    const sgr = dockerStatusStyle(line.slice(statusStart, statusEnd).trim())
    if (sgr) {
      spans.push({ ...trimRange(line, statusStart, statusEnd), sgr })
    } else {
      // 列位置对不上（终端太窄时列宽被压缩过）：退回在整行里找状态词
      const found = findStatusToken(line)
      if (found) spans.push(found)
    }

    const nameCol = nameColumn(table.kind)
    const nameEnd = table.kind === 'docker' ? (table.offsets.SIZE ?? line.length) : table.offsets.IMAGE
    const name = trimRange(line, table.offsets[nameCol], nameEnd)
    if (name.end > name.start) spans.push({ ...name, sgr: SGR.name })
  }

  // compose 的行首是容器名，不像 docker ps 的 ID 那样一眼可辨：认不出状态词就不当是这张表的行
  if (table.kind === 'compose' && !spans.some(s => s.sgr !== SGR.name)) return null
  return spans.sort((a, b) => a.start - b.start)
}

function pushText(parts: ChunkPart[], line: string, from: number, to: number, lead: number, sgr: string | null): void {
  const start = Math.max(from, lead)
  if (start >= to) return
  if (sgr) parts.push({ text: sgr, isAnsi: true })
  parts.push({ text: line.slice(start, to), isAnsi: false, locked: !!sgr })
  if (sgr) parts.push({ text: SGR.reset, isAnsi: true })
}

/**
 * git status / systemctl status / npm、pnpm 日志：不用记块状态，整行按语义给几段上色。
 * 不是这些输出时返回空数组，什么都不改。
 */
export function semanticLineSpans(line: string): Span[] {
  const spans: Span[] = []

  // ── git status ──
  let m = /^On branch (\S+)/.exec(line)
  if (m) {
    spans.push({ start: m.index + 10, end: m.index + 10 + m[1].length, sgr: SGR.cyan })
    return spans
  }
  if (/^Your branch is up to date/.test(line)) {
    const at = line.indexOf('up to date')
    spans.push({ start: at, end: at + 'up to date'.length, sgr: SGR.green })
  } else if (/^Your branch is (ahead of|behind|diverged)/.test(line)) {
    const m2 = /^Your branch is (ahead of|behind|diverged)/.exec(line)!
    const at = m2.index + 15
    spans.push({ start: at, end: at + m2[1].length, sgr: SGR.yellow })
  }
  if (/^Changes to be committed:/.test(line)) spans.push({ start: 0, end: line.length, sgr: SGR.green })
  if (/^Changes not staged for commit:/.test(line)) spans.push({ start: 0, end: line.length, sgr: SGR.yellow })
  if (/^Untracked files:/.test(line)) spans.push({ start: 0, end: line.length, sgr: SGR.red })
  if (/^nothing to commit/.test(line) || /^no changes added to commit/.test(line)) spans.push({ start: 0, end: line.length, sgr: SGR.dim })
  m = /^(\s+)(modified|deleted|new file|renamed|copied|typechange):(\s+)/.exec(line)
  if (m) {
    const sgr = m[2] === 'deleted' ? SGR.red
      : m[2] === 'new file' ? SGR.green
        : m[2] === 'renamed' || m[2] === 'copied' ? SGR.cyan
          : SGR.yellow
    spans.push({ start: m[1].length, end: m[1].length + m[2].length, sgr })
  }

  // ── systemctl status ──
  m = /^(\s*Active:\s+)(active \(running\)|active \(exited\)|active \(waiting\)|inactive \(dead\)|failed|activating[^;]*|deactivating[^;]*|reloading[^;]*|maintenance[^;]*)/.exec(line)
  if (m) {
    const val = m[2]
    const sgr = /^active \(running\)/.test(val) ? SGR.green
      : /^failed/.test(val) ? SGR.red
        : /^inactive/.test(val) ? SGR.dim
          : SGR.yellow
    spans.push({ start: m[1].length, end: m[1].length + val.length, sgr })
  }
  m = /^(\s*Loaded:\s+)(loaded \([^)]*\)|not-found|masked|bad-setting|error)/.exec(line)
  if (m) {
    const val = m[2]
    const sgr = /^loaded/.test(val) ? SGR.green
      : val === 'masked' ? SGR.yellow
        : SGR.red
    spans.push({ start: m[1].length, end: m[1].length + val.length, sgr })
  }

  // ── npm / pnpm 日志 ──
  m = /^(\s*)(npm (?:ERR!|error)|npm (?:WARN|warn)|npm (?:notice|info))(?=\s|$)/.exec(line)
  if (m) {
    const sgr = /ERR!|error/.test(m[2]) ? SGR.red : /WARN|warn/.test(m[2]) ? SGR.yellowBold : SGR.cyan
    spans.push({ start: m[1].length, end: m[1].length + m[2].length, sgr })
  }
  const pnpmErr = /(^|\s)(ERR_PNPM_[A-Z0-9_]+)/.exec(line)
  if (pnpmErr) {
    const start = pnpmErr.index + pnpmErr[1].length
    spans.push({ start, end: start + pnpmErr[2].length, sgr: SGR.red })
  }
  m = /^(\s*)(added|removed|changed|audited)\s+\d+\s+packages?/.exec(line)
  if (m) {
    const sgr = m[2] === 'added' ? SGR.green : m[2] === 'audited' ? SGR.dim : SGR.yellow
    spans.push({ start: m[1].length, end: line.length, sgr })
  }
  if (/^(Packages: \+\d+ -\d+)/.test(line) || /^Progress: /.test(line)) {
    // pnpm 的“Packages: +1 -0”进度行：颜色交给前缀词，不整行乱标
    const prefix = /^(Packages:|Progress:)/.exec(line)!
    spans.push({ start: 0, end: prefix[1].length, sgr: SGR.cyan })
  }
  m = /^(Done in .+)$/.exec(line)
  if (m) spans.push({ start: 0, end: line.length, sgr: SGR.dim })

  if (spans.length > 0) return spans

  // ── 带时间戳的日志行（Docker / systemd / 应用日志）──
  // 只在「行首时间戳 + 后面跟着日志级别词」时动，普通输出原样不动
  const logs = logLineSpans(line)
  if (logs.length > 0) return logs

  return spans
}

/** 日志行首的时间戳：ISO 8601（含毫秒/时区）、syslog `Dec 28 10:00:00`；允许 docker compose 的 `web-1 | ` 前缀和行首空白 */
const LOG_TIME_RE = /^(\s*(?:[A-Za-z0-9_.-]+\s+\|\s*)?)(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})?|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}\s+\d{2}:\d{2}:\d{2})/

const LOG_LEVEL_WORD = '(?:TRACE|DEBUG|INFO|NOTICE|WARN|WARNING|ERROR|ERR|FATAL|CRITICAL|PANIC)'
const LOG_LEVEL_BRACKET_RE = new RegExp(`\\[(${LOG_LEVEL_WORD})\\]`, 'i')
// 裸级别词要求前后是空白 / 冒号 / 行尾：不把 URL、路径、主机名里的 INFO、ERROR 当成级别
const LOG_LEVEL_BARE_RE = new RegExp(`(?:^|\\s)(${LOG_LEVEL_WORD})(?=\\s|:|$)`)
const LOG_LEVEL_KV_RE = new RegExp(
  `(?:"(?:level|severity)"\\s*:\\s*"(${LOG_LEVEL_WORD})"|\\b(?:level|severity)=(${LOG_LEVEL_WORD})\\b)`,
  'i',
)

function logLevelSgr(word: string): string {
  const level = word.toLowerCase()
  if (level === 'warn' || level === 'warning') return SGR.yellowBold
  if (level === 'info' || level === 'notice') return SGR.cyan
  if (level === 'debug' || level === 'trace') return SGR.dim
  return SGR.red // error / err / fatal / critical / panic
}

/** 行首时间戳 + 日志级别词：时间戳压暗、级别词按级别上色；不匹配返回空数组 */
function logLineSpans(line: string): Span[] {
  const tm = LOG_TIME_RE.exec(line)
  if (!tm) return []
  const tsStart = tm[1].length
  const tsEnd = tm[0].length
  // 级别词通常紧跟时间戳（后面可能有 host/unit/容器前缀），只往后找一段，避免把正文里的 ERROR 当级别
  const rest = line.slice(tsEnd, tsEnd + 200)

  const candidates: { start: number; end: number; word: string }[] = []
  const bm = LOG_LEVEL_BRACKET_RE.exec(rest)
  if (bm) candidates.push({ start: bm.index + 1, end: bm.index + 1 + bm[1].length, word: bm[1] })
  const bare = LOG_LEVEL_BARE_RE.exec(rest)
  if (bare) {
    const wordStart = bare.index + bare[0].length - bare[1].length
    candidates.push({ start: wordStart, end: wordStart + bare[1].length, word: bare[1] })
  }
  const kv = LOG_LEVEL_KV_RE.exec(rest)
  if (kv) {
    const word = kv[1] ?? kv[2]
    const wordStart = kv.index + kv[0].lastIndexOf(word)
    candidates.push({ start: wordStart, end: wordStart + word.length, word })
  }
  if (candidates.length === 0) return []
  candidates.sort((a, b) => a.start - b.start)
  const levelStart = tsEnd + candidates[0].start
  const levelEnd = tsEnd + candidates[0].end
  const levelWord = candidates[0].word

  return [
    { start: tsStart, end: tsEnd, sgr: SGR.dim },
    { start: levelStart, end: levelEnd, sgr: logLevelSgr(levelWord) },
  ]
}

/** 按 spans 拼出 ChunkPart；lead 是行首已经输出过的字符数，这部分不再输出、也不上色 */
function buildParts(line: string, spans: Span[], lead: number): ChunkPart[] {
  const parts: ChunkPart[] = []
  let cursor = 0
  for (const { start, end, sgr } of spans) {
    if (start < cursor) continue
    pushText(parts, line, cursor, start, lead, null)
    pushText(parts, line, start, end, lead, sgr)
    cursor = end
  }
  pushText(parts, line, cursor, line.length, lead, null)
  return parts
}

/**
 * 处理一行（不含换行符）。lead 是行首已经输出过的字符数，这部分不再输出、也不上色。
 * complete 为 false 表示这是一块输出末尾的半行：只维护表格状态，不上色（着到一半、下一块才续上会断成两截）。
 */
function colorizeLine(line: string, lead: number, complete: boolean, state: TableHighlightState): ChunkPart[] {
  const plain: ChunkPart[] = [{ text: line.slice(lead), isAnsi: false }]
  const trimmed = line.trim()

  if (!complete) {
    if (!state.table) {
      state.table = parseTableHeader(line)
    } else if (!(trimmed === '' || SEPARATOR_RE.test(trimmed))) {
      // 行首就不是这张表的行，表格结束；太短还看不出来的（切在容器 ID 中间）、或续在上一块里的（lead > 0）先不下结论
      if (lead === 0 && rowStartVerdict(line, state.table) === 'no') state.table = null
    }
    return plain
  }

  if (!state.table) {
    state.table = parseTableHeader(line)
    if (!state.table) {
      const semantic = semanticLineSpans(line)
      return semantic.length ? buildParts(line, semantic, lead) : plain
    }
    return plain
  }
  if (trimmed === '') {
    state.table = null
    return plain
  }
  if (SEPARATOR_RE.test(trimmed)) return plain

  const spans = parseRow(line, state.table)
  if (!spans) {
    // 不是这张表的行：表格结束。也可能紧接着另一张表（docker ps; docker compose ps）
    state.table = parseTableHeader(line)
    if (!state.table) {
      const semantic = semanticLineSpans(line)
      return semantic.length ? buildParts(line, semantic, lead) : plain
    }
    return plain
  }

  return buildParts(line, spans, lead)
}

/** 半行最多记这么多：一行 docker ps 再宽也用不到，被切开时才拼得回完整的一行 */
const PENDING_MAX = 1024

// 语义高亮的行首标记：命中了才逐行拆，大段普通输出走快路径
const SEMANTIC_HINT_RE = /(?:^|\n)\s*(?:NAME\s|CONTAINER ID|On branch |Your branch is |Changes to be committed|Changes not staged|Untracked files|modified:|deleted:|new file:|renamed:|Active:\s|Loaded:\s|npm (?:ERR!|error|WARN|warn|notice|info)|ERR_PNPM_|added \d+ packages?|removed \d+ packages?|changed \d+ packages?|audited \d+ packages?|Packages: |Done in \d|(?:[A-Za-z0-9_.-]+\s+\|\s*)?(?:\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}))/

/** 这块文本里有没有可能藏着表头或语义行（它们只会出现在行首） */
function mayStartHeader(text: string): boolean {
  return SEMANTIC_HINT_RE.test(text)
}

function rememberPending(state: TableHighlightState, tail: string): void {
  // 裸 \r（后面没有 \n）是「回到行首」：zsh 关闭括号粘贴模式（\x1b[?2004l）后发的就是它，
  // docker 的输出紧跟着从行首开始。不归一的话表头那行一直以 \r 开头，表头永远认不出来
  const cr = tail.lastIndexOf('\r')
  state.pending = (cr === -1 ? tail : tail.slice(cr + 1)).slice(0, PENDING_MAX)
}

function colorizeText(text: string, state: TableHighlightState): ChunkPart[] {
  // 上一块扣下的半行拼回来，这半行还没输出过，所以行首就在手里
  const held = state.held
  state.held = ''
  text = held + text

  // 快速路径：没有进行中的表格、这块里也起不了表头，就不必逐行拆（大段输出走这里）
  if (!held && !state.table && !state.pending && !mayStartHeader(text)) {
    const nl = text.lastIndexOf('\n')
    rememberPending(state, nl === -1 ? text : text.slice(nl + 1))
    return [{ text, isAnsi: false }]
  }

  const work = state.pending + text
  let lead = state.pending.length
  state.pending = ''
  const out: ChunkPart[] = []
  let pos = 0
  while (pos < work.length) {
    const nl = work.indexOf('\n', pos)
    const end = nl === -1 ? work.length : nl + 1
    const piece = work.slice(pos, end)
    const terminator = /\r?\n$/.exec(piece)
    const body = terminator ? piece.slice(0, terminator.index) : piece

    if (!terminator) {
      // 块尾的半行。表格里的行被切开、行首又还在手里：先扣着不发，下一块到了拼成整行再上色
      if (state.table && lead === 0 && body.length <= PENDING_MAX && rowStartVerdict(body, state.table) !== 'no') {
        state.held = body
        break
      }
      out.push(...colorizeLine(body, lead, false, state))
      rememberPending(state, body)
      break
    }

    out.push(...colorizeLine(body, lead, true, state))
    // 上一块可能已经把换行符的前半（\r）输出过了，这里只输出剩下的部分
    const emitted = Math.max(0, lead - body.length)
    if (terminator[0].length > emitted) out.push({ text: terminator[0].slice(emitted), isAnsi: false })
    pos = end
    lead = 0
  }
  return out
}

/** 给输出块里的 docker 表格着色；没碰到表格、也没扣下东西就原样返回输入 */
export function colorizeDockerTables(parts: ChunkPart[], state: TableHighlightState): ChunkPart[] {
  let out: ChunkPart[] | null = null
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]
    if (part.isAnsi || !part.text) {
      out?.push(part)
      continue
    }
    const colored = colorizeText(part.text, state)
    const unchanged = colored.length === 1 && !colored[0].locked && colored[0].text === part.text
    if (!out) {
      if (unchanged) continue
      out = parts.slice(0, i)
    }
    out.push(...colored)
  }
  return out ?? parts
}
