/**
 * 多行命令编辑器浮层：Shift+Enter 换行、Enter 发送（Cmd/Ctrl+Enter 也可以）、Esc 取消。
 * 复杂 heredoc / 长 docker、kubectl 命令先在这里编辑（语法高亮 + 括号匹配），发送走终端写入队列。
 */
import { useCallback, useState } from 'react'
import { Button, Modal, Space } from 'antd'
import { SendOutlined } from '@ant-design/icons'
import CodeEditor from '../../../components/CodeEditor'

export interface MultiLineCommandEditorProps {
  onSend: (text: string) => void
  onClose: () => void
}

export function MultiLineCommandEditor({ onSend, onClose }: MultiLineCommandEditorProps) {
  const [text, setText] = useState('')

  const handleSend = useCallback(() => {
    if (!text.trim()) return
    onSend(text)
  }, [text, onSend])

  return (
    <Modal
      open
      centered
      title="多行命令编辑器"
      width={760}
      onCancel={onClose}
      destroyOnHidden
      footer={
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
          <span style={{ fontSize: 12, color: 'var(--color-text-tertiary)' }}>
            Shift+Enter 换行 · Enter 发送 · Esc 取消
          </span>
          <Space>
            <Button onClick={onClose}>取消</Button>
            <Button type="primary" icon={<SendOutlined />} onClick={handleSend} disabled={!text.trim()}>
              发送
            </Button>
          </Space>
        </div>
      }
    >
      <div
        style={{ height: 260, overflow: 'hidden' }}
        onKeyDownCapture={(e) => {
          // CodeMirror 的 Enter 绑定在编辑器内部处理，这里只拦 Esc；发送/换行由 CodeEditor 的 onSubmit 处理
          if (e.key === 'Escape') {
            e.preventDefault()
            e.stopPropagation()
            onClose()
          }
        }}
      >
        <CodeEditor
          value={text}
          onChange={setText}
          language="bash"
          onSubmit={handleSend}
          style={{ height: '100%', border: '1px solid var(--color-border)', borderRadius: 6 }}
        />
      </div>
    </Modal>
  )
}
