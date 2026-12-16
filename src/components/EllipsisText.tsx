import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'

/**
 * 单行省略的文本：只有真的被截断了才带 title，没截断就不弹原生悬停提示。
 * 要量得出宽度才判断得了，所以元素得是块级 / 行内块 / flex 子项；纯行内元素量不出来，按没截断处理。
 */
export function EllipsisText({ title, style, children }: { title: string; style?: CSSProperties; children: ReactNode }) {
  const ref = useRef<HTMLSpanElement>(null)
  const [truncated, setTruncated] = useState(false)

  useEffect(() => {
    const el = ref.current
    if (!el) return
    const update = () => setTruncated(el.scrollWidth > el.clientWidth + 1)
    update()
    if (typeof ResizeObserver === 'undefined') return
    // 卡片宽度会随窗口、侧栏伸缩变，截断与否要跟着重新判断
    const observer = new ResizeObserver(update)
    observer.observe(el)
    return () => observer.disconnect()
  }, [title, children])

  return (
    <span
      ref={ref}
      title={truncated ? title : undefined}
      style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', ...style }}
    >
      {children}
    </span>
  )
}
