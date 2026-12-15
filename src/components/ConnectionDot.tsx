import { Typography } from 'antd'
import type { ConnectionColor } from '../types/shared'

export const CONNECTION_COLORS: { key: ConnectionColor; label: string }[] = [
  { key: 'red', label: '红' },
  { key: 'orange', label: '橙' },
  { key: 'yellow', label: '黄' },
  { key: 'green', label: '绿' },
  { key: 'cyan', label: '青' },
  { key: 'blue', label: '蓝' },
  { key: 'purple', label: '紫' },
  { key: 'pink', label: '粉' },
  { key: 'gray', label: '灰' },
]

/** 连接的颜色标记：标签、驾驶舱窗口标题、⌘K 列表里的色点。没设置颜色就不渲染 */
export function ConnectionDot({
  color,
  size = 8,
  className = '',
  style,
  title,
}: {
  color?: ConnectionColor | null
  size?: number
  className?: string
  style?: React.CSSProperties
  title?: string
}) {
  if (!color) return null
  return (
    <span
      className={`conn-dot ${className}`.trim()}
      data-color={color}
      style={{ width: size, height: size, flexShrink: 0, ...style }}
      title={title}
      aria-label={title}
    />
  )
}

/** 连接表单里的颜色选择：一排色点，点选中的那个再点一次取消 */
export function ConnectionColorPicker({
  value,
  onChange,
}: {
  value?: ConnectionColor
  onChange?: (color: ConnectionColor | undefined) => void
}) {
  return (
    <div className="conn-color-picker">
      {CONNECTION_COLORS.map(({ key, label }) => {
        const on = value === key
        return (
          <button
            key={key}
            type="button"
            className={`conn-color-opt${on ? ' on' : ''}`}
            title={on ? `${label}（再点一次取消）` : label}
            aria-label={`颜色：${label}`}
            aria-pressed={on}
            onClick={() => onChange?.(on ? undefined : key)}
          >
            <span className="conn-dot" data-color={key} />
          </button>
        )
      })}
      <Typography.Text type="secondary" style={{ fontSize: 12, marginLeft: 2 }}>
        多台主机并排时用颜色区分，不设置也行
      </Typography.Text>
    </div>
  )
}
