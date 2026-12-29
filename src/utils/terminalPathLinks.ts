/**
 * 终端输出里的路径链接识别与远端路径解析。
 * 支持：
 * - 绝对路径 /a/b、/a/b.ts:42:5
 * - 家目录 ~/a/b
 * - 相对路径 ./a/b、../a/b
 * - 带行号的相对路径（grep / 编译器输出）：src/app.ts:42:5
 */
export type PathLinkKind = 'absolute' | 'home' | 'relative'

export interface PathLinkMatch {
  /** 匹配到的完整文本（含行号列号） */
  text: string
  /** 在行文本里的起始下标（0 基） */
  index: number
  /** 路径部分（不含 :line:col） */
  path: string
  line?: number
  column?: number
  kind: PathLinkKind
}

const ABS_RE = /(?<![\w/:~.])(\/(?:[\w.@+-]+\/)+[\w.@+-]+)(?::(\d+))?(?::(\d+))?/g
const HOME_RE = /(?<![\w/:~])(~(?:\/[\w.@+-]+)+)(?::(\d+))?(?::(\d+))?/g
const DOT_REL_RE = /(?<![\w/:~.])(\.{1,2}\/[\w.@+-]+(?:\/[\w.@+-]+)*)(?::(\d+))?(?::(\d+))?/g
// 不带 ./ 前缀的相对路径必须有 :line，避免把普通文本里的 a/b 当链接
const REL_WITH_LINE_RE = /(?<![\w/:~.-])((?:[\w.@+-]+\/)+[\w.@+-]+\.[A-Za-z0-9]{1,8}):(\d+)(?::(\d+))?/g

function collect(re: RegExp, text: string, kind: PathLinkKind, out: PathLinkMatch[]) {
  re.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    const path = m[1]
    const lineRaw = m[2]
    const colRaw = m[3]
    out.push({
      text: m[0],
      index: m.index,
      path,
      line: lineRaw ? Number(lineRaw) : undefined,
      column: colRaw ? Number(colRaw) : undefined,
      kind,
    })
  }
}

/** 识别一行文本里的所有路径链接，按出现顺序返回并去掉重叠匹配 */
export function findPathLinks(text: string): PathLinkMatch[] {
  if (!text) return []
  const raw: PathLinkMatch[] = []
  collect(ABS_RE, text, 'absolute', raw)
  collect(HOME_RE, text, 'home', raw)
  collect(DOT_REL_RE, text, 'relative', raw)
  collect(REL_WITH_LINE_RE, text, 'relative', raw)
  raw.sort((a, b) => a.index - b.index || (b.text.length - a.text.length))
  const out: PathLinkMatch[] = []
  let lastEnd = -1
  for (const item of raw) {
    if (item.index < lastEnd) continue
    out.push(item)
    lastEnd = item.index + item.text.length
  }
  return out
}

/** 远端 POSIX 路径规范化：处理 ~、相对路径、. 与 .. */
export function resolveRemotePath(raw: string, cwd?: string, home?: string): string {
  let p = raw
  if (p === '~') {
    p = home || '/'
  } else if (p.startsWith('~/')) {
    p = `${(home || '/').replace(/\/+$/, '')}${p.slice(1)}`
  } else if (!p.startsWith('/')) {
    p = `${(cwd || home || '/').replace(/\/+$/, '')}/${p}`
  }
  const parts: string[] = []
  for (const seg of p.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') {
      parts.pop()
      continue
    }
    parts.push(seg)
  }
  return '/' + parts.join('/')
}

/** 路径最后一段是否像文件名（带常见扩展名） */
export function looksLikeFile(path: string): boolean {
  const last = path.split('/').pop() || ''
  return /\.[A-Za-z0-9]{1,8}$/.test(last)
}

/** 远端路径的父目录 */
export function remoteDirname(path: string): string {
  const idx = path.lastIndexOf('/')
  return idx <= 0 ? '/' : path.slice(0, idx)
}
