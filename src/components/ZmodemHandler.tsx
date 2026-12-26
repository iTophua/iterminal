import { useEffect, useState } from 'react'
import { Button, Progress, Typography, App } from 'antd'
import { CloseOutlined, SwapOutlined } from '@ant-design/icons'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { open } from '@tauri-apps/plugin-dialog'

const { Text } = Typography

interface ZmodemRequestEvent {
  shell_id: string
  connection_id: string
  kind: 'receive' | 'send'
}

interface ZmodemProgressEvent {
  shell_id: string
  kind: 'receive' | 'send'
  file_name: string
  transferred: number
  total: number
  file_index: number
  total_files: number
}

interface ZmodemDoneEvent {
  shell_id: string
  kind: 'receive' | 'send'
  success: boolean
  cancelled: boolean
  files: string[]
  error?: string | null
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function ZmodemHandler() {
  const { message } = App.useApp()
  const [active, setActive] = useState<ZmodemProgressEvent | null>(null)

  useEffect(() => {
    let unlistenReq: (() => void) | null = null
    let unlistenProg: (() => void) | null = null
    let unlistenDone: (() => void) | null = null

    void listen<ZmodemRequestEvent>('zmodem-request', (event) => {
      // 选目录 / 选文件要 await，但 listen 的回调按约定返回 void：异步部分包成立即执行的函数。
      // 错误都在内部处理完，调用方也不需要等这个 Promise
      void (async () => {
        const { shell_id, kind } = event.payload
        try {
          if (kind === 'receive') {
            const dir = await open({
              directory: true,
              multiple: false,
              title: 'ZMODEM 接收：选择保存目录',
            })
            await invoke('zmodem_respond', {
              shellId: shell_id,
              paths: typeof dir === 'string' && dir ? [dir] : null,
            })
          } else {
            const selected = await open({
              multiple: true,
              directory: false,
              title: 'ZMODEM 发送：选择要上传的文件',
            })
            const paths = Array.isArray(selected)
              ? selected
              : typeof selected === 'string' && selected
                ? [selected]
                : null
            await invoke('zmodem_respond', { shellId: shell_id, paths })
          }
        } catch {
          await invoke('zmodem_respond', { shellId: shell_id, paths: null }).catch(() => {})
        }
      })()
    }).then((fn) => {
      unlistenReq = fn
    })

    void listen<ZmodemProgressEvent>('zmodem-progress', (event) => {
      setActive(event.payload)
    }).then((fn) => {
      unlistenProg = fn
    })

    void listen<ZmodemDoneEvent>('zmodem-done', (event) => {
      setActive(null)
      const { kind, success, cancelled, files, error } = event.payload
      const verb = kind === 'receive' ? '接收' : '发送'
      if (cancelled) {
        message.info(`已取消 ZMODEM ${verb}`)
      } else if (success) {
        message.success(
          files.length > 0
            ? `ZMODEM ${verb}完成：${files.join(', ')}`
            : `ZMODEM ${verb}完成`
        )
      } else {
        message.error(`ZMODEM ${verb}失败：${error || '未知错误'}`)
      }
    }).then((fn) => {
      unlistenDone = fn
    })

    return () => {
      unlistenReq?.()
      unlistenProg?.()
      unlistenDone?.()
    }
  }, [message])

  if (!active) return null

  const percent = active.total > 0 ? Math.min(100, Math.round((active.transferred * 100) / active.total)) : 0

  return (
    <div
      style={{
        position: 'fixed',
        right: 16,
        bottom: 16,
        width: 300,
        padding: '10px 12px',
        borderRadius: 10,
        background: 'var(--color-bg-container)',
        border: '1px solid var(--hairline-border)',
        boxShadow: '0 8px 24px rgba(0, 0, 0, 0.18)',
        zIndex: 1200,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, fontWeight: 600 }}>
          <SwapOutlined style={{ color: 'var(--color-primary)' }} />
          ZMODEM {active.kind === 'receive' ? '接收中' : '发送中'} ({active.file_index}/{active.total_files})
        </span>
        <Button
          type="text"
          size="small"
          icon={<CloseOutlined style={{ fontSize: 11 }} />}
          onClick={() => void invoke('zmodem_cancel', { shellId: active.shell_id })}
        />
      </div>
      <Text
        ellipsis
        style={{ display: 'block', fontSize: 12, color: 'var(--color-text)', marginBottom: 4 }}
      >
        {active.file_name}
      </Text>
      <Progress percent={percent} size="small" status="active" />
      <Text type="secondary" style={{ fontSize: 11 }}>
        {formatBytes(active.transferred)}
        {active.total > 0 ? ` / ${formatBytes(active.total)}` : ''}
      </Text>
    </div>
  )
}
