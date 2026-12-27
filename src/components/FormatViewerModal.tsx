import { useMemo, useState } from 'react'
import { Modal, Button, Segmented, Space, Tag, Typography, App } from 'antd'
import { CopyOutlined, RobotOutlined, CodeOutlined } from '@ant-design/icons'
import { writeText } from '@tauri-apps/plugin-clipboard-manager'
import { clipSelection } from '../pages/terminal/terminalHelpers'

const { Text } = Typography

interface FormatViewerModalProps {
  visible: boolean
  rawText: string
  onClose: () => void
  onSendToAi?: (text: string) => void
}

type DetectedKind = 'json' | 'structured' | 'plain'

/**
 * 对非标准 JSON 的密集结构化日志（如 Erlang/Elixir tuple、嵌套花括号/方括号）做缩进分行，
 * 让一整坨单行报错瞬间可读。
 */
export function formatStructuredLog(input: string): string {
  let indent = 0
  let out = ''
  let inQuotes: '"' | "'" | null = null
  let escaped = false

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (escaped) {
      out += ch
      escaped = false
      continue
    }
    if (inQuotes) {
      out += ch
      if (ch === '\\') escaped = true
      else if (ch === inQuotes) inQuotes = null
      continue
    }
    // 单引号只在词边界上才算字符串开头（Erlang/Elixir 的 atom）：英文里的 don't / can't
    // 这种撇号紧跟在字母后面，不能当成引号，否则后面整段会被吞进字符串里不缩进
    if (ch === '"' || (ch === "'" && (i === 0 || !/[A-Za-z0-9]/.test(input[i - 1])))) {
      inQuotes = ch
      out += ch
      continue
    }
    if (ch === '{' || ch === '[') {
      const next = input[i + 1]
      if ((ch === '{' && next === '}') || (ch === '[' && next === ']')) {
        out += ch + next
        i++
        continue
      }
      indent++
      out += ch + '\n' + '  '.repeat(indent)
    } else if (ch === '}' || ch === ']') {
      indent = Math.max(0, indent - 1)
      out += '\n' + '  '.repeat(indent) + ch
    } else if (ch === ',') {
      out += ',\n' + '  '.repeat(indent)
      while (input[i + 1] === ' ') i++
    } else {
      out += ch
    }
  }
  return out
}

export function detectAndFormat(raw: string): { kind: DetectedKind; formatted: string } {
  const trimmed = raw.trim()
  if (!trimmed) return { kind: 'plain', formatted: '' }

  // 1. 整体就是合法 JSON
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      const parsed = JSON.parse(trimmed)
      return { kind: 'json', formatted: JSON.stringify(parsed, null, 2) }
    } catch {
      // fall through
    }
  }

  // 2. 日志行内嵌 JSON（例如 "2026-12-10 INFO {...}"）
  const firstBrace = trimmed.indexOf('{')
  const lastBrace = trimmed.lastIndexOf('}')
  if (firstBrace > 0 && lastBrace > firstBrace) {
    const candidate = trimmed.slice(firstBrace, lastBrace + 1)
    try {
      const parsed = JSON.parse(candidate)
      const prefix = trimmed.slice(0, firstBrace).trimEnd()
      const suffix = trimmed.slice(lastBrace + 1).trimStart()
      return {
        kind: 'json',
        formatted: [prefix, JSON.stringify(parsed, null, 2), suffix].filter(Boolean).join('\n'),
      }
    } catch {
      // fall through
    }
  }

  // 3. 含有较多嵌套花括号/方括号的结构化日志（如 Erlang/Elixir/Go/Rust Debug 输出）
  const braceCount = (trimmed.match(/[{}[\]]/g) || []).length
  if (braceCount >= 6) {
    return { kind: 'structured', formatted: formatStructuredLog(trimmed) }
  }

  return { kind: 'plain', formatted: trimmed }
}

export default function FormatViewerModal({
  visible,
  rawText,
  onClose,
  onSendToAi,
}: FormatViewerModalProps) {
  const { message } = App.useApp()
  const [mode, setMode] = useState<'formatted' | 'raw'>('formatted')

  const { kind, formatted } = useMemo(() => detectAndFormat(rawText), [rawText])
  const displayText = mode === 'formatted' ? formatted : rawText

  const kindLabel = kind === 'json' ? 'JSON' : kind === 'structured' ? '结构化日志' : '纯文本'
  const kindColor = kind === 'json' ? 'green' : kind === 'structured' ? 'cyan' : 'default'

  const handleCopy = async () => {
    try {
      await writeText(displayText)
      message.success('已复制')
    } catch {
      message.error('复制失败')
    }
  }

  return (
    <Modal
      open={visible}
      onCancel={onClose}
      width={780}
      title={
        <Space size={8}>
          <CodeOutlined style={{ color: 'var(--color-primary)' }} />
          <span>格式化查看</span>
          <Tag color={kindColor} style={{ margin: 0 }}>{kindLabel}</Tag>
          <Text type="secondary" style={{ fontSize: 12 }}>
            {rawText.length} 字符
          </Text>
        </Space>
      }
      footer={
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <Segmented
            size="small"
            value={mode}
            aria-label="查看模式"
            onChange={(v) => setMode(v as 'formatted' | 'raw')}
            options={[
              { label: '格式化', value: 'formatted' },
              { label: '原始文本', value: 'raw' },
            ]}
          />
          <Space>
            {onSendToAi && (
              <Button
                icon={<RobotOutlined />}
                onClick={() => {
                  // 弹窗里展示的是全文；交给 AI 的文本按选区上限截断
                  onSendToAi(clipSelection(rawText))
                  onClose()
                }}
              >
                交给 AI 分析
              </Button>
            )}
            <Button icon={<CopyOutlined />} onClick={handleCopy}>
              复制
            </Button>
            <Button type="primary" onClick={onClose}>
              关闭
            </Button>
          </Space>
        </div>
      }
    >
      <pre
        tabIndex={0}
        aria-label="格式化查看内容"
        style={{
          margin: 0,
          padding: 12,
          maxHeight: '62vh',
          overflow: 'auto',
          borderRadius: 8,
          background: 'var(--color-bg-base)',
          border: '1px solid var(--color-border)',
          color: 'var(--color-text)',
          fontFamily: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
          fontSize: 12,
          lineHeight: 1.55,
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
          userSelect: 'text',
        }}
      >
        {displayText}
      </pre>
    </Modal>
  )
}
