import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'

export interface TabContextMenuItem {
  key: string
  label: string
  icon?: React.ReactNode
  danger?: boolean
  disabled?: boolean
  onClick?: () => void
}

export type TabMenuEntry = TabContextMenuItem | { separator: true }

function isSeparator(entry: TabMenuEntry): entry is { separator: true } {
  return 'separator' in entry
}

/**
 * 连接 tab / 会话 tab 的右键菜单
 * 通用菜单容器：定位、越界回弹、点击外部/滚轮/Escape 关闭；
 * 打开后聚焦第一项，↑↓ / Home / End 移动，Enter / Space 触发。
 */
export function TabContextMenu({
  x,
  y,
  visible,
  items,
  onClose,
}: {
  x: number
  y: number
  visible: boolean
  items: TabMenuEntry[]
  onClose: () => void
}) {
  const menuRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState({ x, y })
  // 用 ref 拿最新的 onClose，避免调用方传内联箭头函数时每次重渲染都重跑菜单聚焦 effect
  // 渲染期不能写 ref：改在 layout effect 里同步，提交阶段就更新完，事件处理器读到的仍是最新的 onClose
  const onCloseRef = useRef(onClose)
  useLayoutEffect(() => {
    onCloseRef.current = onClose
  })

  useLayoutEffect(() => {
    if (!visible) return
    let nextX = x
    let nextY = y
    const el = menuRef.current
    if (el) {
      const rect = el.getBoundingClientRect()
      const padding = 8
      if (nextX + rect.width + padding > window.innerWidth) {
        nextX = Math.max(padding, window.innerWidth - rect.width - padding)
      }
      if (nextY + rect.height + padding > window.innerHeight) {
        nextY = Math.max(padding, window.innerHeight - rect.height - padding)
      }
    }
    setPos({ x: nextX, y: nextY })
  }, [visible, x, y, items])

  useEffect(() => {
    if (!visible) return
    // 记住菜单打开前的焦点，关闭时（仍在 DOM 里的话）还回去
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null

    const handleMouseDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onCloseRef.current()
      }
    }
    const handleWheel = () => onCloseRef.current()
    const handleKeyDown = (e: KeyboardEvent) => {
      const menu = menuRef.current
      if (!menu) return
      // 关闭并把焦点还给菜单打开前的元素（仍在 DOM 里的话）。
      // Esc / Enter / Tab 三条关闭路径都要还焦点：Enter 触发菜单项后若不还，
      // 焦点会落在已被移除的菜单项上，键盘用户下一次按键没有落点。
      const closeAndRestoreFocus = () => {
        onCloseRef.current()
        if (previousFocus?.isConnected) previousFocus.focus()
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        closeAndRestoreFocus()
        return
      }
      if (e.key === 'Tab') {
        closeAndRestoreFocus()
        return
      }
      const enabledItems = Array.from(menu.querySelectorAll<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])'))
      if (enabledItems.length === 0) return
      const activeIndex = enabledItems.indexOf(document.activeElement as HTMLElement)

      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
        e.preventDefault()
        e.stopPropagation()
        let nextIndex = 0
        if (e.key === 'ArrowDown') nextIndex = activeIndex < 0 ? 0 : (activeIndex + 1) % enabledItems.length
        else if (e.key === 'ArrowUp') nextIndex = activeIndex < 0 ? enabledItems.length - 1 : (activeIndex - 1 + enabledItems.length) % enabledItems.length
        else if (e.key === 'End') nextIndex = enabledItems.length - 1
        enabledItems[nextIndex]?.focus()
        return
      }
      if ((e.key === 'Enter' || e.key === ' ') && activeIndex >= 0) {
        e.preventDefault()
        e.stopPropagation()
        const item = enabledItems[activeIndex]
        // 先还焦点再触发动作：菜单项的 click 可能让菜单卸载，之后再 focus 就找不到落点
        closeAndRestoreFocus()
        item.click()
      }
    }
    // 捕获阶段监听，先于其它元素的 mousedown 处理（如终端选中）
    document.addEventListener('mousedown', handleMouseDown, true)
    document.addEventListener('wheel', handleWheel, { passive: true })
    document.addEventListener('keydown', handleKeyDown, true)

    // 打开后把焦点交给第一项，键盘可直接操作
    const raf = typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame(() => {
        const first = menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])')
        first?.focus()
      })
      : 0

    return () => {
      if (raf) cancelAnimationFrame(raf)
      document.removeEventListener('mousedown', handleMouseDown, true)
      document.removeEventListener('wheel', handleWheel, true)
      document.removeEventListener('keydown', handleKeyDown, true)
    }
  }, [visible])

  if (!visible) return null

  return (
    <div
      ref={menuRef}
      id="tab-context-menu"
      role="menu"
      aria-label="标签页菜单"
      style={{
        position: 'fixed',
        left: pos.x,
        top: pos.y,
        zIndex: 1100,
        background: 'var(--color-bg-elevated)',
        border: '1px solid var(--color-border)',
        borderRadius: 6,
        boxShadow: 'var(--shadow-lg)',
        overflow: 'hidden',
        minWidth: 160,
        fontSize: 13,
        padding: '3px 0',
        userSelect: 'none',
      }}
      onClick={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
    >
      {items.map((entry, index) => {
        if (isSeparator(entry)) {
          return <div key={`sep-${index}`} role="separator" style={{ height: 1, background: 'var(--color-border)', margin: '3px 0' }} />
        }
        return (
          <div
            key={entry.key}
            role="menuitem"
            tabIndex={-1}
            aria-disabled={entry.disabled || undefined}
            style={{
              padding: '5px 12px',
              cursor: entry.disabled ? 'default' : 'pointer',
              color: entry.disabled
                ? 'var(--color-text-quaternary)'
                : entry.danger
                  ? 'var(--color-error)'
                  : 'var(--color-text)',
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              opacity: entry.disabled ? 0.5 : 1,
              outline: 'none',
            }}
            onClick={() => {
              if (entry.disabled) return
              entry.onClick?.()
              onClose()
            }}
            onMouseEnter={(e) => {
              if (!entry.disabled) e.currentTarget.style.background = 'var(--color-bg-spotlight)'
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.background = 'transparent'
            }}
            onFocus={(e) => {
              if (!entry.disabled) {
                e.currentTarget.style.background = 'var(--color-bg-spotlight)'
                e.currentTarget.style.boxShadow = 'inset 2px 0 0 var(--color-primary)'
              }
            }}
            onBlur={(e) => {
              e.currentTarget.style.background = 'transparent'
              e.currentTarget.style.boxShadow = ''
            }}
          >
            {entry.icon ? <span style={{ fontSize: 12, display: 'inline-flex', width: 14 }}>{entry.icon}</span> : null}
            <span>{entry.label}</span>
          </div>
        )
      })}
    </div>
  )
}
