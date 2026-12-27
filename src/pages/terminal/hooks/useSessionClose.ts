/** 关闭会话 / 关闭连接：先释放会话持有的全部资源再更新 store。从 Terminal.tsx 原样抽出 */
import { useTerminalStore } from '../../../stores/terminalStore'
import type { GhostTextEngine } from '../../../utils/ghostTextEngine'
import { findPaneBySessionId, getAllSessions, hasSplitChildren } from '../../../utils/paneUtils'
import type { CommandTracker } from '../../../utils/shellOutputParser'
import { invoke } from '@tauri-apps/api/core'
import type { UnlistenFn } from '@tauri-apps/api/event'
import type { FitAddon } from '@xterm/addon-fit'
import type { SearchAddon } from '@xterm/addon-search'
import type { Terminal as XTerm } from '@xterm/xterm'
import type React from 'react'
import { useCallback } from 'react'

/** useSessionClose 需要的、由组件每次渲染提供的值（类型取自 Terminal.tsx 里原声明的类型）。名字与原组件里一致，函数体逐字保留 */
export interface SessionCloseDeps {
  commandTrackersRef: React.RefObject<{ [key: string]: CommandTracker; }>
  xtermDomRefs: React.RefObject<{ [key: string]: { screen: HTMLElement | null; }; }>
  writeQueueRef: React.RefObject<{ [key: string]: string; }>
  writeDrainingRef: React.RefObject<{ [key: string]: boolean; }>
  ghostEnginesRef: React.RefObject<{ [key: string]: GhostTextEngine; }>
  ghostRafIdRef: React.RefObject<{ [key: string]: number | null; }>
  unlistenersRef: React.RefObject<{ [key: string]: UnlistenFn; }>
  terminalInstances: React.RefObject<{ [key: string]: XTerm; }>
  disposeTerminal: (key: string) => void
  fitAddons: React.RefObject<{ [key: string]: FitAddon; }>
  searchAddons: React.RefObject<{ [key: string]: SearchAddon; }>
  resizeObserversRef: React.RefObject<{ [key: string]: ResizeObserver; }>
  initializedRef: React.RefObject<Set<string>>
  closeConnection: (connectionId: string) => void
  closePane: (connectionId: string, paneId: string) => void
  closeSessionInPane: (connectionId: string, paneId: string, sessionId: string) => void
  closeSession: (connectionId: string, sessionId: string) => void
  disconnectHandledRef: React.RefObject<Set<string>>
}

export function useSessionClose({
  commandTrackersRef,
  xtermDomRefs,
  writeQueueRef,
  writeDrainingRef,
  ghostEnginesRef,
  ghostRafIdRef,
  unlistenersRef,
  terminalInstances,
  disposeTerminal,
  fitAddons,
  searchAddons,
  resizeObserversRef,
  initializedRef,
  closeConnection,
  closePane,
  closeSessionInPane,
  closeSession,
  disconnectHandledRef,
}: SessionCloseDeps) {
  // 统一清理单个会话 key 持有的 ref（纯 delete + 可选 cancelAnimationFrame）。
  // 只收集「6 项会话级 ref」——这些项此前在 4 个关闭路径里重复手写，曾因漏写导致
  // handleCloseConnection 不对称清理、连接关闭后 ~118M 不释放（未取消的 rAF 持有 term 闭包）。
  // 注：terminalInstances/fitAddons/searchAddons/resizeObserversRef/unlistenersRef/initializedRef
  // 这些「需要先 dispose/unlisten/disconnect 再 delete」的项不在此处，各路径就地处理，避免掩盖副作用。
  // eslint-disable-next-line react-hooks/immutability -- xtermDomRefs 是 Terminal 创建并传入的 ref；规则只认识本作用域里 useRef 创建的 ref，在回调里修改传入的 ref 是安全的（与抽出前相同的代码）
  const cleanupSessionRef = useCallback((key: string) => {
    delete commandTrackersRef.current[key]
    // eslint-disable-next-line react-hooks/immutability -- xtermDomRefs 是 Terminal 创建并传入的 ref；规则只认识本作用域里 useRef 创建的 ref，在回调里修改传入的 ref 是安全的（与抽出前相同的代码）
    delete xtermDomRefs.current[key]
    delete writeQueueRef.current[key]
    delete writeDrainingRef.current[key]
    delete ghostEnginesRef.current[key]
    const ghostRafId = ghostRafIdRef.current[key]
    if (ghostRafId !== null && ghostRafId !== undefined) {
      cancelAnimationFrame(ghostRafId)
    }
    delete ghostRafIdRef.current[key]
  }, [commandTrackersRef, ghostEnginesRef, ghostRafIdRef, writeDrainingRef, writeQueueRef, xtermDomRefs])

  /**
   * 关闭会话时释放它持有的全部资源：事件监听、远端 shell、xterm 实例及其插件、ResizeObserver，
   * 以及命令追踪 / 命令提示等会话级 ref。关会话 / 关连接 / 关分屏三条路径共用——
   * 此前各写一份，曾因漏写导致连接关闭后约 118M 内存不释放
   */
  // eslint-disable-next-line react-hooks/immutability -- terminalInstances 是 Terminal 创建并传入的 ref；规则只认识本作用域里 useRef 创建的 ref，在回调里修改传入的 ref 是安全的（与抽出前相同的代码）
  const teardownSession = useCallback(async (key: string, shellId?: string | null) => {
    if (unlistenersRef.current[key]) {
      unlistenersRef.current[key]()
      delete unlistenersRef.current[key]
    }

    if (shellId) {
      await invoke(shellId.startsWith('local-') ? 'close_local_shell' : 'close_shell', { id: shellId }).catch(() => {})
    }

    if (terminalInstances.current[key]) {
      disposeTerminal(key)
      // eslint-disable-next-line react-hooks/immutability -- terminalInstances 是 Terminal 创建并传入的 ref；规则只认识本作用域里 useRef 创建的 ref，在回调里修改传入的 ref 是安全的（与抽出前相同的代码）
      delete terminalInstances.current[key]
    }
    // eslint-disable-next-line react-hooks/immutability -- fitAddons 是 Terminal 创建并传入的 ref；规则只认识本作用域里 useRef 创建的 ref，在回调里修改传入的 ref 是安全的（与抽出前相同的代码）
    delete fitAddons.current[key]
    // eslint-disable-next-line react-hooks/immutability -- searchAddons 是 Terminal 创建并传入的 ref；规则只认识本作用域里 useRef 创建的 ref，在回调里修改传入的 ref 是安全的（与抽出前相同的代码）
    delete searchAddons.current[key]
    const resizeObserver = resizeObserversRef.current[key]
    if (resizeObserver) {
      resizeObserver.disconnect()
    }
    delete resizeObserversRef.current[key]
    cleanupSessionRef(key)
    initializedRef.current.delete(key)
  }, [disposeTerminal, cleanupSessionRef, fitAddons, initializedRef, resizeObserversRef, searchAddons, terminalInstances, unlistenersRef])

  const handleCloseSession = useCallback(async (connId: string, sessId: string, paneId?: string) => {
    // 用 getState 实时读取：批量关闭（关所有/左侧/右侧/其他）时上一次关闭已改写 store，
    // 闭包里的 connectedConnections 是旧引用，会导致“最后一个会话”判断失准
    const conn = useTerminalStore.getState().connectedConnections.find(c => c.connectionId === connId)
    if (!conn) return

    const allSessions = getAllSessions(conn.rootPane)
    const sess = allSessions.find(s => s.id === sessId)
    // 目标会话已被关闭（如菜单打开期间被 agent/其他窗口关闭）时直接返回；
    // 否则下方"仅剩 1 个会话即断开连接"的分支会误杀剩下的无关会话
    if (!sess) return
    const key = `${connId}_${sessId}`

    await teardownSession(key, sess?.shellId)

    if (allSessions.length === 1) {
      await invoke('disconnect_ssh', { id: connId }).catch(() => {})
      closeConnection(connId)
    } else if (paneId) {
      const pane = findPaneBySessionId(conn.rootPane, sessId)
      if (pane && pane.sessions.length === 1 && hasSplitChildren(conn.rootPane)) {
        closePane(connId, paneId)
      } else {
        closeSessionInPane(connId, paneId, sessId)
      }
    } else {
      closeSession(connId, sessId)
    }
  }, [teardownSession, closeSession, closeConnection, closeSessionInPane, closePane])

  // eslint-disable-next-line react-hooks/immutability -- terminalInstances 是 Terminal 创建并传入的 ref；规则只认识本作用域里 useRef 创建的 ref，在回调里修改传入的 ref 是安全的（与抽出前相同的代码）
  const handleCloseConnection = useCallback(async (connId: string) => {
    const conn = useTerminalStore.getState().connectedConnections.find(c => c.connectionId === connId)
    if (!conn) return

    const allSessions = getAllSessions(conn.rootPane)
    for (const s of allSessions) {
      const key = `${connId}_${s.id}`
      
      await teardownSession(key, s.shellId)
    }

    await invoke('disconnect_ssh', { id: connId }).catch(() => {})
    closeConnection(connId)
    disconnectHandledRef.current.delete(connId)
  }, [teardownSession, closeConnection, disconnectHandledRef])
  return { handleCloseConnection, handleCloseSession, teardownSession }
}
