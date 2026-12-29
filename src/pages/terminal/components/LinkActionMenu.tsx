/**
 * 终端输出里智能链接（容器 ID / IP:端口 / user@host）的动作菜单（portal 到 body）。
 * 点击菜单外或按 Esc 关闭；位置已夹到窗口内。纯展示，动作由 Terminal 组装传入。
 */
import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'

export interface LinkActionMenuItem {
  key: string
  label: string
  icon?: ReactNode
  onClick: () => void
}

export interface LinkActionMenuProps {
  x: number
  y: number
  /** 链接类型说明，如「容器 ID」「IP:端口」 */
  kindLabel: string
  /** 识别到的原文 */
  title: string
  items: LinkActionMenuItem[]
  onClose: () => void
}

const MENU_WIDTH = 232
const ITEM_HEIGHT = 32

export function LinkActionMenu({ x, y, kindLabel, title, items, onClose }: LinkActionMenuProps) {
  const ref = useRef<HTMLDivElement>(null)
  const estHeight = 38 + items.length * ITEM_HEIGHT + 8
  const [pos, setPos] = useState(() => ({
    left: Math.max(8, Math.min(x, window.innerWidth - MENU_WIDTH - 8)),
    top: Math.max(8, Math.min(y, window.innerHeight - estHeight - 8)),
  }))

  // 实际高度（长命令换行时可能比估算高）量出来后再夹进窗口，避免菜单下半截跑出屏幕
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const left = Math.max(8, Math.min(x, window.innerWidth - rect.width - 8))
    const top = Math.max(8, Math.min(y, window.innerHeight - rect.height - 8))
    setPos(prev => (prev.left === left && prev.top === top ? prev : { left, top }))
  }, [x, y, items.length])

  useEffect(() => {
    const onMouseDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose()
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        onClose()
      }
    }
    const onResize = () => onClose()
    document.addEventListener('mousedown', onMouseDown, true)
    document.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('resize', onResize)
    return () => {
      document.removeEventListener('mousedown', onMouseDown, true)
      document.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('resize', onResize)
    }
  }, [onClose])

  // 打开就把焦点放到第一项：方向键 / 回车即可操作；关闭时把焦点还给原来的终端
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const first = ref.current?.querySelector<HTMLButtonElement>('button[role="menuitem"]')
    first?.focus()
    return () => {
      if (previous?.isConnected) previous.focus()
    }
  }, [])

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const buttons = Array.from(ref.current?.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]') ?? [])
    if (buttons.length === 0) return
    const idx = buttons.indexOf(document.activeElement as HTMLButtonElement)
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      buttons[idx < 0 ? 0 : (idx + 1) % buttons.length].focus()
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      buttons[idx < 0 ? buttons.length - 1 : (idx - 1 + buttons.length) % buttons.length].focus()
    } else if (e.key === 'Home') {
      e.preventDefault()
      buttons[0].focus()
    } else if (e.key === 'End') {
      e.preventDefault()
      buttons[buttons.length - 1].focus()
    }
  }

  return createPortal(
    <div
      ref={ref}
      id="terminal-link-action-menu"
      role="menu"
      aria-label="链接动作菜单"
      style={{
        position: 'fixed',
        left: pos.left,
        top: pos.top,
        zIndex: 1100,
        width: MENU_WIDTH,
        background: 'var(--color-bg-elevated)',
        border: '1px solid var(--color-border)',
        borderRadius: 6,
        boxShadow: 'var(--shadow-lg)',
        overflow: 'hidden',
        fontSize: 13,
      }}
      onClick={e => e.stopPropagation()}
      onMouseDown={e => e.stopPropagation()}
      onContextMenu={e => e.preventDefault()}
      onKeyDown={handleKeyDown}
    >
      <div
        style={{
          padding: '6px 12px 5px',
          borderBottom: '1px solid var(--color-border)',
          lineHeight: 1.4,
        }}
      >
        <div style={{ fontSize: 11, color: 'var(--color-text-tertiary)' }}>{kindLabel}</div>
        <div
          title={title}
          style={{
            fontSize: 12.5,
            color: 'var(--color-text)',
            fontFamily: 'ui-monospace, Menlo, monospace',
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
          }}
        >
          {title}
        </div>
      </div>
      <div style={{ padding: '4px 0' }}>
        {items.map(item => (
          <button
            key={item.key}
            type="button"
            role="menuitem"
            title={item.label}
            onClick={() => { item.onClick(); onClose() }}
            style={{
              width: '100%',
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              padding: '7px 12px',
              background: 'transparent',
              border: 'none',
              cursor: 'pointer',
              color: 'var(--color-text)',
              fontSize: 13,
              textAlign: 'left',
              lineHeight: 1.2,
            }}
            onMouseEnter={e => { e.currentTarget.style.background = 'var(--color-bg-spotlight)' }}
            onMouseLeave={e => { e.currentTarget.style.background = 'transparent' }}
            onFocus={e => { e.currentTarget.style.background = 'var(--color-bg-spotlight)' }}
            onBlur={e => { e.currentTarget.style.background = 'transparent' }}
          >
            {item.icon}
            {item.label}
          </button>
        ))}
      </div>
    </div>,
    document.body,
  )
}
