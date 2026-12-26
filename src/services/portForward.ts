import { invoke } from '@tauri-apps/api/core'
import { getAntdMessage } from '../utils/antdApp'

/** 端口转发类型：本地 -L / 远程 -R / 动态 SOCKS5 -D */
export type PortForwardKind = 'local' | 'remote' | 'dynamic'

/** 后端返回的运行中转发（snake_case 字段） */
export interface PortForwardInfo {
  id: string
  connection_id: string
  kind: PortForwardKind
  listen_host: string
  listen_port: number
  target_host: string
  target_port: number
}

/**
 * localStorage 里保存的转发规则。
 * 旧版本只有本地 -L，没有 kind / listen* / target* 字段；读取时缺省按 'local' 处理，
 * 保证老数据能继续用（-L 的 localPort/remoteHost/remotePort 含义不变）。
 */
export interface SavedPortForwardRule {
  id: string
  connectionId: string
  name: string
  /** 缺省按 'local'（兼容旧数据） */
  kind?: PortForwardKind
  /** -L / -D 本地监听端口（0 = 自动分配）；-R 存 0 */
  localPort: number
  /** -L 目标主机；-R / -D 存 '' */
  remoteHost: string
  /** -L 目标端口；-R / -D 存 0 */
  remotePort: number
  /** -R 远端监听地址（默认 127.0.0.1） */
  listenHost?: string
  /** -R 远端监听端口（0 = 让服务器自动分配） */
  listenPort?: number
  /** -R 本机目标地址（默认 127.0.0.1） */
  targetHost?: string
  /** -R 本机目标端口 */
  targetPort?: number
  autoStart: boolean
}

/** 启动转发的参数：按 kind 只传相关字段 */
export interface StartPortForwardParams {
  connectionId: string
  kind: PortForwardKind
  /** -L / -D 本地监听端口，0 = 自动分配 */
  localPort?: number
  /** -L 远端目标主机 */
  remoteHost?: string
  /** -L 远端目标端口 */
  remotePort?: number
  /** -R 远端监听地址 */
  listenHost?: string
  /** -R 远端监听端口，0 = 服务器自动分配 */
  listenPort?: number
  /** -R 本机目标地址 */
  targetHost?: string
  /** -R 本机目标端口 */
  targetPort?: number
}

/** 本机监听 / 远端监听 / 本机目标的默认地址 */
export const DEFAULT_LISTEN_HOST = '127.0.0.1'

const SAVED_RULES_KEY = 'iterminal_port_forward_rules'
const PORT_FORWARD_KINDS: readonly PortForwardKind[] = ['local', 'remote', 'dynamic']

function normalizeKind(kind: unknown): PortForwardKind {
  return typeof kind === 'string' && (PORT_FORWARD_KINDS as readonly string[]).includes(kind)
    ? (kind as PortForwardKind)
    : 'local'
}

/** 规则类型：旧规则没有 kind 字段，按本地 -L 处理 */
export function ruleKind(rule: { kind?: PortForwardKind }): PortForwardKind {
  return normalizeKind(rule.kind)
}

/** 运行中转发的类型（防御旧后端返回缺少 kind 的情况，按本地 -L 处理） */
export function forwardKind(info: { kind?: PortForwardKind }): PortForwardKind {
  return normalizeKind(info.kind)
}

function toNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function toText(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback
}

function normalizeHost(host: string | undefined, fallback = ''): string {
  return (host || fallback).trim().toLowerCase()
}

/** 把 localStorage 里的任意内容收敛成合法规则；判不出 id/connectionId 的条目丢弃 */
function normalizeSavedRule(raw: unknown): SavedPortForwardRule | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (typeof r.id !== 'string' || typeof r.connectionId !== 'string') return null
  const rule: SavedPortForwardRule = {
    id: r.id,
    connectionId: r.connectionId,
    name: toText(r.name, ''),
    kind: normalizeKind(r.kind),
    localPort: toNumber(r.localPort, 0),
    remoteHost: toText(r.remoteHost, ''),
    remotePort: toNumber(r.remotePort, 0),
    autoStart: r.autoStart === true,
  }
  if (typeof r.listenHost === 'string') rule.listenHost = r.listenHost
  if (typeof r.listenPort === 'number' && Number.isFinite(r.listenPort)) rule.listenPort = r.listenPort
  if (typeof r.targetHost === 'string') rule.targetHost = r.targetHost
  if (typeof r.targetPort === 'number' && Number.isFinite(r.targetPort)) rule.targetPort = r.targetPort
  return rule
}

function readAllSavedRules(): SavedPortForwardRule[] {
  try {
    const raw = localStorage.getItem(SAVED_RULES_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .map(normalizeSavedRule)
      .filter((rule): rule is SavedPortForwardRule => rule !== null)
  } catch {
    return []
  }
}

function writeAllSavedRules(rules: SavedPortForwardRule[]): void {
  try {
    localStorage.setItem(SAVED_RULES_KEY, JSON.stringify(rules))
  } catch {
    // ignore storage error
  }
}

export function getSavedPortForwardRules(connectionId: string): SavedPortForwardRule[] {
  return readAllSavedRules().filter(r => r.connectionId === connectionId)
}

/**
 * 去重键：同一主机 + 同一类型 + 相同端点视为同一条规则。
 * 类型参与比较，数字相同的 -R 规则不会覆盖 -L 规则。
 */
function ruleDedupeKey(rule: Omit<SavedPortForwardRule, 'id'> | SavedPortForwardRule): string {
  const kind = ruleKind(rule)
  if (kind === 'remote') {
    return [
      rule.connectionId,
      kind,
      normalizeHost(rule.listenHost, DEFAULT_LISTEN_HOST),
      rule.listenPort ?? 0,
      normalizeHost(rule.targetHost, DEFAULT_LISTEN_HOST),
      rule.targetPort ?? 0,
    ].join('|')
  }
  if (kind === 'dynamic') {
    return [rule.connectionId, kind, rule.localPort].join('|')
  }
  return [rule.connectionId, kind, rule.localPort, normalizeHost(rule.remoteHost), rule.remotePort].join('|')
}

export function savePortForwardRule(rule: Omit<SavedPortForwardRule, 'id'>): SavedPortForwardRule {
  const all = readAllSavedRules()
  const key = ruleDedupeKey(rule)
  const existingIdx = all.findIndex(r => ruleDedupeKey(r) === key)
  if (existingIdx >= 0) {
    const updated: SavedPortForwardRule = {
      ...all[existingIdx],
      ...rule,
      id: all[existingIdx].id,
      kind: ruleKind(rule),
    }
    all[existingIdx] = updated
    writeAllSavedRules(all)
    return updated
  }
  const created: SavedPortForwardRule = {
    ...rule,
    id: `pfr-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    kind: ruleKind(rule),
  }
  all.push(created)
  writeAllSavedRules(all)
  return created
}

export function updateSavedPortForwardRule(id: string, patch: Partial<SavedPortForwardRule>): void {
  const all = readAllSavedRules()
  const next = all.map(r => (r.id === id ? { ...r, ...patch } : r))
  writeAllSavedRules(next)
}

export function removeSavedPortForwardRule(id: string): void {
  const all = readAllSavedRules().filter(r => r.id !== id)
  writeAllSavedRules(all)
}

/**
 * 组装 invoke 的 request：只带该类型有意义的字段。
 * - local:   connectionId, kind, localPort, remoteHost, remotePort
 * - remote:  connectionId, kind, listenHost, listenPort, targetHost, targetPort
 * - dynamic: connectionId, kind, localPort
 */
function buildStartRequest(params: StartPortForwardParams): Record<string, unknown> {
  const request: Record<string, unknown> = { connectionId: params.connectionId, kind: params.kind }
  if (params.kind === 'remote') {
    request.listenHost = params.listenHost || DEFAULT_LISTEN_HOST
    request.listenPort = params.listenPort ?? 0
    request.targetHost = params.targetHost || DEFAULT_LISTEN_HOST
    request.targetPort = params.targetPort ?? 0
    return request
  }
  request.localPort = params.localPort ?? 0
  if (params.kind === 'local') {
    request.remoteHost = params.remoteHost ?? ''
    request.remotePort = params.remotePort ?? 0
  }
  return request
}

export async function startPortForward(params: StartPortForwardParams): Promise<PortForwardInfo> {
  return invoke<PortForwardInfo>('start_port_forward', { request: buildStartRequest(params) })
}

/** 把保存的规则还原成启动参数（-R 的地址端口缺省值兜底，-D 只传本地端口） */
export function ruleToStartParams(rule: SavedPortForwardRule): StartPortForwardParams {
  const kind = ruleKind(rule)
  if (kind === 'remote') {
    return {
      connectionId: rule.connectionId,
      kind,
      listenHost: rule.listenHost || DEFAULT_LISTEN_HOST,
      listenPort: rule.listenPort ?? 0,
      targetHost: rule.targetHost || DEFAULT_LISTEN_HOST,
      targetPort: rule.targetPort ?? 0,
    }
  }
  if (kind === 'dynamic') {
    return { connectionId: rule.connectionId, kind, localPort: rule.localPort }
  }
  return {
    connectionId: rule.connectionId,
    kind,
    localPort: rule.localPort,
    remoteHost: rule.remoteHost,
    remotePort: rule.remotePort,
  }
}

function matchesPort(rulePort: number | undefined, actualPort: number): boolean {
  // 0 / 未设置 = 自动分配，任何实际端口都算同一条
  return rulePort === undefined || rulePort === 0 || rulePort === actualPort
}

/** 判断运行中的转发是否就是该规则对应的那一条（连接 + 类型 + 监听端口 + 目标一致） */
export function isSameForwardTarget(rule: SavedPortForwardRule, forward: PortForwardInfo): boolean {
  if (rule.connectionId !== forward.connection_id) return false
  const kind = ruleKind(rule)
  if (forwardKind(forward) !== kind) return false
  if (kind === 'remote') {
    return (
      normalizeHost(forward.listen_host, DEFAULT_LISTEN_HOST) ===
        normalizeHost(rule.listenHost, DEFAULT_LISTEN_HOST) &&
      matchesPort(rule.listenPort, forward.listen_port) &&
      normalizeHost(forward.target_host, DEFAULT_LISTEN_HOST) ===
        normalizeHost(rule.targetHost, DEFAULT_LISTEN_HOST) &&
      (rule.targetPort === undefined || rule.targetPort === forward.target_port)
    )
  }
  if (kind === 'dynamic') {
    return matchesPort(rule.localPort, forward.listen_port)
  }
  return (
    normalizeHost(forward.target_host) === normalizeHost(rule.remoteHost) &&
    forward.target_port === rule.remotePort &&
    matchesPort(rule.localPort, forward.listen_port)
  )
}

/** 在运行中的转发里找该规则对应的那一条（卡片显示启动/停止状态用） */
export function findRunningForRule(
  rule: SavedPortForwardRule,
  forwards: PortForwardInfo[],
): PortForwardInfo | undefined {
  return forwards.find(f => isSameForwardTarget(rule, f))
}

/** 自动开启 / 重连恢复后转发列表发生变化：已打开的端口转发面板据此刷新（原先只在打开时加载一次） */
export const PORT_FORWARDS_CHANGED_EVENT = 'iterminal:port-forwards-changed'

function notifyPortForwardsChanged(): void {
  try {
    window.dispatchEvent(new CustomEvent(PORT_FORWARDS_CHANGED_EVENT))
  } catch {
    // 非浏览器环境（测试）忽略
  }
}

// 同一连接的自动开启正在进行时，后续会话初始化（分屏 / 新标签）直接返回，避免并发重复启动同一规则
const autoStartInFlight = new Set<string>()

/**
 * 连接建立 / 断线重连成功后自动启动该主机勾选了 autoStart 的端口转发规则（按类型分别组装请求）。
 * 单条启动失败不再完全静默：端口被占等情况下用户至少要知道「自动开启没成功」，
 * 否则隧道悄悄没了、面板也不刷新，会以为一切正常。
 */
export async function autoStartPortForwards(connectionId: string): Promise<void> {
  if (autoStartInFlight.has(connectionId)) return
  const rules = getSavedPortForwardRules(connectionId).filter(r => r.autoStart)
  if (rules.length === 0) return
  autoStartInFlight.add(connectionId)
  let started = 0
  const failed: string[] = []
  try {
    let active: PortForwardInfo[] = []
    try {
      active = await listPortForwards()
    } catch {
      return
    }
    for (const rule of rules) {
      // 已在运行（同类型 + 同监听端口 + 同目标；自动分配端口只看目标）就不重复启动
      if (findRunningForRule(rule, active)) continue
      try {
        const info = await startPortForward(ruleToStartParams(rule))
        started += 1
        // 刚启动的转发并入快照，后续相同目标的规则（本地/远端端口填 0）不会重复启动
        active = [...active, info]
      } catch (err) {
        // 端口被占用等情况跳过，不阻塞连接建立；但记下来统一提示一次
        failed.push(`${rule.name}：${err instanceof Error ? err.message : String(err)}`)
      }
    }
    if (started > 0) notifyPortForwardsChanged()
    if (failed.length > 0) {
      getAntdMessage().warning(`有 ${failed.length} 条自动端口转发未能启动：${failed.join('；')}`, 6)
    }
  } finally {
    autoStartInFlight.delete(connectionId)
  }
}

export async function stopPortForward(forwardId: string): Promise<boolean> {
  return invoke<boolean>('stop_port_forward', { forwardId })
}

export async function listPortForwards(): Promise<PortForwardInfo[]> {
  return invoke<PortForwardInfo[]>('list_port_forwards')
}
