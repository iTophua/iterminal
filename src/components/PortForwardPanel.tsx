import { useEffect, useState, useCallback, useMemo } from 'react'
import type { ReactNode } from 'react'
import { Button, Tooltip, Empty, Input, InputNumber, Modal, App, Tag, Popconfirm, Switch, Checkbox, Space, Segmented } from 'antd'
import {
  CloseOutlined,
  PlusOutlined,
  LinkOutlined,
  DeleteOutlined,
  ReloadOutlined,
  CopyOutlined,
  GlobalOutlined,
  PlayCircleOutlined,
  StopOutlined,
} from '@ant-design/icons'
import { writeText } from '@tauri-apps/plugin-clipboard-manager'
import { open } from '@tauri-apps/plugin-shell'
import {
  listPortForwards,
  startPortForward,
  stopPortForward,
  getSavedPortForwardRules,
  savePortForwardRule,
  updateSavedPortForwardRule,
  removeSavedPortForwardRule,
  findRunningForRule,
  PORT_FORWARDS_CHANGED_EVENT,
  forwardKind,
  ruleKind,
  ruleToStartParams,
  DEFAULT_LISTEN_HOST,
  type PortForwardInfo,
  type PortForwardKind,
  type SavedPortForwardRule,
  type StartPortForwardParams,
} from '../services/portForward'

interface PortForwardPanelProps {
  connectionId: string
  onClose: () => void
}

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

const KIND_OPTIONS: { label: string; value: PortForwardKind }[] = [
  { label: '本地 -L', value: 'local' },
  { label: '远程 -R', value: 'remote' },
  { label: '动态 -D', value: 'dynamic' },
]

const KIND_TAG_COLOR: Record<PortForwardKind, string> = {
  local: 'blue',
  remote: 'orange',
  dynamic: 'purple',
}

const KIND_DESCRIPTIONS: Record<PortForwardKind, { description: string; example: string }> = {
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

const PRESETS = [
  { label: 'MySQL', localPort: 3306, remoteHost: '127.0.0.1', remotePort: 3306 },
  { label: 'Redis', localPort: 6379, remoteHost: '127.0.0.1', remotePort: 6379 },
  { label: 'PostgreSQL', localPort: 5432, remoteHost: '127.0.0.1', remotePort: 5432 },
  { label: 'Web 8080', localPort: 8080, remoteHost: '127.0.0.1', remotePort: 8080 },
]

const MONO_FONT = 'Menlo, Monaco, monospace'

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
function startParamsFromValues(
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
function savedRuleFieldsFromValues(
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
function startSuccessMessage(info: PortForwardInfo): string {
  const kind = forwardKind(info)
  if (kind === 'remote') return `远程转发已启动（远端 ${info.listen_host}:${info.listen_port}）`
  if (kind === 'dynamic') return `SOCKS5 代理已启动（socks5://127.0.0.1:${info.listen_port}）`
  return `本地转发已启动（127.0.0.1:${info.listen_port}）`
}

/** 复制按钮的无障碍标签 */
function copyButtonLabel(info: PortForwardInfo): string {
  const kind = forwardKind(info)
  const name = kind === 'remote' ? '远端地址' : kind === 'dynamic' ? 'SOCKS5 代理地址' : '本地地址'
  return `复制${name} ${forwardCopyText(info)}`
}

/** 取当前类型下第一个错误，用于顶部 warning 提示 */
function firstFormError(kind: PortForwardKind, errors: PortFormErrors): string | undefined {
  if (kind === 'remote') {
    return errors.listenHost || errors.listenPort || errors.targetHost || errors.targetPort
  }
  if (kind === 'dynamic') return errors.localPort
  return errors.localPort || errors.remoteHost || errors.remotePort
}

/** 表单一行：左侧固定宽度标签 + 控件，下方可选提示 / 错误 */
function Field({
  label,
  error,
  hint,
  children,
}: {
  label: string
  error?: string
  hint?: string
  children: ReactNode
}) {
  return (
    <div style={{ marginBottom: 12 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <span style={{ fontSize: 13, width: 96, flexShrink: 0, color: 'var(--color-text)' }}>{label}</span>
        {children}
      </div>
      {error ? (
        <div style={{ fontSize: 12, color: 'var(--color-error)', margin: '4px 0 0 104px', lineHeight: 1.6 }}>{error}</div>
      ) : hint ? (
        <div style={{ fontSize: 12, color: 'var(--color-text-tertiary)', margin: '4px 0 0 104px', lineHeight: 1.6 }}>{hint}</div>
      ) : null}
    </div>
  )
}

export default function PortForwardPanel({ connectionId, onClose }: PortForwardPanelProps) {
  const { message } = App.useApp()
  const [forwards, setForwards] = useState<PortForwardInfo[]>([])
  const [savedRules, setSavedRules] = useState<SavedPortForwardRule[]>([])
  const [loading, setLoading] = useState(false)
  const [addVisible, setAddVisible] = useState(false)
  const [kind, setKind] = useState<PortForwardKind>('local')
  const [ruleName, setRuleName] = useState('')
  // 本地 -L / 动态 -D：本地监听端口
  const [localPort, setLocalPort] = useState<number>(8080)
  const [remoteHost, setRemoteHost] = useState('127.0.0.1')
  const [remotePort, setRemotePort] = useState<number>(3306)
  // 远程 -R：远端监听 + 本机目标
  const [listenHost, setListenHost] = useState(DEFAULT_LISTEN_HOST)
  const [listenPort, setListenPort] = useState<number>(9000)
  const [targetHost, setTargetHost] = useState(DEFAULT_LISTEN_HOST)
  const [targetPort, setTargetPort] = useState<number>(8080)
  const [saveRule, setSaveRule] = useState(true)
  const [autoStart, setAutoStart] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  // 新建转发表单的内联校验错误（提交时校验；输入变化后清掉对应字段的旧错误）
  const [formErrors, setFormErrors] = useState<PortFormErrors>({})

  const load = useCallback(async () => {
    setLoading(true)
    setSavedRules(getSavedPortForwardRules(connectionId))
    try {
      const data = await listPortForwards()
      setForwards(data)
    } catch (err) {
      message.error(`加载转发列表失败: ${err}`)
    } finally {
      setLoading(false)
    }
  }, [connectionId, message])

  useEffect(() => {
    void load()
  }, [load])

  // 断线重连后后端会清掉并重新拉起自动转发：收到变更事件就刷新，避免面板停留在旧的「运行中」
  useEffect(() => {
    const onChanged = () => { void load() }
    window.addEventListener(PORT_FORWARDS_CHANGED_EVENT, onChanged)
    return () => window.removeEventListener(PORT_FORWARDS_CHANGED_EVENT, onChanged)
  }, [load])

  const currentForwards = useMemo(
    () => forwards.filter(f => f.connection_id === connectionId),
    [forwards, connectionId],
  )
  const otherForwards = useMemo(
    () => forwards.filter(f => f.connection_id !== connectionId),
    [forwards, connectionId],
  )

  const formValues = useMemo<PortForwardFormValues>(
    () => ({ kind, localPort, remoteHost, remotePort, listenHost, listenPort, targetHost, targetPort }),
    [kind, localPort, remoteHost, remotePort, listenHost, listenPort, targetHost, targetPort],
  )

  const validateForm = useCallback((): PortFormErrors => {
    return validatePortForwardForm(formValues, {
      connectionId,
      running: forwards.map(f => ({
        kind: forwardKind(f),
        connectionId: f.connection_id,
        listenPort: f.listen_port,
      })),
      saved: savedRules.map(r => ({
        kind: ruleKind(r),
        connectionId: r.connectionId,
        listenPort: ruleKind(r) === 'remote' ? r.listenPort ?? 0 : r.localPort,
        name: r.name,
      })),
    })
  }, [formValues, forwards, savedRules, connectionId])

  const handleKindChange = useCallback((next: PortForwardKind) => {
    setKind(next)
    setFormErrors({})
    // 本地 -L 默认 8080、动态 -D 默认 1080；只替换仍是另一个默认值的端口，不覆盖用户输入
    setLocalPort(prev => {
      if (next === 'dynamic' && prev === 8080) return 1080
      if (next === 'local' && prev === 1080) return 8080
      return prev
    })
  }, [])

  const handleAdd = useCallback(async () => {
    const errors = validateForm()
    const firstError = firstFormError(kind, errors)
    if (firstError) {
      setFormErrors(errors)
      message.warning(firstError)
      return
    }
    setFormErrors({})
    setSubmitting(true)
    try {
      const info = await startPortForward(startParamsFromValues(formValues, connectionId))
      if (saveRule) {
        savePortForwardRule({
          connectionId,
          kind,
          name: ruleName.trim() || defaultRuleName(formValues),
          ...savedRuleFieldsFromValues(formValues),
          autoStart,
        })
      }
      message.success(startSuccessMessage(info))
      setAddVisible(false)
      setRuleName('')
      await load()
    } catch (err) {
      message.error(`启动失败: ${err}`)
    } finally {
      setSubmitting(false)
    }
  }, [connectionId, kind, formValues, saveRule, ruleName, autoStart, load, message, validateForm])

  const handleStop = useCallback(async (id: string) => {
    try {
      await stopPortForward(id)
      message.success('已停止')
      await load()
    } catch (err) {
      message.error(`停止失败: ${err}`)
    }
  }, [load, message])

  const handleStartSavedRule = useCallback(async (rule: SavedPortForwardRule) => {
    try {
      const info = await startPortForward(ruleToStartParams({ ...rule, connectionId }))
      message.success(startSuccessMessage(info))
      await load()
    } catch (err) {
      message.error(`启动失败: ${err}`)
    }
  }, [connectionId, load, message])

  const handleCopyAddress = useCallback(async (info: PortForwardInfo) => {
    const text = forwardCopyText(info)
    try {
      await writeText(text)
      message.success(`已复制 ${text}`)
    } catch {
      message.error('复制失败')
    }
  }, [message])

  const handleOpenBrowser = useCallback(async (port: number) => {
    try {
      await open(`http://127.0.0.1:${port}`)
    } catch (err) {
      message.error(`打开浏览器失败: ${err}`)
    }
  }, [message])

  const activeCount = currentForwards.length
  const kindDescription = KIND_DESCRIPTIONS[kind]

  return (
    <div style={{
      width: '100%',
      height: '100%',
      display: 'flex',
      flexDirection: 'column',
      background: 'var(--color-bg-container)',
    }}>
      {/* 头部 */}
      <div style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        padding: '8px 12px',
        borderBottom: '1px solid var(--color-border)',
        flexShrink: 0,
      }}>
        <span style={{ fontWeight: 600, color: 'var(--color-text)', display: 'flex', alignItems: 'center', gap: 6 }}>
          <LinkOutlined style={{ color: 'var(--color-primary)' }} />
          端口转发
          {activeCount > 0 && (
            <Tag color="green" style={{ margin: 0, fontSize: 12 }}>{activeCount} 运行中</Tag>
          )}
        </span>
        <div style={{ display: 'flex', gap: 4 }}>
          <Tooltip title="刷新">
            <Button size="small" type="text" icon={<ReloadOutlined />} onClick={() => void load()} loading={loading} aria-label="刷新端口转发列表" />
          </Tooltip>
          <Tooltip title="新建转发">
            <Button size="small" type="text" icon={<PlusOutlined />}
              onClick={() => { setFormErrors({}); setAddVisible(true) }} aria-label="新建端口转发" />
          </Tooltip>
          <Tooltip title="关闭">
            <Button size="small" type="text" icon={<CloseOutlined />} onClick={onClose} aria-label="关闭端口转发面板" />
          </Tooltip>
        </div>
      </div>

      {/* 说明 */}
      <div style={{ padding: '8px 12px', fontSize: 12, lineHeight: 1.6, color: 'var(--color-text-tertiary)', borderBottom: '1px solid var(--color-border)', flexShrink: 0 }}>
        本地 -L 访问远端内网服务 · 远程 -R 把本机服务暴露到远端 · 动态 -D 在本机开 SOCKS5 代理
      </div>

      {/* 列表 */}
      <div style={{ flex: 1, overflow: 'auto', padding: '8px 12px' }}>
        {/* 当前主机运行中的转发 */}
        {currentForwards.length > 0 && (
          <div style={{ marginBottom: 12 }}>
            <div style={{ fontSize: 12, color: 'var(--color-text-tertiary)', marginBottom: 6 }}>当前连接 · 运行中</div>
            {currentForwards.map(f => {
              const fk = forwardKind(f)
              return (
                <div
                  key={f.id}
                  style={{
                    padding: '9px 10px',
                    marginBottom: 6,
                    border: '1px solid var(--color-border)',
                    borderRadius: 6,
                    background: 'var(--color-bg-elevated)',
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: 6,
                  }}
                >
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 5, marginBottom: 4, flexWrap: 'wrap' }}>
                      <Tag color={KIND_TAG_COLOR[fk]} style={{ margin: 0, fontSize: 12 }}>{forwardKindLabel(fk)}</Tag>
                      <code style={{ fontSize: 12.5, color: 'var(--color-primary)', fontFamily: MONO_FONT }}>
                        {forwardSummary(f)}
                      </code>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <Tag color="green" style={{ margin: 0, fontSize: 12 }}>运行中</Tag>
                      {fk === 'dynamic' && (
                        <span style={{ fontSize: 12, color: 'var(--color-text-tertiary)' }}>
                          客户端把 SOCKS5 代理设为 socks5://127.0.0.1:{f.listen_port}（无认证，仅监听本机）
                        </span>
                      )}
                      {fk === 'remote' && (
                        <span style={{ fontSize: 12, color: 'var(--color-text-tertiary)' }}>
                          监听在远端服务器；浏览器/本机应用无法直接访问
                        </span>
                      )}
                    </div>
                  </div>
                  <Space size={2}>
                    <Tooltip title={copyButtonLabel(f)}>
                      <Button size="small" type="text" icon={<CopyOutlined />}
                        onClick={() => void handleCopyAddress(f)} aria-label={copyButtonLabel(f)} />
                    </Tooltip>
                    {fk === 'local' && (
                      <Tooltip title="在浏览器打开 http://127.0.0.1">
                        <Button size="small" type="text" icon={<GlobalOutlined />}
                          onClick={() => void handleOpenBrowser(f.listen_port)} aria-label={`在浏览器打开 http://127.0.0.1:${f.listen_port}`} />
                      </Tooltip>
                    )}
                    <Popconfirm
                      title="停止此转发？"
                      onConfirm={() => void handleStop(f.id)}
                      okText="停止"
                      cancelText="取消"
                    >
                      <Tooltip title="停止">
                        <Button size="small" type="text" danger icon={<StopOutlined />} aria-label={`停止端口转发 ${forwardCopyText(f)}`} />
                      </Tooltip>
                    </Popconfirm>
                  </Space>
                </div>
              )
            })}
          </div>
        )}

        {/* 当前主机已保存的规则 */}
        {savedRules.length > 0 && (
          <div style={{ marginBottom: 12 }}>
            <div style={{ fontSize: 12, color: 'var(--color-text-tertiary)', marginBottom: 6 }}>已保存规则（当前主机）</div>
            {savedRules.map(rule => {
              const rk = ruleKind(rule)
              const running = findRunningForRule(rule, currentForwards)
              return (
                <div
                  key={rule.id}
                  style={{
                    padding: '9px 10px',
                    marginBottom: 6,
                    border: '1px solid var(--color-border)',
                    borderRadius: 6,
                    background: 'var(--color-bg-elevated)',
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <Tag color={KIND_TAG_COLOR[rk]} style={{ margin: 0, fontSize: 12 }}>{forwardKindLabel(rk)}</Tag>
                        <span style={{ fontSize: 12.5, fontWeight: 500, color: 'var(--color-text)' }}>
                          {rule.name}
                        </span>
                      </div>
                      <div style={{ fontSize: 12, color: 'var(--color-text-tertiary)', fontFamily: MONO_FONT, marginTop: 2 }}>
                        {ruleSummary(rule)}
                      </div>
                    </div>
                    <Space size={2}>
                      {running ? (
                        <Tooltip title="停止">
                          <Button size="small" type="text" danger icon={<StopOutlined />}
                            onClick={() => void handleStop(running.id)} aria-label={`停止规则「${rule.name}」的转发`} />
                        </Tooltip>
                      ) : (
                        <Tooltip title="启动">
                          <Button size="small" type="text" style={{ color: 'var(--color-primary)' }} icon={<PlayCircleOutlined />}
                            onClick={() => void handleStartSavedRule(rule)} aria-label={`启动规则「${rule.name}」的转发`} />
                        </Tooltip>
                      )}
                      <Popconfirm
                        title="删除已保存规则？"
                        onConfirm={() => {
                          removeSavedPortForwardRule(rule.id)
                          setSavedRules(getSavedPortForwardRules(connectionId))
                        }}
                        okText="删除"
                        cancelText="取消"
                      >
                        <Button size="small" type="text" danger icon={<DeleteOutlined />} aria-label={`删除规则「${rule.name}」`} />
                      </Popconfirm>
                    </Space>
                  </div>
                  {rk === 'remote' && (
                    <div style={{ fontSize: 12, color: 'var(--color-text-tertiary)', marginTop: 4 }}>
                      远端转发需要服务器 sshd 开启 AllowTcpForwarding yes
                    </div>
                  )}
                  {rk === 'dynamic' && (
                    <div style={{ fontSize: 12, color: 'var(--color-text-tertiary)', marginTop: 4 }}>
                      {rule.localPort === 0
                        ? '客户端把 SOCKS5 代理设为 socks5://127.0.0.1:<启动后的实际端口>'
                        : `客户端把 SOCKS5 代理设为 socks5://127.0.0.1:${rule.localPort}`}
                    </div>
                  )}
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: 6, fontSize: 12, color: 'var(--color-text-tertiary)' }}>
                    <span>连接时自动开启</span>
                    <Switch
                      size="small"
                      checked={rule.autoStart}
                      aria-label={`连接时自动开启规则「${rule.name}」`}
                      onChange={checked => {
                        updateSavedPortForwardRule(rule.id, { autoStart: checked })
                        setSavedRules(getSavedPortForwardRules(connectionId))
                      }}
                    />
                  </div>
                </div>
              )
            })}
          </div>
        )}

        {/* 其他主机运行中的转发（区分展示，不混在一起） */}
        {otherForwards.length > 0 && (
          <div style={{ marginBottom: 12 }}>
            <div style={{ fontSize: 12, color: 'var(--color-text-tertiary)', marginBottom: 6 }}>其他连接 · 运行中 ({otherForwards.length})</div>
            {otherForwards.map(f => (
              <div
                key={f.id}
                style={{
                  padding: '7px 10px',
                  marginBottom: 4,
                  border: '1px dashed var(--color-border)',
                  borderRadius: 6,
                  opacity: 0.8,
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: 6,
                  fontSize: 12,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                  <Tag color={KIND_TAG_COLOR[forwardKind(f)]} style={{ margin: 0, fontSize: 12 }}>{forwardKindLabel(forwardKind(f))}</Tag>
                  <code style={{ fontFamily: MONO_FONT, color: 'var(--color-text-secondary)' }}>
                    {forwardSummary(f)}
                  </code>
                </div>
                <Button size="small" type="text" danger icon={<StopOutlined />}
                  onClick={() => void handleStop(f.id)} aria-label={`停止端口转发 ${forwardCopyText(f)}`} />
              </div>
            ))}
          </div>
        )}

        {currentForwards.length === 0 && savedRules.length === 0 && otherForwards.length === 0 && (
          <Empty description="暂无转发，点击 + 创建" style={{ marginTop: 40 }} />
        )}
      </div>

      {/* 新建对话框 */}
      <Modal
        title="新建端口转发"
        open={addVisible}
        onOk={handleAdd}
        onCancel={() => { setAddVisible(false); setFormErrors({}) }}
        confirmLoading={submitting}
        okText="启动"
        cancelText="取消"
        destroyOnHidden
        mask={{ closable: false }}
      >
        <div style={{ marginTop: 12 }}>
          {/* 转发类型 */}
          <div style={{ marginBottom: 8, fontSize: 13, color: 'var(--color-text)' }}>转发类型</div>
          <Segmented
            block
            aria-label="转发类型"
            value={kind}
            onChange={value => handleKindChange(value as PortForwardKind)}
            options={KIND_OPTIONS}
          />
          <div style={{
            margin: '8px 0 14px',
            padding: '8px 10px',
            border: '1px solid var(--color-border)',
            borderRadius: 6,
            background: 'var(--color-bg-elevated)',
            fontSize: 12,
            lineHeight: 1.6,
            color: 'var(--color-text-secondary)',
          }}>
            <div>{kindDescription.description}</div>
            <div style={{ color: 'var(--color-text-tertiary)', fontFamily: MONO_FONT, marginTop: 2 }}>
              {kindDescription.example}
            </div>
          </div>

          {/* 常用预设（仅本地转发） */}
          {kind === 'local' && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 14, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 12, color: 'var(--color-text-tertiary)' }}>常用预设：</span>
              {PRESETS.map(p => (
                <Button
                  key={p.label}
                  size="small"
                  onClick={() => {
                    setRuleName(p.label)
                    setLocalPort(p.localPort)
                    setRemoteHost(p.remoteHost)
                    setRemotePort(p.remotePort)
                    setFormErrors({})
                  }}
                >
                  {p.label}
                </Button>
              ))}
            </div>
          )}

          <Field label="规则名称">
            <Input
              value={ruleName}
              onChange={e => setRuleName(e.target.value)}
              placeholder="可选，如 生产 MySQL"
              style={{ flex: 1 }}
              allowClear
            />
          </Field>

          {kind === 'local' && (
            <>
              <Field label="本地端口" hint="填 0 自动分配空闲端口" error={formErrors.localPort}>
                <InputNumber
                  min={0}
                  max={65535}
                  precision={0}
                  value={localPort}
                  onChange={v => {
                    setLocalPort(Number(v) || 0)
                    if (formErrors.localPort) setFormErrors(e => ({ ...e, localPort: undefined }))
                  }}
                  status={formErrors.localPort ? 'error' : undefined}
                  aria-label="本地端口"
                  style={{ width: 140 }}
                />
              </Field>
              <Field label="远程主机" error={formErrors.remoteHost}>
                <Input
                  value={remoteHost}
                  onChange={e => {
                    setRemoteHost(e.target.value)
                    if (formErrors.remoteHost) setFormErrors(errs => ({ ...errs, remoteHost: undefined }))
                  }}
                  status={formErrors.remoteHost ? 'error' : undefined}
                  aria-label="远程主机"
                  placeholder="127.0.0.1"
                  style={{ flex: 1 }}
                  allowClear
                />
              </Field>
              <Field label="远程端口" error={formErrors.remotePort}>
                <InputNumber
                  min={1}
                  max={65535}
                  precision={0}
                  value={remotePort}
                  onChange={v => {
                    setRemotePort(Number(v) || 0)
                    if (formErrors.remotePort) setFormErrors(e => ({ ...e, remotePort: undefined }))
                  }}
                  status={formErrors.remotePort ? 'error' : undefined}
                  aria-label="远程端口"
                  style={{ width: 140 }}
                />
              </Field>
            </>
          )}

          {kind === 'remote' && (
            <>
              <Field
                label="远端监听地址"
                hint="127.0.0.1 仅服务器本机可访问；0.0.0.0 会监听所有网卡，注意暴露风险"
                error={formErrors.listenHost}
              >
                <Input
                  value={listenHost}
                  onChange={e => {
                    setListenHost(e.target.value)
                    if (formErrors.listenHost) setFormErrors(errs => ({ ...errs, listenHost: undefined }))
                  }}
                  status={formErrors.listenHost ? 'error' : undefined}
                  aria-label="远端监听地址"
                  placeholder="127.0.0.1"
                  style={{ flex: 1 }}
                  allowClear
                />
              </Field>
              <Field
                label="远端监听端口"
                hint="填 0 让服务器自动分配；服务器 sshd 需开启 AllowTcpForwarding yes"
                error={formErrors.listenPort}
              >
                <InputNumber
                  min={0}
                  max={65535}
                  precision={0}
                  value={listenPort}
                  onChange={v => {
                    setListenPort(Number(v) || 0)
                    if (formErrors.listenPort) setFormErrors(e => ({ ...e, listenPort: undefined }))
                  }}
                  status={formErrors.listenPort ? 'error' : undefined}
                  aria-label="远端监听端口"
                  style={{ width: 140 }}
                />
              </Field>
              <Field
                label="本机目标地址"
                hint="目标服务在运行本客户端的机器上（通常 127.0.0.1）"
                error={formErrors.targetHost}
              >
                <Input
                  value={targetHost}
                  onChange={e => {
                    setTargetHost(e.target.value)
                    if (formErrors.targetHost) setFormErrors(errs => ({ ...errs, targetHost: undefined }))
                  }}
                  status={formErrors.targetHost ? 'error' : undefined}
                  aria-label="本机目标地址"
                  placeholder="127.0.0.1"
                  style={{ flex: 1 }}
                  allowClear
                />
              </Field>
              <Field label="本机目标端口" error={formErrors.targetPort}>
                <InputNumber
                  min={1}
                  max={65535}
                  precision={0}
                  value={targetPort}
                  onChange={v => {
                    setTargetPort(Number(v) || 0)
                    if (formErrors.targetPort) setFormErrors(e => ({ ...e, targetPort: undefined }))
                  }}
                  status={formErrors.targetPort ? 'error' : undefined}
                  aria-label="本机目标端口"
                  style={{ width: 140 }}
                />
              </Field>
            </>
          )}

          {kind === 'dynamic' && (
            <Field
              label="本地端口"
              hint="填 0 自动分配；启动后把浏览器/应用的 SOCKS5 代理设为 127.0.0.1:<端口>（无认证，仅监听本机）"
              error={formErrors.localPort}
            >
              <InputNumber
                min={0}
                max={65535}
                precision={0}
                value={localPort}
                onChange={v => {
                  setLocalPort(Number(v) || 0)
                  if (formErrors.localPort) setFormErrors(e => ({ ...e, localPort: undefined }))
                }}
                status={formErrors.localPort ? 'error' : undefined}
                aria-label="本地端口"
                style={{ width: 140 }}
              />
            </Field>
          )}

          <div style={{ display: 'flex', gap: 16, alignItems: 'center' }}>
            <Checkbox checked={saveRule} onChange={e => setSaveRule(e.target.checked)}>
              保存到当前主机
            </Checkbox>
            {saveRule && (
              <Checkbox checked={autoStart} onChange={e => setAutoStart(e.target.checked)}>
                连接时自动开启
              </Checkbox>
            )}
          </div>
        </div>
      </Modal>
    </div>
  )
}
