import { charWidth } from './ghostTextEngine'
import type { TerminalThemeColors } from '../types/theme'

/**
 * 命令行输入着色（zsh-syntax-highlighting 的效果，但不依赖远端）：
 * 复用 ghost text 引擎追踪到的当前命令行（提示符之后、光标之前的文本），
 * 用浮层把这段文字按 token 重新上色盖在终端上：
 *   命令名 → 主色；不认识命令 → 红色；--flag / -x → 青色；引号字符串 → 黄色；
 *   路径 → 下划线；| && ; 等操作符 → 变淡。
 */

export type CommandTokenKind = 'command' | 'unknown' | 'flag' | 'string' | 'path' | 'operator' | 'plain'

export interface CommandToken {
  text: string
  kind: CommandTokenKind
}

/** 常见命令：用来判断「看起来不像已知命令」才描红（配合命令历史里的命令名） */
export const BUILTIN_COMMANDS: ReadonlySet<string> = new Set([
  'ls', 'll', 'la', 'cd', 'pwd', 'echo', 'printf', 'cat', 'tac', 'head', 'tail', 'less', 'more', 'grep', 'egrep', 'fgrep',
  'rg', 'find', 'sed', 'awk', 'gawk', 'cut', 'sort', 'uniq', 'wc', 'tr', 'paste', 'join', 'split', 'tee', 'xargs',
  'diff', 'cmp', 'comm', 'patch', 'cp', 'mv', 'rm', 'ln', 'mkdir', 'rmdir', 'touch', 'chmod', 'chown', 'chgrp', 'stat',
  'file', 'readlink', 'realpath', 'basename', 'dirname', 'du', 'df', 'mount', 'umount', 'lsblk', 'blkid', 'free', 'top',
  'htop', 'btop', 'atop', 'ps', 'pgrep', 'pkill', 'kill', 'killall', 'nice', 'renice', 'jobs', 'bg', 'fg', 'nohup',
  'disown', 'wait', 'sleep', 'timeout', 'date', 'cal', 'uptime', 'uname', 'hostname', 'who', 'whoami', 'id', 'groups',
  'last', 'w', 'env', 'printenv', 'export', 'unset', 'set', 'alias', 'unalias', 'type', 'which', 'command', 'hash',
  'source', '.', 'eval', 'exec', 'exit', 'return', 'shift', 'test', '[', '[[', 'true', 'false', 'read', 'mapfile',
  'getopts', 'trap', 'umask', 'ulimit', 'time', 'history', 'fc', 'dirs', 'pushd', 'popd', 'clear', 'reset', 'tput',
  'stty', 'script', 'man', 'info', 'help', 'tar', 'gzip', 'gunzip', 'bzip2', 'xz', 'zstd', 'zip', 'unzip', '7z', 'curl',
  'wget', 'ssh', 'scp', 'sftp', 'rsync', 'telnet', 'nc', 'ncat', 'netstat', 'ss', 'ip', 'ifconfig', 'ping', 'ping6',
  'traceroute', 'tracepath', 'dig', 'nslookup', 'host', 'route', 'iptables', 'ip6tables', 'nft', 'firewall-cmd', 'ufw',
  'systemctl', 'service', 'journalctl', 'systemd-analyze', 'systemd-run', 'dmesg', 'watch', 'crontab', 'at', 'reboot',
  'shutdown', 'poweroff', 'halt', 'init', 'runlevel', 'chkconfig', 'docker', 'docker-compose', 'podman', 'kubectl',
  'k9s', 'helm', 'crictl', 'ctr', 'nerdctl', 'git', 'svn', 'hg', 'npm', 'yarn', 'pnpm', 'bun', 'npx', 'node', 'deno',
  'python', 'python3', 'pip', 'pip3', 'uv', 'poetry', 'virtualenv', 'go', 'gofmt', 'cargo', 'rustc', 'rustup', 'java',
  'javac', 'mvn', 'gradle', 'make', 'cmake', 'gcc', 'g++', 'clang', 'clang++', 'ld', 'gdb', 'lldb', 'strace', 'ltrace',
  'vim', 'vi', 'nvim', 'nano', 'emacs', 'pico', 'ed', 'code', 'subl', 'tmux', 'screen', 'byobu', 'minicom', 'jq', 'yq',
  'bc', 'dc', 'expr', 'seq', 'factor', 'openssl', 'gpg', 'md5sum', 'sha256sum', 'sha512sum', 'base64', 'xxd', 'od',
  'hexdump', 'strings', 'lsof', 'fuser', 'pidof', 'getent', 'nproc', 'lscpu', 'lsmem', 'dmidecode', 'lspci', 'lsusb',
  'fdisk', 'parted', 'mkfs', 'fsck', 'dd', 'sync', 'tree', 'zsh', 'bash', 'sh', 'fish', 'dash', 'ksh', 'open',
  'xdg-open', 'chattr', 'lsattr', 'getfacl', 'setfacl', 'useradd', 'userdel', 'usermod', 'groupadd', 'groupdel',
  'passwd', 'su', 'sudo', 'doas', 'visudo', 'ip', 'sar', 'iostat', 'vmstat', 'mpstat', 'pidstat', 'ab', 'wrk', 'hey',
  'socat', 'tcpdump', 'tshark', 'nmap', 'openssl', 'certbot', 'nginx', 'apachectl', 'redis-cli', 'mysql', 'psql',
  'mongosh', 'sqlite3', 'clickhouse-client', 'kafka-topics.sh', 'etcdctl', 'consul', 'vault',
])

/** 后面跟的仍是「命令名」的前缀命令（着色保持主色，不判未知） */
const COMMAND_PREFIXES = new Set(['sudo', 'doas', 'env', 'nohup', 'time', 'nice', 'ionice', 'command', 'exec', 'xargs', 'watch', 'strace', 'timeout'])

const OPERATOR_RE = /^(?:\|\||&&|[|;&()]|2>>|2>|&>>|&>|>>|>|<)/

/**
 * 把当前输入行切成带类型的 token（保留所有空白，拼回去必须等于原文）。
 * isKnownCommand 用来判定裸命令名是否认识；不认识且看起来是普通命令词 → unknown。
 */
export function tokenizeCommandLine(text: string, isKnownCommand?: (word: string) => boolean): CommandToken[] {
  const tokens: CommandToken[] = []
  const n = text.length
  let i = 0
  let expectCommand = true
  const push = (t: string, kind: CommandTokenKind) => { if (t) tokens.push({ text: t, kind }) }

  while (i < n) {
    const ch = text[i]
    if (/\s/.test(ch)) {
      let j = i + 1
      while (j < n && /\s/.test(text[j])) j++
      push(text.slice(i, j), 'plain')
      i = j
      continue
    }
    if (ch === "'" || ch === '"') {
      const quote = ch
      let j = i + 1
      while (j < n) {
        if (text[j] === '\\' && quote === '"' && j + 1 < n) { j += 2; continue }
        if (text[j] === quote) { j++; break }
        j++
      }
      push(text.slice(i, j), 'string')
      i = j
      // "cmd" 这种带引号的命令名也算消耗掉命令位
      expectCommand = false
      continue
    }
    const op = OPERATOR_RE.exec(text.slice(i))
    if (op) {
      const o = op[0]
      push(o, 'operator')
      i += o.length
      // 管道 / 逻辑连接 / 子 shell 后面接的是新命令
      if (o === '|' || o === '||' || o === '&&' || o === ';' || o === '&' || o === '(') expectCommand = true
      continue
    }
    let j = i
    while (j < n) {
      const c = text[j]
      if (/\s/.test(c) || c === '|' || c === '&' || c === ';' || c === '(' || c === ')' || c === '<' || c === '>' || c === "'" || c === '"') break
      if (c === '\\' && j + 1 < n) { j += 2; continue }
      j++
    }
    if (j === i) {
      push(ch, 'plain')
      i++
      continue
    }
    const word = text.slice(i, j)
    let kind: CommandTokenKind = 'plain'
    if (expectCommand && !word.startsWith('-')) {
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
        // VAR=val 前缀：继续等待真正的命令名
        kind = 'plain'
      } else if (COMMAND_PREFIXES.has(word)) {
        kind = 'command'
      } else {
        const pathLike = word.includes('/') || word.startsWith('.') || word.startsWith('~')
        if (isKnownCommand && !pathLike && /^[A-Za-z0-9_.+-]+$/.test(word) && !isKnownCommand(word)) {
          kind = 'unknown'
        } else {
          kind = 'command'
        }
        expectCommand = false
      }
    } else if (word.startsWith('-') && word.length > 1 && word !== '--') {
      kind = 'flag'
    } else if (
      word.startsWith('/') || word.startsWith('./') || word.startsWith('../') || word.startsWith('~/') ||
      (word.includes('/') && !word.includes('://') && !word.startsWith('-'))
    ) {
      kind = 'path'
    }
    push(word, kind)
    i = j
  }
  return tokens
}

export interface CommandLineColors {
  background: string
  foreground: string
  command: string
  unknown: string
  flag: string
  string: string
  path: string
  operator: string
}

/** 从终端调色板取颜色：命令=光标/主色、未知=red、flag=cyan、字符串=yellow、路径=前景+下划线 */
export function commandLineColors(themeColors: TerminalThemeColors): CommandLineColors {
  return {
    background: themeColors.background,
    foreground: themeColors.foreground,
    command: themeColors.cursor || themeColors.green,
    unknown: themeColors.red,
    flag: themeColors.cyan,
    string: themeColors.yellow,
    path: themeColors.foreground,
    operator: themeColors.brightBlack || themeColors.foreground,
  }
}

interface LineChar {
  ch: string
  kind: CommandTokenKind
  width: number
}

/** 按终端列宽把 token 折行：首行从 startCol 列开始，后续行从第 0 列开始 */
export function layoutCommandLine(tokens: CommandToken[], startCol: number, cols: number): LineChar[][] {
  const lines: LineChar[][] = []
  let line: LineChar[] = []
  let col = startCol
  for (const token of tokens) {
    for (const ch of token.text) {
      const w = charWidth(ch)
      if (w > 0 && col + w > cols && line.length > 0) {
        lines.push(line)
        line = []
        col = 0
      }
      line.push({ ch, kind: token.kind, width: w })
      col += w
    }
  }
  if (line.length > 0) lines.push(line)
  return lines
}

export interface PaintCommandLineOptions {
  text: string
  row: number
  col: number
  cellWidth: number
  cellHeight: number
  cols: number
  offsetX: number
  screenOffsetTop: number
  colors: CommandLineColors
  fontFamily?: string
  fontWeight?: string | number
  letterSpacing?: string
  fontSize?: number
  isKnownCommand?: (word: string) => boolean
}

/**
 * 把当前命令行按 token 着色画到浮层上。
 * 每一行各自铺终端背景色的底（盖住 xterm 原来画的那行文字），再叠上彩色文字；
 * 浮层起点在输入起点（row/col），折行后的续行向左移 startCol 格回到第 0 列。
 */
export function paintCommandLine(el: HTMLDivElement, opts: PaintCommandLineOptions): void {
  const { text, row, col, cellWidth, cellHeight, cols, offsetX, screenOffsetTop, colors } = opts
  el.style.fontFamily = opts.fontFamily || 'Menlo, Monaco, monospace'
  if (opts.fontWeight !== undefined) el.style.fontWeight = String(opts.fontWeight)
  el.style.letterSpacing = opts.letterSpacing ?? '0px'
  el.style.fontSize = `${opts.fontSize ?? 14}px`
  el.style.top = `${screenOffsetTop + row * cellHeight}px`
  el.style.left = `${offsetX + col * cellWidth}px`

  const tokens = tokenizeCommandLine(text, opts.isKnownCommand)
  const lines = layoutCommandLine(tokens, col, cols)
  const signature = [
    text, row, col, cellWidth, cellHeight, cols,
    colors.background, colors.foreground, colors.command, colors.unknown, colors.flag, colors.string, colors.path, colors.operator,
    opts.fontFamily, opts.fontWeight, opts.letterSpacing, opts.fontSize,
    // 已知命令变化（历史加载完）会改变 unknown 判定，tok kind 已含在下面序列化里
    lines.map(l => l.map(c => c.kind[0]).join('')).join('\n'),
  ].join('|')

  if (el.dataset.signature !== signature) {
    el.dataset.signature = signature
    const colorOf: Record<CommandTokenKind, string> = {
      command: colors.command,
      unknown: colors.unknown,
      flag: colors.flag,
      string: colors.string,
      path: colors.path,
      operator: colors.operator,
      plain: colors.foreground,
    }
    const rows = lines.map((line, i) => {
      const lineEl = document.createElement('div')
      const widthPx = line.reduce((sum, c) => sum + c.width, 0) * cellWidth
      lineEl.style.position = 'absolute'
      lineEl.style.top = `${i * cellHeight}px`
      lineEl.style.left = i === 0 ? '0px' : `${-col * cellWidth}px`
      lineEl.style.width = `${widthPx}px`
      lineEl.style.height = `${cellHeight}px`
      lineEl.style.lineHeight = `${cellHeight}px`
      lineEl.style.whiteSpace = 'pre'
      lineEl.style.background = colors.background
      // 合并相邻同类型的字符合成一个 span
      let buf = ''
      let bufKind: CommandTokenKind | null = null
      const flush = () => {
        if (!buf || bufKind === null) return
        const span = document.createElement('span')
        span.textContent = buf
        span.style.color = colorOf[bufKind]
        if (bufKind === 'path') {
          span.style.textDecoration = 'underline'
          span.style.textUnderlineOffset = '2px'
        }
        lineEl.appendChild(span)
        buf = ''
        bufKind = null
      }
      for (const c of line) {
        if (bufKind !== null && c.kind !== bufKind) flush()
        if (bufKind === null) bufKind = c.kind
        buf += c.ch
      }
      flush()
      return lineEl
    })
    el.replaceChildren(...rows)
  }
  el.style.display = 'block'
}

/** 隐藏命令行着色浮层（已隐藏时不碰 DOM） */
export function hideCommandLine(el: HTMLDivElement | null | undefined): void {
  if (el && el.style.display !== 'none') el.style.display = 'none'
}
