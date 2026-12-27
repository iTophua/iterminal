// 右侧重型面板懒加载：只有用户打开对应面板时才解析对应代码，减小启动内存。
// 经典布局的右侧面板与驾驶舱的工具抽屉共用这些声明
import { lazy } from 'react'

export const MonitorPanel = lazy(() => import('../../components/MonitorPanel'))
export const FileManagerPanel = lazy(() => import('../../components/FileManagerPanel'))
export const SnippetsPanel = lazy(() => import('../../components/SnippetsPanel'))
export const PortForwardPanel = lazy(() => import('../../components/PortForwardPanel'))
export const AiChatPanel = lazy(() => import('../../components/AiChatPanel'))
export const FormatViewerModal = lazy(() => import('../../components/FormatViewerModal'))
export const loadDockerPanel = () => import('../../components/DockerPanel')
export const DockerPanel = lazy(loadDockerPanel)
export const AiAssistantModal = lazy(() => import('../../components/AiAssistantModal'))
