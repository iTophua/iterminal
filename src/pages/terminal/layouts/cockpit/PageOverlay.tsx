import { useEffect, type ReactNode } from 'react'
import { CloseOutlined } from '@ant-design/icons'

/**
 * 驾驶舱通用页面浮层：复用连接管理浮层的框架（遮罩 + 标题栏 + 滚动主体），
 * 承载经典布局的整页组件（传输管理、MCP 日志）。
 * 驾驶舱在终端页接管整个窗口、隐藏全局侧边栏，这两个页面没有侧栏入口，
 * 需要驾驶舱自己的入口（右侧工具栏 / ⌘K 命令面板）从这里打开。
 */
export function PageOverlay({
  title,
  onClose,
  children,
}: {
  title: string
  onClose: () => void
  children: ReactNode
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  return (
    <div className="ck-manage-mask" onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className="ck-manage" role="dialog" aria-label={title}>
        <div className="ck-manage-h">
          <b>{title}</b>
          <span className="ck-manage-sub" />
          <button className="ck-manage-x" onClick={onClose} title="关闭（Esc）" aria-label="关闭">
            <CloseOutlined style={{ fontSize: 13 }} />
          </button>
        </div>
        <div className="ck-manage-body">{children}</div>
      </div>
    </div>
  )
}
