/**
 * 端口转发表单的纯函数与类型（从 PortForwardPanel 抽出，便于单测与复用）。
 * 这里不依赖 React 运行时，组件请留在 PortForwardPanel.tsx。
 */
import {
  forwardKind,
  ruleKind,
  DEFAULT_LISTEN_HOST,
  type PortForwardInfo,
  type PortForwardKind,
  type SavedPortForwardRule,
  type StartPortForwardParams,
} from '../services/portForward'

export interface PortFormErrors {
  localPort?: string
  remoteHost?: string
  remotePort?: string
  listenHost?: string
  listenPort?: string
  targetHost?: string
  targetPort?: string
}

/** 新建转发表单值：按 kind 只校验相关字段，未用到的字段可以缺省 */
export interface PortForwardFormValues {
  kind?: PortForwardKind
  /** -L / -D 本地监听端口 */
  localPort?: number
  /** -L 目标主机 */
  remoteHost?: string
  /** -L 目标端口 */
  remotePort?: number
  /** -R 远端监听地址 */
  listenHost?: string
  /** -R 远端监听端口 */
  listenPort?: number
  /** -R 本机目标地址 */
  targetHost?: string
  /** -R 本机目标端口 */
  targetPort?: number
}

/** 参与端口冲突判断的一条转发 / 规则 */
export interface PortForwardFormListen {
  kind: PortForwardKind
  connectionId: string
  /** 该转发占用的监听端口（本地/动态是 127.0.0.1 端口，远程是远端服务器端口） */
  listenPort: number
}

export interface PortForwardFormContext {
  /** 当前连接 id：远端监听端口只在同一台服务器上才会冲突 */
  connectionId: string
  /** 所有连接当前运行中的转发 */
  running: PortForwardFormListen[]
  /** 当前连接已保存的规则 */
  saved: (PortForwardFormListen & { name: string })[]
}

function isPort(value: unknown, min: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= 65535
}

function isLocalListenKind(kind: PortForwardKind): boolean {
  return kind === 'local' || kind === 'dynamic'
}

function validateHost(host: string | undefined, emptyMsg: string, spaceMsg: string): string | undefined {
  const value = (host ?? '').trim()
  if (!value) return emptyMsg
  if (/\s/.test(value)) return spaceMsg
  return undefined
}

/**
 * 新建端口转发表单校验（纯函数，便于单测）：
 * - local:   本地端口 0（自动）或 1-65535；远程主机非空无空白；远程端口 1-65535；
 *            本地端口不得与运行中 / 已保存的本地、动态转发冲突（localhost 端口全局占用）。
 * - remote:  远端监听地址非空无空白；远端监听端口 0（服务器自动分配）或 1-65535；
 *            本机目标地址非空无空白；本机目标端口 1-65535；
 *            同一连接内远端监听端口不得与运行中 / 已保存的远程转发冲突。
 * - dynamic: 本地端口 0（自动）或 1-65535；冲突规则同 local。
 */
export function validatePortForwardForm(
  values: PortForwardFormValues,
  ctx: PortForwardFormContext,
): PortFormErrors {
  const errors: PortFormErrors = {}
  const kind = ruleKind(values)

  if (kind === 'remote') {
    const listenHostError = validateHost(
      values.listenHost,
      '请输入远端监听地址',
      '远端监听地址不能包含空格',
    )
    if (listenHostError) errors.listenHost = listenHostError

    const listenPort = values.listenPort
    if (!isPort(listenPort, 0)) {
      errors.listenPort = '远端监听端口需为 0-65535 的整数（0 表示自动分配）'
    } else if (listenPort > 0) {
      const running = ctx.running.find(
        f =>
          f.kind === 'remote' &&
          f.connectionId === ctx.connectionId &&
          f.listenPort === listenPort,
      )
      if (running) {
        errors.listenPort = `远端监听端口 ${listenPort} 已被运行中的远程转发占用`
      } else {
        const saved = ctx.saved.find(
          r =>
            r.kind === 'remote' &&
            r.connectionId === ctx.connectionId &&
            r.listenPort === listenPort,
        )
        if (saved) errors.listenPort = `远端监听端口 ${listenPort} 已被已保存规则「${saved.name}」使用`
      }
    }

    const targetHostError = validateHost(
      values.targetHost,
      '请输入本机目标地址',
      '本机目标地址不能包含空格',
    )
    if (targetHostError) errors.targetHost = targetHostError

    const targetPort = values.targetPort
    if (!isPort(targetPort, 1)) {
      errors.targetPort = '本机目标端口需为 1-65535 的整数'
    }
    return errors
  }

  const localPort = values.localPort
  if (!isPort(localPort, 0)) {
    errors.localPort = '本地端口需为 1-65535 的整数（0 表示自动分配）'
  } else if (localPort > 0) {
    // 本地 / 动态转发都在 127.0.0.1 上监听，端口跨连接全局占用
    const running = ctx.running.find(f => isLocalListenKind(f.kind) && f.listenPort === localPort)
    if (running) {
      errors.localPort = `本地端口 ${localPort} 已被运行中的转发占用`
    } else {
      const saved = ctx.saved.find(r => isLocalListenKind(r.kind) && r.listenPort === localPort)
      if (saved) errors.localPort = `本地端口 ${localPort} 已被已保存规则「${saved.name}」使用`
    }
  }

  if (kind === 'local') {
    const remoteHostError = validateHost(values.remoteHost, '请输入远程主机（IP 或域名）', '远程主机不能包含空格')
    if (remoteHostError) errors.remoteHost = remoteHostError

    const remotePort = values.remotePort
    if (!isPort(remotePort, 1)) {
      errors.remotePort = '远程端口需为 1-65535 的整数'
    }
  }
  return errors
}

export const KIND_OPTIONS: { label: string; value: PortForwardKind }[] = [
  { label: '本地 -L', value: 'local' },
  { label: '远程 -R', value: 'remote' },
  { label: '动态 -D', value: 'dynamic' },
]

export const KIND_TAG_COLOR: Record<PortForwardKind, string> = {
  local: 'blue',
  remote: 'orange',
  dynamic: 'purple',
}

export const KIND_DESCRIPTIONS: Record<PortForwardKind, { description: string; example: string }> = {
  local: {
    description: '把本机端口转发到远端主机（访问远端内网服务）',
    example: 'ssh -L 本地端口:远程主机:远程端口',
  },
  remote: {
    description: '在远端服务器上监听端口并转发回本机（把本机服务暴露到远端）',
    example: 'ssh -R 远端监听端口:本机目标主机:本机目标端口',
  },
  dynamic: {
    description: '在本机启动 SOCKS5 代理，流量经 SSH 服务器转发（浏览器/客户端配置 SOCKS5 代理）',
    example: 'ssh -D 本地端口',
  },
}

export const PRESETS = [
  { label: 'MySQL', localPort: 3306, remoteHost: '127.0.0.1', remotePort: 3306 },
  { label: 'Redis', localPort: 6379, remoteHost: '127.0.0.1', remotePort: 6379 },
  { label: 'PostgreSQL', localPort: 5432, remoteHost: '127.0.0.1', remotePort: 5432 },
  { label: 'Web 8080', localPort: 8080, remoteHost: '127.0.0.1', remotePort: 8080 },
]

export const MONO_FONT = 'Menlo, Monaco, monospace'

/** 转发类型的中文标签 */
export function forwardKindLabel(kind: PortForwardKind): string {
  if (kind === 'remote') return '远程 -R'
  if (kind === 'dynamic') return '动态 -D'
  return '本地 -L'
}

/** 运行中转发的主摘要（卡片上展示的端点关系） */
export function forwardSummary(info: PortForwardInfo): string {
  const kind = forwardKind(info)
  if (kind === 'remote') {
    return `${info.listen_host}:${info.listen_port}（远端）→ ${info.target_host}:${info.target_port}（本机）`
  }
  if (kind === 'dynamic') {
    return `127.0.0.1:${info.listen_port} · SOCKS5 代理`
  }
  return `127.0.0.1:${info.listen_port} → ${info.target_host}:${info.target_port}`
}

/** 复制按钮写入剪贴板的地址（各类型复制客户端真正要访问的地址） */
export function forwardCopyText(info: PortForwardInfo): string {
  const kind = forwardKind(info)
  if (kind === 'remote') return `${info.listen_host}:${info.listen_port}`
  if (kind === 'dynamic') return `socks5://127.0.0.1:${info.listen_port}`
  return `127.0.0.1:${info.listen_port}`
}

/** 已保存规则的一行摘要 */
export function ruleSummary(rule: SavedPortForwardRule): string {
  const kind = ruleKind(rule)
  if (kind === 'remote') {
    const listenHost = rule.listenHost || DEFAULT_LISTEN_HOST
    const listenPort = rule.listenPort === undefined || rule.listenPort === 0 ? '随机' : rule.listenPort
    const targetHost = rule.targetHost || DEFAULT_LISTEN_HOST
    return `远端 ${listenHost}:${listenPort} → 本机 ${targetHost}:${rule.targetPort ?? 0}`
  }
  if (kind === 'dynamic') {
    return `SOCKS5 :${rule.localPort === 0 ? '随机' : rule.localPort}`
  }
  return `:${rule.localPort === 0 ? '随机' : rule.localPort} → ${rule.remoteHost}:${rule.remotePort}`
}

/** 规则名为空时按端点生成的默认名 */
export function defaultRuleName(values: PortForwardFormValues): string {
  const kind = ruleKind(values)
  if (kind === 'remote') {
    const listenHost = values.listenHost?.trim() || DEFAULT_LISTEN_HOST
    const listenPort = values.listenPort === undefined || values.listenPort === 0 ? '随机' : values.listenPort
    const targetHost = values.targetHost?.trim() || DEFAULT_LISTEN_HOST
    return `${listenHost}:${listenPort} → ${targetHost}:${values.targetPort ?? 0}`
  }
  if (kind === 'dynamic') {
    return `SOCKS5 :${values.localPort === undefined || values.localPort === 0 ? '随机' : values.localPort}`
  }
  return `${values.remoteHost?.trim() || DEFAULT_LISTEN_HOST}:${values.remotePort ?? 0}`
}

/** 表单值 → 启动参数（按类型只带相关字段） */
export function startParamsFromValues(
  values: PortForwardFormValues,
  connectionId: string,
): StartPortForwardParams {
  const kind = ruleKind(values)
  if (kind === 'remote') {
    return {
      connectionId,
      kind,
      listenHost: values.listenHost?.trim() || DEFAULT_LISTEN_HOST,
      listenPort: values.listenPort ?? 0,
      targetHost: values.targetHost?.trim() || DEFAULT_LISTEN_HOST,
      targetPort: values.targetPort ?? 0,
    }
  }
  if (kind === 'dynamic') {
    return { connectionId, kind, localPort: values.localPort ?? 0 }
  }
  return {
    connectionId,
    kind,
    localPort: values.localPort ?? 0,
    remoteHost: values.remoteHost?.trim() ?? '',
    remotePort: values.remotePort ?? 0,
  }
}

/** 表单值 → 保存的规则（-R 复用 -L 字段时清零，避免旧值混进去重键） */
export function savedRuleFieldsFromValues(
  values: PortForwardFormValues,
): Pick<
  SavedPortForwardRule,
  'localPort' | 'remoteHost' | 'remotePort' | 'listenHost' | 'listenPort' | 'targetHost' | 'targetPort'
> {
  const kind = ruleKind(values)
  if (kind === 'remote') {
    return {
      localPort: 0,
      remoteHost: '',
      remotePort: 0,
      listenHost: values.listenHost?.trim() || DEFAULT_LISTEN_HOST,
      listenPort: values.listenPort ?? 0,
      targetHost: values.targetHost?.trim() || DEFAULT_LISTEN_HOST,
      targetPort: values.targetPort ?? 0,
    }
  }
  if (kind === 'dynamic') {
    return { localPort: values.localPort ?? 0, remoteHost: '', remotePort: 0 }
  }
  return {
    localPort: values.localPort ?? 0,
    remoteHost: values.remoteHost?.trim() ?? '',
    remotePort: values.remotePort ?? 0,
  }
}

/** 按类型给出启动成功提示 */
export function startSuccessMessage(info: PortForwardInfo): string {
  const kind = forwardKind(info)
  if (kind === 'remote') return `远程转发已启动（远端 ${info.listen_host}:${info.listen_port}）`
  if (kind === 'dynamic') return `SOCKS5 代理已启动（socks5://127.0.0.1:${info.listen_port}）`
  return `本地转发已启动（127.0.0.1:${info.listen_port}）`
}

/** 复制按钮的无障碍标签 */
export function copyButtonLabel(info: PortForwardInfo): string {
  const kind = forwardKind(info)
  const name = kind === 'remote' ? '远端地址' : kind === 'dynamic' ? 'SOCKS5 代理地址' : '本地地址'
  return `复制${name} ${forwardCopyText(info)}`
}

/** 取当前类型下第一个错误，用于顶部 warning 提示 */
export function firstFormError(kind: PortForwardKind, errors: PortFormErrors): string | undefined {
  if (kind === 'remote') {
    return errors.listenHost || errors.listenPort || errors.targetHost || errors.targetPort
  }
  if (kind === 'dynamic') return errors.localPort
  return errors.localPort || errors.remoteHost || errors.remotePort
}

