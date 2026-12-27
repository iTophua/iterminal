/** MCP 活动监听：外部通过 MCP 执行的操作回显到对应连接的活动终端。从 Terminal.tsx 原样抽出 */
import type { ConnectedConnection } from '../../../stores/terminalStore'
import { getActiveSessionInPane } from '../../../utils/paneUtils'
import type { CommandTracker } from '../../../utils/shellOutputParser'
import { listen } from '@tauri-apps/api/event'
import type { Terminal as XTerm } from '@xterm/xterm'
import type React from 'react'
import { useEffect } from 'react'

/** useMcpActivity 需要的、由组件每次渲染提供的值（类型取自 Terminal.tsx 里原声明的类型）。名字与原组件里一致，函数体逐字保留 */
export interface McpActivityDeps {
  connectedConnectionsRef: React.RefObject<ConnectedConnection[]>
  terminalInstances: React.RefObject<{ [key: string]: XTerm; }>
  commandTrackersRef: React.RefObject<{ [key: string]: CommandTracker; }>
}

export function useMcpActivity({
  connectedConnectionsRef,
  terminalInstances,
  commandTrackersRef,
}: McpActivityDeps) {
  // MCP 活动监听：外部通过 iterminal-mcp-server 执行的操作（exec/文件操作）会 emit
  // mcp-activity 事件，这里把内容写到对应连接的活动终端 session，让用户能看到完整操作。
  useEffect(() => {
    const unlisten = listen<{ connectionId: string; text: string }>('mcp-activity', (event) => {
      const { connectionId, text } = event.payload
      const conn = connectedConnectionsRef.current.find(c => c.connectionId === connectionId)
      if (!conn) return
      // 写入该连接的活动 session（用户当前看到的 pane）
      const activeSess = getActiveSessionInPane(conn.rootPane)
      if (!activeSess) return
      const key = `${connectionId}_${activeSess.id}`
      const term = terminalInstances.current[key]
      if (term && text) {
        // 抑制命令追踪：MCP 写入的文本（如 "[MCP] $ cmd"）会混入终端缓冲区，
        // 紧随其后的真实 shell 提示符可能触发命令提取把 MCP 命令误存入历史。
        // 这里设置抑制标记，跳过接下来的命令提取周期。
        // （extractLastCommand 也已排除含 [MCP] 的行，这是双保险。）
        const tracker = commandTrackersRef.current[key]
        if (tracker) {
          tracker.suppressNext()
        }
        term.write(text)
      }
    })
    return () => { void unlisten.then(fn => fn()) }
  }, [commandTrackersRef, connectedConnectionsRef, terminalInstances])
}
