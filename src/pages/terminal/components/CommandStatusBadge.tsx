import { RobotOutlined } from '@ant-design/icons'
import { Button } from 'antd'
import { useTerminalActivityStore } from '../../../stores/terminalActivityStore'

function formatDuration(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`
}

/**
 * 命令结束后的轻提示（需要远端 shell 发出 OSC 133），贴在这个终端的右下角、「回到底部」上方：
 * 成功只显示耗时，几秒后消失；失败时可以点「问 AI」，把这条命令和输出交给 AI 助手。
 * 只有这条命令所在的终端渲染它。
 */
export function CommandStatusBadge({ sessionKey }: { sessionKey: string }) {
  const status = useTerminalActivityStore(s => (s.commandStatus?.sessionKey === sessionKey ? s.commandStatus : null))
  const askAi = useTerminalActivityStore(s => (s.commandStatus?.sessionKey === sessionKey ? s.askAi : null))
  if (!status) return null
  const failed = status.exitCode !== null && status.exitCode !== 0
  const clickable = failed && status.canAskAi && !!askAi
  return (
    <div
      className="term-cmd-badge"
      data-failed={failed || undefined}
      title={clickable ? '把这条命令和它的输出发给 AI 助手分析' : undefined}
    >
      <span>{failed ? `✕ exit ${status.exitCode}` : '✓'}</span>
      <span>{formatDuration(status.durationMs)}</span>
      {clickable && (
        <Button
          size="small"
          type="primary"
          icon={<RobotOutlined />}
          onClick={askAi!}
          style={{ height: 20, fontSize: 11, padding: '0 8px' }}
        >
          问 AI
        </Button>
      )}
    </div>
  )
}
