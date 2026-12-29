/**
 * 终端输出里的「智能链接」：容器 ID、IP:端口、user@host。
 * 与路径链接（terminalPathLinks）互补，点击后弹出动作菜单：
 * 容器 ID -> Docker 面板看日志 / 输入 docker logs -f / 复制；
 * IP:端口 -> 建端口转发 / 复制；
 * user@host -> 输入 ssh / 复制。
 */

export type SmartLink =
  | { kind: 'ip-port'; text: string; index: number; host: string; port: number }
  | { kind: 'user-host'; text: string; index: number; user: string; host: string; port?: number }
  | { kind: 'container-id'; text: string; index: number; id: string }

const OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d{2}|[1-9]?\\d)'
const IPV4 = `${OCTET}(?:\\.${OCTET}){3}`
const HOST_SUFFIX = '(?:local|internal|lan|corp|localdomain)'
const INTERNAL_HOST = `(?:(?:[A-Za-z0-9-]+\\.)+${HOST_SUFFIX}|[A-Za-z0-9-]+(?:\\.${HOST_SUFFIX})?)`

const IP_PORT_RE = new RegExp(`(?<![\\w.])(${IPV4}):(\\d{1,5})(?![\\w.])`, 'g')
const LOCALHOST_PORT_RE = /(?<![\w.-])(localhost):(\d{1,5})(?![\w.])/gi
// user@host：主机只认 IPv4 / localhost / 单词主机名 / .local、.internal 等内网后缀，
// 不把普通邮箱（foo@example.com）当链接
const USER_HOST_RE = new RegExp(
  `(?<![\\w.+-])([A-Za-z0-9_-]+)@(${IPV4}|localhost|${INTERNAL_HOST})(?::(\\d{1,5}))?(?![\\w.-])`,
  'gi',
)
const FULL_CONTAINER_RE = /(?<![0-9a-fA-F])([0-9a-f]{64})(?![0-9a-fA-F])/g
// docker ps 行首的 12 位短 ID（`3f2a1b9c8d7e   nginx ...`）
const SHORT_CONTAINER_RE = /^(\s*)([0-9a-f]{12})(?=\s|$)/

function validPort(raw: string | undefined): number | undefined {
  if (!raw) return undefined
  const port = Number(raw)
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined
}

function collectIpPorts(text: string, out: SmartLink[]): void {
  for (const re of [IP_PORT_RE, LOCALHOST_PORT_RE]) {
    re.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = re.exec(text)) !== null) {
      const port = validPort(m[2])
      if (port === undefined) continue
      out.push({
        kind: 'ip-port',
        text: m[0],
        index: m.index,
        host: m[1],
        port,
      })
    }
  }
}

function collectUserHosts(text: string, out: SmartLink[]): void {
  USER_HOST_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = USER_HOST_RE.exec(text)) !== null) {
    const port = validPort(m[3])
    if (m[3] !== undefined && port === undefined) continue
    out.push({
      kind: 'user-host',
      text: m[0],
      index: m.index,
      user: m[1],
      host: m[2],
      port,
    })
  }
}

function collectContainerIds(text: string, out: SmartLink[]): void {
  FULL_CONTAINER_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = FULL_CONTAINER_RE.exec(text)) !== null) {
    out.push({ kind: 'container-id', text: m[0], index: m.index, id: m[0] })
  }
  const short = SHORT_CONTAINER_RE.exec(text)
  if (short) {
    const id = short[2]
    const index = short[1].length
    out.push({ kind: 'container-id', text: id, index, id })
  }
}

/** 识别一行文本里的所有智能链接，按出现顺序返回并去掉重叠匹配 */
export function findSmartLinks(text: string): SmartLink[] {
  if (!text) return []
  const raw: SmartLink[] = []
  collectIpPorts(text, raw)
  collectUserHosts(text, raw)
  collectContainerIds(text, raw)
  raw.sort((a, b) => a.index - b.index || b.text.length - a.text.length)
  const out: SmartLink[] = []
  let lastEnd = -1
  for (const item of raw) {
    if (item.index < lastEnd) continue
    // 同一个起始位置只留更长的（user@host 覆盖里面的 ip:port 之类）
    out.push(item)
    lastEnd = item.index + item.text.length
  }
  return out
}

/** 给菜单标题/提示用：按类型显示简短说明 */
export function smartLinkKindLabel(link: SmartLink): string {
  switch (link.kind) {
    case 'container-id': return '容器 ID'
    case 'ip-port': return 'IP:端口'
    case 'user-host': return 'SSH 目标'
  }
}
