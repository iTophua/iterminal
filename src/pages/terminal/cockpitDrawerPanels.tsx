/**
 * 驾驶舱工具抽屉里的各面板：复用经典布局的面板组件，仅换宿主。
 * buildCockpitDrawerPanels 是纯构建函数，由 Terminal 放在 useMemo 里调用（依赖不变就不重建面板元素）；
 * 需要回调的两个面板（Docker / AI）由 Terminal 以组件 props 的形式传入元素
 */
import { Suspense } from 'react'
import type { ComponentProps, ReactNode } from 'react'
import type { CockpitDrawerTab } from './layouts/cockpit/ToolDrawer'
import { paletteShortcutLabel } from './shortcutDisplay'
import { MonitorPanel, FileManagerPanel, DockerPanel, PortForwardPanel, AiChatPanel } from './lazyPanels'

type DockerPanelProps = ComponentProps<typeof DockerPanel>
type AiChatPanelProps = ComponentProps<typeof AiChatPanel>

/** Docker 面板：工具抽屉的宿主版本（传 null 表示当前没有活动连接） */
export function CockpitDockerPanel({
  connectionId,
  onClose,
  aiEnabled,
  onRunCommand,
  onSendToAi,
}: {
  connectionId: string | null
  onClose: () => void
  aiEnabled: boolean
  onRunCommand: DockerPanelProps['onRunCommand']
  onSendToAi: DockerPanelProps['onSendToAi']
}) {
  return (
    <Suspense fallback={null}>
      <DockerPanel
        connectionId={connectionId}
        onClose={onClose}
        onRunCommand={onRunCommand}
        onSendToAi={aiEnabled ? onSendToAi : undefined}
      />
    </Suspense>
  )
}

/** AI 对话面板：工具抽屉的宿主版本 */
export function CockpitAiPanel({
  connectionId,
  onClose,
  initialText,
  onInsertCommand,
  onRunCommand,
  getTerminalContext,
}: {
  connectionId: string | null
  onClose: () => void
  initialText: AiChatPanelProps['initialText']
  onInsertCommand: AiChatPanelProps['onInsertCommand']
  onRunCommand: AiChatPanelProps['onRunCommand']
  getTerminalContext: AiChatPanelProps['getTerminalContext']
}) {
  return (
    <Suspense fallback={null}>
      <AiChatPanel
        connectionId={connectionId}
        onClose={onClose}
        initialText={initialText}
        onInsertCommand={onInsertCommand}
        onRunCommand={onRunCommand}
        getTerminalContext={getTerminalContext}
      />
    </Suspense>
  )
}

export interface CockpitDrawerPanelsArgs {
  activeConnectionId: string | null
  aiEnabled: boolean
  portForwardEnabled: boolean
  /** 关闭抽屉（各面板自带的关闭按钮） */
  closeDrawer: () => void
  /** Docker / AI 面板的元素，由 Terminal 用 CockpitDockerPanel / CockpitAiPanel 构造 */
  dockerPanel: ReactNode
  aiPanel: ReactNode
}

const hint = (text: string) => (
  <div style={{ padding: 16, color: 'var(--ck-t3, #5E6577)', fontSize: 12 }}>{text}</div>
)

export function buildCockpitDrawerPanels({
  activeConnectionId,
  aiEnabled,
  portForwardEnabled,
  closeDrawer,
  dockerPanel,
  aiPanel,
}: CockpitDrawerPanelsArgs): Partial<Record<CockpitDrawerTab, ReactNode>> {
  return {
    monitor: (
      <Suspense fallback={null}>
        <MonitorPanel visible connectionId={activeConnectionId || ''} onClose={closeDrawer} />
      </Suspense>
    ),
    files: activeConnectionId ? (
      <Suspense fallback={null}>
        <FileManagerPanel connectionId={activeConnectionId} visible hideCloseButton onClose={closeDrawer} />
      </Suspense>
    ) : hint(`没有活动连接，先用 ${paletteShortcutLabel()} 或连接管理连接主机`),
    docker: activeConnectionId ? dockerPanel : hint(`没有活动连接，先用 ${paletteShortcutLabel()} 或连接管理连接主机`),
    ports: !activeConnectionId
      ? hint(`没有活动连接，先用 ${paletteShortcutLabel()} 或连接管理连接主机`)
      : portForwardEnabled ? (
        <Suspense fallback={null}>
          <PortForwardPanel connectionId={activeConnectionId} onClose={closeDrawer} />
        </Suspense>
      ) : hint('端口转发当前不可用'),
    ai: aiEnabled ? aiPanel : hint('AI 助手当前不可用'),
  }
}
