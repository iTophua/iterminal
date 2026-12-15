import { useEffect, useState, useCallback, useMemo } from 'react'
import { Button, Tooltip, Empty, Input, InputNumber, Modal, App, Tag, Popconfirm, Switch, Checkbox, Space } from 'antd'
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
  type PortForwardInfo,
  type SavedPortForwardRule,
} from '../services/portForward'

interface PortForwardPanelProps {
  connectionId: string
  onClose: () => void
}

const PRESETS = [
  { label: 'MySQL', localPort: 3306, remoteHost: '127.0.0.1', remotePort: 3306 },
  { label: 'Redis', localPort: 6379, remoteHost: '127.0.0.1', remotePort: 6379 },
  { label: 'PostgreSQL', localPort: 5432, remoteHost: '127.0.0.1', remotePort: 5432 },
  { label: 'Web 8080', localPort: 8080, remoteHost: '127.0.0.1', remotePort: 8080 },
]

export default function PortForwardPanel({ connectionId, onClose }: PortForwardPanelProps) {
  const { message } = App.useApp()
  const [forwards, setForwards] = useState<PortForwardInfo[]>([])
  const [savedRules, setSavedRules] = useState<SavedPortForwardRule[]>([])
  const [loading, setLoading] = useState(false)
  const [addVisible, setAddVisible] = useState(false)
  const [ruleName, setRuleName] = useState('')
  const [localPort, setLocalPort] = useState<number>(8080)
  const [remoteHost, setRemoteHost] = useState('127.0.0.1')
  const [remotePort, setRemotePort] = useState<number>(3306)
  const [saveRule, setSaveRule] = useState(true)
  const [autoStart, setAutoStart] = useState(false)
  const [submitting, setSubmitting] = useState(false)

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

  const currentForwards = useMemo(
    () => forwards.filter(f => f.connection_id === connectionId),
    [forwards, connectionId],
  )
  const otherForwards = useMemo(
    () => forwards.filter(f => f.connection_id !== connectionId),
    [forwards, connectionId],
  )

  const handleAdd = useCallback(async () => {
    if (!remoteHost.trim()) {
      message.warning('请输入远程主机')
      return
    }
    if (remotePort <= 0 || remotePort > 65535) {
      message.warning('远程端口无效')
      return
    }
    if (localPort < 0 || localPort > 65535) {
      message.warning('本地端口无效（0 表示随机分配）')
      return
    }
    setSubmitting(true)
    try {
      const info = await startPortForward({
        connectionId,
        localPort,
        remoteHost: remoteHost.trim(),
        remotePort,
      })
      if (saveRule) {
        savePortForwardRule({
          connectionId,
          name: ruleName.trim() || `${remoteHost.trim()}:${remotePort}`,
          localPort,
          remoteHost: remoteHost.trim(),
          remotePort,
          autoStart,
        })
      }
      message.success(`端口转发已启动（127.0.0.1:${info.local_port}）`)
      setAddVisible(false)
      setRuleName('')
      await load()
    } catch (err) {
      message.error(`启动失败: ${err}`)
    } finally {
      setSubmitting(false)
    }
  }, [connectionId, localPort, remoteHost, remotePort, saveRule, ruleName, autoStart, load, message])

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
      const info = await startPortForward({
        connectionId,
        localPort: rule.localPort,
        remoteHost: rule.remoteHost,
        remotePort: rule.remotePort,
      })
      message.success(`已启动（127.0.0.1:${info.local_port}）`)
      await load()
    } catch (err) {
      message.error(`启动失败: ${err}`)
    }
  }, [connectionId, load, message])

  const handleCopyAddress = useCallback(async (port: number) => {
    try {
      await writeText(`127.0.0.1:${port}`)
      message.success(`已复制 127.0.0.1:${port}`)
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

  const findRunningForRule = (rule: SavedPortForwardRule) =>
    currentForwards.find(
      f =>
        f.remote_host === rule.remoteHost &&
        f.remote_port === rule.remotePort &&
        (rule.localPort === 0 || f.local_port === rule.localPort),
    )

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
          {currentForwards.length > 0 && (
            <Tag color="green" style={{ margin: 0, fontSize: 10 }}>{currentForwards.length} 运行中</Tag>
          )}
        </span>
        <div style={{ display: 'flex', gap: 4 }}>
          <Tooltip title="刷新">
            <Button size="small" type="text" icon={<ReloadOutlined />} onClick={() => void load()} loading={loading} />
          </Tooltip>
          <Tooltip title="新建转发">
            <Button size="small" type="text" icon={<PlusOutlined />} onClick={() => setAddVisible(true)} />
          </Tooltip>
          <Tooltip title="关闭">
            <Button size="small" type="text" icon={<CloseOutlined />} onClick={onClose} />
          </Tooltip>
        </div>
      </div>

      {/* 说明 */}
      <div style={{ padding: '8px 12px', fontSize: 11, color: 'var(--color-text-tertiary)', borderBottom: '1px solid var(--color-border)', flexShrink: 0 }}>
        本地转发（ssh -L）：访问 127.0.0.1:本地端口 即等于访问远程主机:远程端口。
      </div>

      {/* 列表 */}
      <div style={{ flex: 1, overflow: 'auto', padding: '8px 12px' }}>
        {/* 当前主机运行中的转发 */}
        {currentForwards.length > 0 && (
          <div style={{ marginBottom: 12 }}>
            <div style={{ fontSize: 11, color: 'var(--color-text-tertiary)', marginBottom: 6 }}>当前连接 · 运行中</div>
            {currentForwards.map(f => (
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
                    <code style={{ fontSize: 12.5, color: 'var(--color-primary)', fontFamily: 'Menlo, Monaco, monospace' }}>
                      127.0.0.1:{f.local_port}
                    </code>
                    <LinkOutlined style={{ fontSize: 10, color: 'var(--color-text-tertiary)' }} />
                    <code style={{ fontSize: 12.5, color: 'var(--color-text)', fontFamily: 'Menlo, Monaco, monospace' }}>
                      {f.remote_host}:{f.remote_port}
                    </code>
                  </div>
                  <Tag color="green" style={{ margin: 0, fontSize: 10 }}>运行中</Tag>
                </div>
                <Space size={2}>
                  <Tooltip title="复制本地地址">
                    <Button size="small" type="text" icon={<CopyOutlined />} onClick={() => void handleCopyAddress(f.local_port)} />
                  </Tooltip>
                  <Tooltip title="在浏览器打开 http://127.0.0.1">
                    <Button size="small" type="text" icon={<GlobalOutlined />} onClick={() => void handleOpenBrowser(f.local_port)} />
                  </Tooltip>
                  <Popconfirm
                    title="停止此转发？"
                    onConfirm={() => void handleStop(f.id)}
                    okText="停止"
                    cancelText="取消"
                  >
                    <Tooltip title="停止">
                      <Button size="small" type="text" danger icon={<StopOutlined />} />
                    </Tooltip>
                  </Popconfirm>
                </Space>
              </div>
            ))}
          </div>
        )}

        {/* 当前主机已保存的规则 */}
        {savedRules.length > 0 && (
          <div style={{ marginBottom: 12 }}>
            <div style={{ fontSize: 11, color: 'var(--color-text-tertiary)', marginBottom: 6 }}>已保存规则（当前主机）</div>
            {savedRules.map(rule => {
              const running = findRunningForRule(rule)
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
                      <div style={{ fontSize: 12.5, fontWeight: 500, color: 'var(--color-text)' }}>
                        {rule.name}
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--color-text-tertiary)', fontFamily: 'Menlo, Monaco, monospace', marginTop: 2 }}>
                        :{rule.localPort === 0 ? '随机' : rule.localPort} → {rule.remoteHost}:{rule.remotePort}
                      </div>
                    </div>
                    <Space size={2}>
                      {running ? (
                        <Tooltip title="停止">
                          <Button size="small" type="text" danger icon={<StopOutlined />} onClick={() => void handleStop(running.id)} />
                        </Tooltip>
                      ) : (
                        <Tooltip title="启动">
                          <Button size="small" type="text" style={{ color: 'var(--color-primary)' }} icon={<PlayCircleOutlined />} onClick={() => void handleStartSavedRule(rule)} />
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
                        <Button size="small" type="text" danger icon={<DeleteOutlined />} />
                      </Popconfirm>
                    </Space>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: 6, fontSize: 11, color: 'var(--color-text-tertiary)' }}>
                    <span>连接时自动开启</span>
                    <Switch
                      size="small"
                      checked={rule.autoStart}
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
            <div style={{ fontSize: 11, color: 'var(--color-text-tertiary)', marginBottom: 6 }}>其他连接 · 运行中 ({otherForwards.length})</div>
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
                  fontSize: 12,
                }}
              >
                <code style={{ fontFamily: 'Menlo, Monaco, monospace', color: 'var(--color-text-secondary)' }}>
                  127.0.0.1:{f.local_port} → {f.remote_host}:{f.remote_port}
                </code>
                <Button size="small" type="text" danger icon={<StopOutlined />} onClick={() => void handleStop(f.id)} />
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
        onCancel={() => setAddVisible(false)}
        confirmLoading={submitting}
        okText="启动"
        cancelText="取消"
        destroyOnClose
      >
        <div style={{ marginTop: 12 }}>
          {/* 常用预设 */}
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
                }}
              >
                {p.label}
              </Button>
            ))}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
            <span style={{ fontSize: 13, width: 80 }}>规则名称</span>
            <Input
              value={ruleName}
              onChange={e => setRuleName(e.target.value)}
              placeholder="可选，如 生产 MySQL"
              style={{ flex: 1 }}
              allowClear
            />
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
            <span style={{ fontSize: 13, width: 80 }}>本地端口</span>
            <InputNumber
              min={0}
              max={65535}
              value={localPort}
              onChange={v => setLocalPort(Number(v) || 0)}
              style={{ width: 120 }}
            />
            <span style={{ fontSize: 12, color: 'var(--color-text-tertiary)' }}>填 0 自动分配空闲端口</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
            <span style={{ fontSize: 13, width: 80 }}>远程主机</span>
            <Input
              value={remoteHost}
              onChange={e => setRemoteHost(e.target.value)}
              placeholder="127.0.0.1"
              style={{ flex: 1 }}
              allowClear
            />
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 14 }}>
            <span style={{ fontSize: 13, width: 80 }}>远程端口</span>
            <InputNumber
              min={1}
              max={65535}
              value={remotePort}
              onChange={v => setRemotePort(Number(v) || 0)}
              style={{ width: 120 }}
            />
          </div>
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
