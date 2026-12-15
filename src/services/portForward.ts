import { invoke } from '@tauri-apps/api/core'

export interface PortForwardInfo {
  id: string
  connection_id: string
  local_port: number
  remote_host: string
  remote_port: number
}

export interface SavedPortForwardRule {
  id: string
  connectionId: string
  name: string
  localPort: number
  remoteHost: string
  remotePort: number
  autoStart: boolean
}

const SAVED_RULES_KEY = 'iterminal_port_forward_rules'

function readAllSavedRules(): SavedPortForwardRule[] {
  try {
    const raw = localStorage.getItem(SAVED_RULES_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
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

export function savePortForwardRule(rule: Omit<SavedPortForwardRule, 'id'>): SavedPortForwardRule {
  const all = readAllSavedRules()
  // 同一主机相同 localPort+remoteHost+remotePort 视为更新
  const existingIdx = all.findIndex(
    r =>
      r.connectionId === rule.connectionId &&
      r.localPort === rule.localPort &&
      r.remoteHost === rule.remoteHost &&
      r.remotePort === rule.remotePort,
  )
  if (existingIdx >= 0) {
    const updated: SavedPortForwardRule = { ...all[existingIdx], ...rule }
    all[existingIdx] = updated
    writeAllSavedRules(all)
    return updated
  }
  const created: SavedPortForwardRule = {
    ...rule,
    id: `pfr-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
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

export async function startPortForward(params: {
  connectionId: string
  localPort: number
  remoteHost: string
  remotePort: number
}): Promise<PortForwardInfo> {
  return invoke<PortForwardInfo>('start_port_forward', {
    connectionId: params.connectionId,
    localPort: params.localPort,
    remoteHost: params.remoteHost,
    remotePort: params.remotePort,
  })
}

export async function stopPortForward(forwardId: string): Promise<boolean> {
  return invoke<boolean>('stop_port_forward', { forwardId })
}

export async function listPortForwards(): Promise<PortForwardInfo[]> {
  return invoke<PortForwardInfo[]>('list_port_forwards')
}

// 同一连接的自动开启正在进行时，后续会话初始化（分屏 / 新标签）直接返回，避免并发重复启动同一规则
const autoStartInFlight = new Set<string>()

/** 连接建立后自动启动该主机勾选了 autoStart 的端口转发规则 */
export async function autoStartPortForwards(connectionId: string): Promise<void> {
  if (autoStartInFlight.has(connectionId)) return
  const rules = getSavedPortForwardRules(connectionId).filter(r => r.autoStart)
  if (rules.length === 0) return
  autoStartInFlight.add(connectionId)
  try {
    let active: PortForwardInfo[] = []
    try {
      active = await listPortForwards()
    } catch {
      return
    }
    for (const r of rules) {
      const alreadyRunning = active.some(
        a =>
          a.connection_id === connectionId &&
          a.remote_host === r.remoteHost &&
          a.remote_port === r.remotePort &&
          (r.localPort === 0 || a.local_port === r.localPort),
      )
      if (alreadyRunning) continue
      try {
        await startPortForward({
          connectionId,
          localPort: r.localPort,
          remoteHost: r.remoteHost,
          remotePort: r.remotePort,
        })
      } catch {
        // 端口被占用等情况静默跳过，不阻塞连接建立
      }
    }
  } finally {
    autoStartInFlight.delete(connectionId)
  }
}
