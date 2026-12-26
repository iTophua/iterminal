import { useState, useCallback, useEffect, useRef } from 'react'

interface ContextMenuState {
  x: number
  y: number
  visible: boolean
  sessionKey: string
}

export function useContextMenu() {
  const [contextMenu, setContextMenu] = useState<ContextMenuState>({
    x: 0,
    y: 0,
    visible: false,
    sessionKey: '',
  })
  // 菜单打开前键盘焦点在哪（通常是终端 textarea）：Esc 关闭菜单后还给它
  const previousFocusRef = useRef<HTMLElement | null>(null)

  const handleContextMenu = useCallback((e: React.MouseEvent, sessionKey: string) => {
    e.preventDefault()
    
    const menuWidth = 140
    const menuHeight = 250
    const padding = 8
    
    let x = e.clientX
    let y = e.clientY
    
    if (x + menuWidth + padding > window.innerWidth) {
      x = window.innerWidth - menuWidth - padding
    }
    if (y + menuHeight + padding > window.innerHeight) {
      y = window.innerHeight - menuHeight - padding
    }
    
    x = Math.max(padding, x)
    y = Math.max(padding, y)

    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null

    setContextMenu({
      x,
      y,
      visible: true,
      sessionKey,
    })
  }, [])

  const hideContextMenu = useCallback(() => {
    setContextMenu(prev => ({ ...prev, visible: false }))
  }, [])

  useEffect(() => {
    const handleMouseDown = (e: MouseEvent) => {
      if (contextMenu.visible) {
        const menuEl = document.getElementById('terminal-context-menu')
        if (menuEl && !menuEl.contains(e.target as Node)) {
          setTimeout(hideContextMenu, 0)
        }
      }
    }
    document.addEventListener('mousedown', handleMouseDown, true)
    return () => document.removeEventListener('mousedown', handleMouseDown, true)
  }, [contextMenu.visible, hideContextMenu])

  // 右键菜单键盘操作：↑↓ / Home / End 移动焦点，Enter / Space 触发，Esc 关闭并还焦点给终端
  useEffect(() => {
    if (!contextMenu.visible) return
    const handleKeyDown = (e: KeyboardEvent) => {
      const menuEl = document.getElementById('terminal-context-menu')
      if (!menuEl) return
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        hideContextMenu()
        const prev = previousFocusRef.current
        previousFocusRef.current = null
        if (prev?.isConnected) prev.focus()
        return
      }
      const items = Array.from(menuEl.querySelectorAll<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])'))
      if (items.length === 0) return
      const active = document.activeElement
      const currentIndex = active instanceof HTMLElement ? items.indexOf(active) : -1

      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
        e.preventDefault()
        e.stopPropagation()
        let nextIndex = 0
        if (e.key === 'ArrowDown') nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % items.length
        else if (e.key === 'ArrowUp') nextIndex = currentIndex < 0 ? items.length - 1 : (currentIndex - 1 + items.length) % items.length
        else if (e.key === 'End') nextIndex = items.length - 1
        items[nextIndex]?.focus()
        return
      }

      if ((e.key === 'Enter' || e.key === ' ') && currentIndex >= 0 && active instanceof HTMLElement && menuEl.contains(active)) {
        e.preventDefault()
        e.stopPropagation()
        active.click()
      }
    }
    window.addEventListener('keydown', handleKeyDown, true)
    return () => window.removeEventListener('keydown', handleKeyDown, true)
  }, [contextMenu.visible, hideContextMenu])

  return {
    contextMenu,
    handleContextMenu,
    hideContextMenu,
  }
}
