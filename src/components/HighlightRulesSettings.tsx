import { useState } from 'react'
import { Button, Divider, Input, Modal, Select, Switch, Tooltip, Typography } from 'antd'
import { DeleteOutlined, PlusOutlined, UndoOutlined } from '@ant-design/icons'
import {
  HIGHLIGHT_COLOR_META,
  getHighlightRules,
  isHighlightEnabled,
  isValidRegexPattern,
  resetHighlightRules,
  saveHighlightRules,
  setHighlightEnabled,
  type HighlightColor,
  type HighlightRule,
} from '../utils/terminalHighlight'
import { isDockerTableHighlightEnabled, setDockerTableHighlightEnabled } from '../utils/dockerTableHighlight'

const { Text } = Typography

export default function HighlightRulesSettings() {
  const [enabled, setEnabled] = useState<boolean>(isHighlightEnabled)
  const [dockerPs, setDockerPs] = useState<boolean>(isDockerTableHighlightEnabled)
  const [rules, setRules] = useState<HighlightRule[]>(getHighlightRules)
  const [modalOpen, setModalOpen] = useState(false)
  const [name, setName] = useState('')
  const [pattern, setPattern] = useState('')
  const [color, setColor] = useState<HighlightColor>('red')
  const [bold, setBold] = useState(true)

  const handleToggleEnabled = (checked: boolean) => {
    setEnabled(checked)
    setHighlightEnabled(checked)
  }

  const handleToggleDockerPs = (checked: boolean) => {
    setDockerPs(checked)
    setDockerTableHighlightEnabled(checked)
  }

  const updateRules = (next: HighlightRule[]) => {
    setRules(next)
    saveHighlightRules(next)
  }

  const handleToggleRule = (id: string, checked: boolean) => {
    updateRules(rules.map(r => (r.id === id ? { ...r, enabled: checked } : r)))
  }

  const handleDeleteRule = (id: string) => {
    updateRules(rules.filter(r => r.id !== id))
  }

  const handleReset = () => {
    setRules(resetHighlightRules())
  }

  const patternValid = isValidRegexPattern(pattern)

  const handleAdd = () => {
    if (!patternValid) return
    const next: HighlightRule = {
      id: `hl-${Date.now()}`,
      name: name.trim() || pattern.trim().slice(0, 16),
      pattern: pattern.trim(),
      color,
      bold,
      enabled: true,
    }
    updateRules([...rules, next])
    setName('')
    setPattern('')
    setColor('red')
    setBold(true)
    setModalOpen(false)
  }

  return (
    <div style={{ marginTop: 20 }}>
      <Divider style={{ margin: '16px 0', borderColor: 'var(--hairline-border)' }} />

      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
        <div>
          <Text strong style={{ color: 'var(--color-text)' }}>关键字高亮</Text>
          <Text type="secondary" style={{ display: 'block', fontSize: 12, marginTop: 2 }}>
            自动高亮终端日志中的 ERROR / WARN / INFO / IP 等关键字（vim / top 等全屏程序自动跳过）
          </Text>
        </div>
        <Switch checked={enabled} onChange={handleToggleEnabled} />
      </div>

      {enabled && (
        <div style={{ marginTop: 12 }}>
          {/* docker 表格着色不是正则规则，单独一个开关，样式跟规则行一致 */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              padding: '6px 10px',
              marginBottom: 12,
              borderRadius: 6,
              background: 'var(--color-bg-elevated)',
              border: '1px solid var(--hairline-border)',
            }}
          >
            <div style={{ minWidth: 0, flex: 1 }}>
              <Text style={{ fontSize: 13, color: 'var(--color-text)', display: 'block' }}>命令输出语义着色</Text>
              <Text type="secondary" style={{ display: 'block', fontSize: 11, marginTop: 2, lineHeight: 1.5 }}>
                docker ps / kubectl get 表格按状态上色；git status、systemctl status、npm / pnpm 日志与带时间戳的日志级别按语义着色（沿用终端 16 色调色板，随主题适配）
              </Text>
            </div>
            <Switch size="small" checked={dockerPs} onChange={handleToggleDockerPs} />
          </div>

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
            <Text type="secondary" style={{ fontSize: 12 }}>高亮规则（{rules.length}）</Text>
            <div style={{ display: 'flex', gap: 6 }}>
              <Tooltip title="恢复默认规则">
                <Button size="small" icon={<UndoOutlined />} onClick={handleReset}>
                  恢复默认
                </Button>
              </Tooltip>
              <Button size="small" type="primary" icon={<PlusOutlined />} onClick={() => setModalOpen(true)}>
                添加规则
              </Button>
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {rules.map(rule => {
              const meta = HIGHLIGHT_COLOR_META[rule.color]
              return (
                <div
                  key={rule.id}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    padding: '6px 10px',
                    borderRadius: 6,
                    background: 'var(--color-bg-elevated)',
                    border: '1px solid var(--hairline-border)',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1 }}>
                    <span
                      style={{
                        width: 8,
                        height: 8,
                        borderRadius: '50%',
                        background: meta?.hex || '#888',
                        flexShrink: 0,
                      }}
                    />
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <Text
                        style={{
                          fontSize: 13,
                          fontWeight: rule.bold ? 600 : 400,
                          color: 'var(--color-text)',
                          display: 'block',
                        }}
                      >
                        {rule.name}
                      </Text>
                      <Text
                        type="secondary"
                        style={{
                          fontSize: 11,
                          fontFamily: 'monospace',
                          display: 'block',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {rule.pattern}
                      </Text>
                    </div>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                    <Switch
                      size="small"
                      checked={rule.enabled}
                      onChange={checked => handleToggleRule(rule.id, checked)}
                    />
                    <Button
                      type="text"
                      size="small"
                      danger
                      icon={<DeleteOutlined style={{ fontSize: 12 }} />}
                      onClick={() => handleDeleteRule(rule.id)}
                    />
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      )}

      <Modal
        title="添加关键字高亮规则"
        open={modalOpen}
        onOk={handleAdd}
        onCancel={() => setModalOpen(false)}
        okText="添加"
        cancelText="取消"
        okButtonProps={{ disabled: !patternValid }}
        width={420}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12, marginTop: 12 }}>
          <div>
            <Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 4 }}>规则名称</Text>
            <Input
              value={name}
              onChange={e => setName(e.target.value)}
              placeholder="例如：HTTP 5xx 错误"
            />
          </div>
          <div>
            <Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 4 }}>正则表达式（忽略大小写）</Text>
            <Input
              value={pattern}
              onChange={e => setPattern(e.target.value)}
              placeholder="例如：\b50[0-4]\b"
              status={pattern.trim() && !patternValid ? 'error' : undefined}
              style={{ fontFamily: 'monospace' }}
            />
            {pattern.trim() && !patternValid && (
              <Text type="danger" style={{ fontSize: 11 }}>正则表达式语法无效</Text>
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
            <div style={{ flex: 1 }}>
              <Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 4 }}>高亮颜色</Text>
              <Select
                style={{ width: '100%' }}
                value={color}
                onChange={setColor}
                options={Object.entries(HIGHLIGHT_COLOR_META).map(([key, meta]) => ({
                  value: key,
                  label: (
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      <span style={{ width: 8, height: 8, borderRadius: '50%', background: meta.hex, display: 'inline-block' }} />
                      <span>{meta.label}</span>
                    </span>
                  ),
                }))}
              />
            </div>
            <div>
              <Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 4 }}>加粗显示</Text>
              <Switch checked={bold} onChange={setBold} />
            </div>
          </div>
        </div>
      </Modal>
    </div>
  )
}
