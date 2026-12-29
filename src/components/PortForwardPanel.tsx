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
} from '../services/portForward'
import { usePortForwardDraftStore } from '../stores/portForwardDraftStore'
import {
  KIND_OPTIONS,
  KIND_TAG_COLOR,
  KIND_DESCRIPTIONS,
  PRESETS,
  MONO_FONT,
  validatePortForwardForm,
  forwardKindLabel,
  forwardSummary,
  forwardCopyText,
  ruleSummary,
  defaultRuleName,
  startParamsFromValues,
  savedRuleFieldsFromValues,
  startSuccessMessage,
  copyButtonLabel,
  firstFormError,
  type PortFormErrors,
  type PortForwardFormValues,
} from './portForwardForm'

// 表单校验 / 展示辅助函数的公共入口保持在面板文件上，既有引用（含测试）无需改动
export {
  validatePortForwardForm,
  forwardKindLabel,
  forwardSummary,
  forwardCopyText,
  ruleSummary,
  defaultRuleName,
  type PortFormErrors,
  type PortForwardFormValues,
  type PortForwardFormContext,
} from './portForwardForm'

interface PortForwardPanelProps {
  connectionId: string
  onClose: () => void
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

  // 终端输出里点 IP:端口「创建端口转发」：预填远程主机/端口并直接打开新建弹窗
  const portForwardDraft = usePortForwardDraftStore(s => s.draft)
  const clearPortForwardDraft = usePortForwardDraftStore(s => s.clearDraft)
  useEffect(() => {
    if (!portForwardDraft || portForwardDraft.connectionId !== connectionId) return
    setKind('local')
    // 小于 1024 的端口本机监听通常要 root，默认让系统自动分配本地端口更稳妥
    setLocalPort(portForwardDraft.port >= 1024 ? portForwardDraft.port : 0)
    setRemoteHost(portForwardDraft.host)
    setRemotePort(portForwardDraft.port)
    setRuleName('')
    setFormErrors({})
    setAddVisible(true)
    clearPortForwardDraft(portForwardDraft.nonce)
  }, [portForwardDraft, connectionId, clearPortForwardDraft])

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
            onChange={value => handleKindChange(value)}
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
