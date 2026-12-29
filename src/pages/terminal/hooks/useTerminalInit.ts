/** 终端初始化：为每个可见会话创建 xterm 实例、挂事件监听（输出 / 输入 / 右键 / 链接 / 调整尺寸）、命令追踪与命令提示，以及把已有实例搬回新容器。刻意按会话签名触发（每个会话只初始化一次）。从 Terminal.tsx 原样抽出，函数体与依赖数组不变 */
import { findSuggestions } from '../../../services/historyService'
import { autoStartPortForwards } from '../../../services/portForward'
import { useHistoryStore } from '../../../stores/historyStore'
import { bottomGapOf, useTerminalActivityStore } from '../../../stores/terminalActivityStore'
import { ConnectedConnection, Session, ShortcutSettings, TerminalSettings, useTerminalStore } from '../../../stores/terminalStore'
import type { TerminalThemeColors } from '../../../types/theme'
import { GhostTextEngine } from '../../../utils/ghostTextEngine'
import { findPaneBySessionId, getAllSessions } from '../../../utils/paneUtils'
import { CommandTracker, createCommandTracker } from '../../../utils/shellOutputParser'
import { matchShortcut } from '../../../utils/shortcutUtils'
import { ensureBundledFontLoaded } from '../../../utils/terminalFont'
import { xtermDisplayOptions } from '../../../utils/terminalOptions'
import { decodeOsc52Payload, shouldAcceptOsc52 } from '../../../utils/terminalOsc52'
import { sanitizeTerminalTitle } from '../../../utils/terminalTitle'
import { findPathLinks, looksLikeFile, remoteDirname, resolveRemotePath, type PathLinkMatch } from '../../../utils/terminalPathLinks'
import { findSmartLinks, type SmartLink } from '../../../utils/terminalSmartLinks'
import { mountTerminalFilterView, reattachTerminalFilterView } from '../../../utils/terminalFilterOverlay'
import { mountTerminalRepeatFoldView, reattachTerminalRepeatFoldView } from '../../../utils/terminalRepeatFoldOverlay'
import { useFileEditStore } from '../../../stores/fileEditStore'
import { useMultiLineEditorStore } from '../../../stores/multiLineEditorStore'
import type { TerminalSearchResult } from '../../../utils/terminalSearch'
import { applyXtermImePatch } from '../../../utils/xtermImePatch'
import { getXtermCellMetrics, isAlternateBuffer } from '../../../utils/xtermMetrics'
import {
  blockSelectionText,
  clearBlockSelection,
  getBlockSelection,
  registerBlockSelectionCleanup,
  setBlockSelection,
  useTerminalBlockSelectionStore,
} from '../../../utils/terminalBlockSelection'
import type { CockpitDrawerTab } from '../layouts/cockpit/ToolDrawer'
import { listenShellOutput } from '../shellOutput'
import { captureCommandOutput, cursorBufferLine, fitQuietly, noteCommandStart, syncTerminalTopClip } from '../terminalHelpers'
import { invoke } from '@tauri-apps/api/core'
import type { UnlistenFn } from '@tauri-apps/api/event'
import { readText, writeText } from '@tauri-apps/plugin-clipboard-manager'
import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon } from '@xterm/addon-search'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { WebglAddon } from '@xterm/addon-webgl'
import { Terminal as XTerm } from '@xterm/xterm'
import type { MessageInstance } from 'antd/es/message/interface'
import type React from 'react'
import { useEffect } from 'react'

/** useTerminalInit 需要的、由组件每次渲染提供的值（类型取自 Terminal.tsx 里原声明的类型）。名字与原组件里一致，函数体逐字保留 */
export interface TerminalInitDeps {
  singleConnectionMode: boolean
  storeReady: boolean
  visibleSessions: Session[]
  connectedConnectionsRef: React.RefObject<ConnectedConnection[]>
  initializedRef: React.RefObject<Set<string>>
  setConnectionInitializing: (connectionId: string, initializing: boolean) => void
  shellIdsRef: React.RefObject<{ [key: string]: string; }>
  clearGhostText: (key: string) => void
  terminalInstances: React.RefObject<{ [key: string]: XTerm; }>
  terminalRefs: React.RefObject<{ [key: string]: HTMLDivElement | null; }>
  ghostTextElementsRef: React.RefObject<{ [key: string]: HTMLDivElement | null; }>
  commandHighlightElementsRef: React.RefObject<{ [key: string]: HTMLDivElement | null; }>
  resizeObserversRef: React.RefObject<{ [key: string]: ResizeObserver; }>
  fitAddons: React.RefObject<{ [key: string]: FitAddon; }>
  cellMetricsCacheRef: React.RefObject<{ [key: string]: { cellWidth: number; cellHeight: number; offsetX: number; screenOffsetTop: number; cols: number; rows: number; }; }>
  ghostEnginesRef: React.RefObject<{ [key: string]: GhostTextEngine; }>
  scheduleGhostRender: (key: string) => void
  terminalSettings: TerminalSettings
  cockpitMode: boolean
  cockpitFontSize: number
  currentThemeColors: TerminalThemeColors
  cmdStartTimesRef: React.RefObject<Record<string, number>>
  cmdStartsRef: React.RefObject<Record<string, { command: string; outputStart: number; }>>
  lastFailedRef: React.RefObject<Record<string, { exitCode: number; command: string; output: string; }>>
  cmdBadgeTimerRef: React.RefObject<NodeJS.Timeout | null>
  setCurrentPath: (connectionId: string, path: string) => void
  setCockpitDrawer: (value: React.SetStateAction<{ open: boolean; tab: CockpitDrawerTab; }>) => void
  setFileManagerVisible: (connectionId: string, visible: boolean) => void
  /** 智能链接（容器 ID / IP:端口 / user@host）被 Cmd/Ctrl+点击：弹出动作菜单 */
  openSmartLinkMenu: (sessionKey: string, link: SmartLink, x: number, y: number) => void
  /** 过滤视图里点「退出过滤」：只关掉过滤开关，保留搜索高亮 */
  exitTerminalFilter: () => void
  xtermDomRefs: React.RefObject<{ [key: string]: { screen: HTMLElement | null; }; }>
  mouseObserversRef: React.RefObject<Record<string, MutationObserver>>
  shortcutSettingsRef: React.RefObject<ShortcutSettings>
  enqueueWrite: (key: string, data: string) => void
  noteExternalWrite: (key: string, text: string, suppress?: boolean) => void
  message: MessageInstance
  showHistoryModal: (key: string) => void
  cycleGhostSuggestion: (key: string, direction: 1 | -1) => void
  toggleShortcutHelp: () => void
  broadcastEnabledRef: React.RefObject<boolean>
  handleReconnect: (connectionId: string, isManual?: boolean) => Promise<void>
  terminalSettingsRef: React.RefObject<TerminalSettings>
  commandTrackersRef: React.RefObject<{ [key: string]: CommandTracker; }>
  setSearchResult: (value: React.SetStateAction<TerminalSearchResult | null>) => void
  searchAddons: React.RefObject<{ [key: string]: SearchAddon; }>
  logSessionOutput: (key: string, chunk: string) => void
  addCommand: (connectionId: string, text: string) => Promise<void>
  unlistenersRef: React.RefObject<{ [key: string]: UnlistenFn; }>
  loadHistory: (connectionId: string) => Promise<void>
  importShellHistory: (connectionId: string) => Promise<void>
  messageRef: React.RefObject<MessageInstance>
  connectedConnections: ConnectedConnection[]
  activeConnectionId: string | null
  visibleSessionsKey: string
  paneStructureKey: string
  cockpitMinimizedKey: string
  activeSessionsSig: string
}

export function useTerminalInit({
  singleConnectionMode,
  storeReady,
  visibleSessions,
  connectedConnectionsRef,
  initializedRef,
  setConnectionInitializing,
  shellIdsRef,
  clearGhostText,
  terminalInstances,
  terminalRefs,
  ghostTextElementsRef,
  commandHighlightElementsRef,
  resizeObserversRef,
  fitAddons,
  cellMetricsCacheRef,
  ghostEnginesRef,
  scheduleGhostRender,
  terminalSettings,
  cockpitMode,
  cockpitFontSize,
  currentThemeColors,
  cmdStartTimesRef,
  cmdStartsRef,
  lastFailedRef,
  cmdBadgeTimerRef,
  setCurrentPath,
  setCockpitDrawer,
  setFileManagerVisible,
  openSmartLinkMenu,
  exitTerminalFilter,
  xtermDomRefs,
  mouseObserversRef,
  shortcutSettingsRef,
  enqueueWrite,
  noteExternalWrite,
  message,
  showHistoryModal,
  cycleGhostSuggestion,
  toggleShortcutHelp,
  broadcastEnabledRef,
  handleReconnect,
  terminalSettingsRef,
  commandTrackersRef,
  setSearchResult,
  searchAddons,
  logSessionOutput,
  addCommand,
  unlistenersRef,
  loadHistory,
  importShellHistory,
  messageRef,
  connectedConnections,
  activeConnectionId,
  visibleSessionsKey,
  paneStructureKey,
  cockpitMinimizedKey,
  activeSessionsSig,
}: TerminalInitDeps) {

  useEffect(() => {
    // 在 singleConnectionMode 下等待 store 数据准备好
    if (singleConnectionMode && !storeReady) {
      return
    }
    
    if (visibleSessions.length === 0) {
      return
    }

    const sessionsToInit = visibleSessions
    
    // setTimeout 确保 ref 回调已执行
    const timerId = setTimeout(() => {
      const checkConnectionInitialized = (connId: string) => {
        const conn = connectedConnectionsRef.current.find(c => c.connectionId === connId)
        if (!conn || !conn.initializing) return
        const allSessions = getAllSessions(conn.rootPane)
        const allDone = allSessions.every(s => {
          if (!s.shellId) return true
          if (initializedRef.current.has(`${connId}_${s.id}`)) return true
          // 藏在未激活的会话标签后面、还没建终端的，不算在「初始化中」里（见下面跳过初始化处）
          const pane = findPaneBySessionId(conn.rootPane, s.id)
          return !!pane && !!pane.activeSessionId && pane.activeSessionId !== s.id
        })
        if (allDone) {
          setConnectionInitializing(connId, false)
        }
      }

      for (const session of sessionsToInit) {
        if (!session.shellId) {
          continue
        }

        const key = `${session.connectionId}_${session.id}`
        const shellId = session.shellId
        const connId = session.connectionId

        if (initializedRef.current.has(key)) {
          // shellId 可能已在重连或恢复时更新，同步到 ref
          if (shellId && shellId !== shellIdsRef.current[key]) {
            shellIdsRef.current[key] = shellId
            // 新 shell：屏幕上的命令行与重连前的追踪无关，清掉命令提示状态
            clearGhostText(key)
          }

          const term = terminalInstances.current[key]
          const existingContainer = terminalRefs.current[key]

          if (term && existingContainer && term.element && !existingContainer.contains(term.element)) {
            existingContainer.innerHTML = ''
            existingContainer.appendChild(term.element)
            
            // 恢复 GhostTextOverlay 与命令行输入着色浮层
            const ghostOverlayElement = ghostTextElementsRef.current[key]
            if (ghostOverlayElement) {
              existingContainer.appendChild(ghostOverlayElement)
            }
            const commandHighlightElement = commandHighlightElementsRef.current[key]
            if (commandHighlightElement) {
              existingContainer.appendChild(commandHighlightElement)
            }
            // 过滤视图 / 重复行折叠浮层也挂在这个容器里，容器换了要重新挂回去
            reattachTerminalFilterView(key, existingContainer)
            reattachTerminalRepeatFoldView(key, existingContainer)
            
            // 恢复 ResizeObserver
            const existingObserver = resizeObserversRef.current[key]
            if (existingObserver) {
              try { existingObserver.disconnect() } catch { /* 观察器可能已随旧容器销毁，重复断开直接忽略 */ }
              delete resizeObserversRef.current[key]
            }
            let resizeTimer: ReturnType<typeof setTimeout> | null = null
            const resizeObserver = new ResizeObserver(() => {
              if (resizeTimer) clearTimeout(resizeTimer)
              resizeTimer = setTimeout(() => {
                // 容器可能已随窗口最小化/布局切换卸载：脱离文档或 0 尺寸时跳过 fit，避免把 PTY 缩成 2×1
                const el = terminalRefs.current[key]
                if (!el || !el.isConnected || el.clientWidth === 0 || el.clientHeight === 0) return
                const addon = fitAddons.current[key]
                if (addon) {
                  fitQuietly(addon)
                }
                // 清掉缓存的单元格尺寸；命令提示引擎按新布局重新定位，定位不了就不显示
                delete cellMetricsCacheRef.current[key]
                ghostEnginesRef.current[key]?.noteResize()
                scheduleGhostRender(key)
                resizeTimer = null
              }, 100)
            })
            resizeObserver.observe(existingContainer)
            resizeObserversRef.current[key] = resizeObserver
            
            requestAnimationFrame(() => {
              try {
                // 容器还没布局（宽度为 0）时不适配：xterm 最少给 2 列，PTY 会被改成 2 列；稍后的 ResizeObserver 会适配
                if (existingContainer.clientWidth > 0 && existingContainer.clientHeight > 0) fitQuietly(fitAddons.current[key])
                term.refresh(0, term.rows - 1)
                term.focus()
              } catch { /* 终端刚搬回新容器，尺寸未定时 fit / 聚焦会抛错；稍后的 ResizeObserver 会再适配 */ }
            })
          }
          checkConnectionInitialized(connId)
          continue
        }

        // 会话标签没被选中时容器没有尺寸，在这儿建终端只会等到超时。
        // 先跳过：切到这个标签时 activeSessionsSig 变化，这里会重跑再建
        const owner = connectedConnectionsRef.current.find(c => c.connectionId === connId)
        const ownerPane = owner ? findPaneBySessionId(owner.rootPane, session.id) : null
        if (ownerPane && ownerPane.activeSessionId && ownerPane.activeSessionId !== session.id) {
          checkConnectionInitialized(connId)
          continue
        }

        const container = terminalRefs.current[key]
        if (!container) {
          continue
        }

        const initTerminal = async () => {
          const waitForContainerSize = (): Promise<void> => {
            return new Promise((resolve, reject) => {
              let attempts = 0
              const maxAttempts = 100
              const checkSize = () => {
                const rect = container.getBoundingClientRect()
                if (rect.width > 0 && rect.height > 0) {
                  resolve()
                } else {
                  attempts++
                  if (attempts >= maxAttempts) {
                    reject(new Error(`Container size timeout: ${rect.width}x${rect.height}`))
                  } else {
                    requestAnimationFrame(checkSize)
                  }
                }
              }
              checkSize()
            })
          }

          try {
            await waitForContainerSize()
          } catch (err) {
            console.error('[Terminal] waitForContainerSize failed:', err)
            throw err
          }

          // 自带字体加载完再建终端：xterm 创建时按字体量字符格子的宽高，量早了会按回落字体的尺寸来
          await ensureBundledFontLoaded()

          const terminal = new XTerm({
            cursorBlink: terminalSettings.cursorBlink,
            fontSize: cockpitMode ? cockpitFontSize : terminalSettings.fontSize,
            // 行高用 xterm 默认值（1.0）：字体自带的行距已足够（14px 字约 18.5px 行高），
            // 再乘 1.2 会显得松散、单薄
            // 字体、字重、字距、光标样式、对比度等显示选项都在这里
            ...xtermDisplayOptions(terminalSettings),
            theme: { ...currentThemeColors, overviewRulerBorder: '#00000000' },
            convertEol: true,
            disableStdin: false,
            scrollback: terminalSettings.scrollback,
            macOptionIsMeta: true,
            // 搜索时的「高亮全部匹配」用到了 xterm 的装饰接口，它还标着 proposed，不开这个会直接抛错
            allowProposedApi: true,
            // 程序接管鼠标（vim / less / tmux 开了鼠标模式）时，按住 ⌥ 拖动仍然走普通选中。
            // 不开的话 ⌥+点击会被当成鼠标事件发给程序，这些程序里就没法用鼠标选文字
            macOptionClickForcesSelection: true,
            // fit 插件把这个宽度当作右侧预留、从可用宽度里扣掉（不设时：有回滚缓冲的话默认 14px，scrollback 为 0 时不预留）。与两套布局左侧的 8px padding
            // （经典容器 .term-inner、驾驶舱 cockpit.css 的 .ck-term-inner .xterm）相同，文本区左右对称
            overviewRuler: { width: 8 },
          })

          const fitAddon = new FitAddon()
          terminal.loadAddon(fitAddon)
          // 远端 shell 通过 OSC 0/2 上报窗口标题（常见为「user@host: 当前目录」或正在运行的命令）：
          // 同步到会话标题，多分屏 / 驾驶舱一眼能认出哪个窗口在跑什么
          terminal.onTitleChange((rawTitle) => {
            const clean = sanitizeTerminalTitle(rawTitle)
            if (clean) useTerminalStore.getState().updateSessionTitle(connId, session.id, clean)
          })
          // Shell 集成（OSC 133）：命令开始（C）时记下命令行所在位置，结束（D;退出码）时提示耗时。
          // 非零退出时把这条命令的输出留下来，角标上可以一键交给 AI 解释。
          // 序列由远端 shell 自己发出（precmd / preexec 钩子），这里只识别，不改远端配置
          terminal.parser.registerOscHandler(133, (data) => {
            if (!useTerminalStore.getState().terminalSettings.shellIntegration) return false
            const parts = data.split(';')
            const kind = parts[0]
            if (kind === 'C') {
              cmdStartTimesRef.current[key] = performance.now()
              const buf = terminal.buffer.active
              cmdStartsRef.current[key] = noteCommandStart(terminal, cursorBufferLine(buf))
            } else if (kind === 'D') {
              const start = cmdStartTimesRef.current[key]
              const cmdStart = cmdStartsRef.current[key]
              delete cmdStartTimesRef.current[key]
              delete cmdStartsRef.current[key]
              const durationMs = start ? Math.max(0, Math.round(performance.now() - start)) : 0
              const codeRaw = parts[1]
              const exitCode = codeRaw !== undefined && codeRaw !== '' && !Number.isNaN(Number(codeRaw)) ? Number(codeRaw) : null
              const failed = exitCode !== null && exitCode !== 0
              if (failed && cmdStart) {
                lastFailedRef.current[key] = {
                  exitCode,
                  command: cmdStart.command,
                  output: captureCommandOutput(terminal, cmdStart.outputStart),
                }
              }
              if (durationMs >= 100 || failed) {
                useTerminalActivityStore.getState().setCommandStatus({
                  sessionKey: key,
                  durationMs,
                  exitCode,
                  canAskAi: failed && !!lastFailedRef.current[key]?.output,
                })
                if (cmdBadgeTimerRef.current) clearTimeout(cmdBadgeTimerRef.current)
                // 成功的看一眼就够；失败的留久一点，来得及点「问 AI」
                cmdBadgeTimerRef.current = setTimeout(
                  () => useTerminalActivityStore.getState().setCommandStatus(null),
                  failed ? 30000 : 6000,
                )
              }
            }
            return true
          })

          // OSC 52：远端程序（tmux / vim 等）把复制的内容写进本机剪贴板。
          // 只响应写入；读取请求（负载为 "?"）不回应，不让远端程序读走本机剪贴板。
          // 只在本应用窗口处于前台、且这个终端正在接收输入时接受写入：
          // 后台标签 / 最小化窗口 / 别的分屏里跑的程序不该覆盖用户正在用的剪贴板
          terminal.parser.registerOscHandler(52, (data) => {
            if (!useTerminalStore.getState().terminalSettings.osc52Clipboard) return false
            const sep = data.indexOf(';')
            if (sep < 0) return true
            if (!shouldAcceptOsc52(terminal.element)) return true
            const text = decodeOsc52Payload(data.slice(sep + 1))
            if (text) writeText(text).catch(() => {})
            return true
          })

          // 终端链接检测：URL 自动识别，Cmd/Ctrl+点击用系统默认程序打开
          terminal.loadAddon(new WebLinksAddon())
          // 远程路径检测：绝对路径、~/、相对路径与 file:line:col（grep / 编译器报错）；
          // Cmd/Ctrl+点击：目录进入 SFTP；文件（或带行号）在右侧编辑器打开并定位到行列
          const openPathLink = async (match: PathLinkMatch) => {
            const cwd = useTerminalStore.getState().currentPaths[connId]
            let home: string | undefined
            if (match.path === '~' || match.path.startsWith('~/') || (!match.path.startsWith('/') && !cwd)) {
              try {
                home = await invoke<string>('get_remote_home_dir', { connectionId: connId })
              } catch {
                // 取不到远端 home 时退回根目录解析
              }
            }
            const full = resolveRemotePath(match.path, cwd, home)
            const fileLike = looksLikeFile(full)
            const openEditor = Boolean(match.line) || (match.kind !== 'absolute' && fileLike)
            const openFileManager = () => {
              if (useTerminalStore.getState().layoutMode === 'cockpit') {
                setCockpitDrawer({ open: true, tab: 'files' })
              } else {
                setFileManagerVisible(connId, true)
              }
            }
            if (openEditor) {
              setCurrentPath(connId, remoteDirname(full))
              openFileManager()
              useFileEditStore.getState().requestOpen(connId, full, match.line, match.column)
              return
            }
            // 目录或普通绝对路径：沿用原来的行为，定位到目录（文件则定位父目录）
            const dir = fileLike ? remoteDirname(full) : full
            setCurrentPath(connId, dir)
            openFileManager()
          }
          terminal.registerLinkProvider({
            provideLinks(bufferLineNumber, callback) {
              const line = terminal.buffer.active.getLine(bufferLineNumber - 1)
              if (!line) { callback(undefined); return }
              const text = line.translateToString(true)
              const links: Array<{ range: { start: { x: number; y: number }; end: { x: number; y: number } }; text: string; activate: (e: MouseEvent, t: string) => void }> = []
              const occupied: Array<[number, number]> = []
              const addLink = (text: string, index: number, activate: (e: MouseEvent) => void) => {
                links.push({
                  range: { start: { x: index + 1, y: bufferLineNumber }, end: { x: index + text.length, y: bufferLineNumber } },
                  text,
                  activate: (event) => {
                    if (!event.metaKey && !event.ctrlKey) return
                    activate(event)
                  },
                })
              }
              for (const match of findPathLinks(text)) {
                occupied.push([match.index, match.index + match.text.length])
                addLink(match.text, match.index, () => { void openPathLink(match) })
              }
              // 容器 ID / IP:端口 / user@host：点击弹动作菜单（不与路径链接重叠）
              for (const match of findSmartLinks(text)) {
                const end = match.index + match.text.length
                if (occupied.some(([s, e]) => match.index < e && end > s)) continue
                occupied.push([match.index, end])
                addLink(match.text, match.index, (event) => {
                  openSmartLinkMenu(key, match, event.clientX, event.clientY)
                })
              }
              links.sort((a, b) => a.range.start.x - b.range.start.x)
              callback(links.length > 0 ? links : undefined)
            },
          })
          
          const ghostOverlayElement = ghostTextElementsRef.current[key]
          
          container.innerHTML = ''
          terminal.open(container)

          // 加载 WebGL 渲染器：GPU 加速，大幅降低光标闪烁/高频输出时的 CPU。
          // 必须在 open 之后加载。某些环境（远程桌面/旧 GPU）可能不支持 WebGL，
          // 失败时静默降级到默认 DOM 渲染器（不影响功能）。
          try {
            terminal.loadAddon(new WebglAddon())
          } catch (e) {
            console.warn('[Terminal] WebGL renderer unavailable, fallback to DOM renderer:', e)
          }

          // 应用 xterm IME keyCode=229 丢字符补丁（必须在 open 后，_core 已初始化）
          applyXtermImePatch(terminal)

          const xtermScreenEl = terminal.element?.querySelector('.xterm-screen') as HTMLElement | null
          if (xtermScreenEl) {
            xtermDomRefs.current[key] = { screen: xtermScreenEl }
          }

          // xterm 在程序开启 / 关闭鼠标模式时，会给根节点加上 / 去掉 enable-mouse-events。
          // 监听这个类名，驱动「鼠标已交给当前程序」的提示
          if (terminal.element) {
            const xtermRoot = terminal.element
            const syncMouse = () => {
              useTerminalActivityStore.getState().setMouseCaptured(key, xtermRoot.classList.contains('enable-mouse-events'))
            }
            const mouseObserver = new MutationObserver(syncMouse)
            mouseObserver.observe(xtermRoot, { attributes: true, attributeFilter: ['class'] })
            mouseObserversRef.current[key] = mouseObserver
            syncMouse()
          }
          
          if (ghostOverlayElement) {
            container.appendChild(ghostOverlayElement)
          }
          // 命令行输入着色浮层：位置/样式由 Terminal 的 renderGhostText 每帧更新，这里只负责建节点挂进容器
          const commandHighlightElement = document.createElement('div')
          commandHighlightElement.className = 'command-highlight-overlay'
          commandHighlightElement.setAttribute('aria-hidden', 'true')
          commandHighlightElement.style.position = 'absolute'
          commandHighlightElement.style.top = '0px'
          commandHighlightElement.style.left = '0px'
          commandHighlightElement.style.pointerEvents = 'none'
          commandHighlightElement.style.zIndex = '999'
          commandHighlightElement.style.whiteSpace = 'pre'
          commandHighlightElement.style.display = 'none'
          commandHighlightElement.style.overflow = 'visible'
          commandHighlightElement.style.transform = 'translateY(-0.02em)'
          container.appendChild(commandHighlightElement)
          commandHighlightElementsRef.current[key] = commandHighlightElement

          // 矩形（块）选择：Option/Alt + 拖动按列选区（供右键复制 / 保留颜色复制），浮层随滚动与尺寸更新
          const blockOverlay = document.createElement('div')
          blockOverlay.className = 'term-block-selection'
          blockOverlay.setAttribute('aria-hidden', 'true')
          container.appendChild(blockOverlay)

          const blockCellAt = (ev: MouseEvent): { row: number; col: number } | null => {
            if (!xtermScreenEl) return null
            const rect = xtermScreenEl.getBoundingClientRect()
            const precise = getXtermCellMetrics(terminal, xtermScreenEl)
            const cellW = precise?.cellWidth ?? rect.width / Math.max(1, terminal.cols)
            const cellH = precise?.cellHeight ?? rect.height / Math.max(1, terminal.rows)
            if (cellW <= 0 || cellH <= 0) return null
            const col = Math.max(0, Math.min(terminal.cols - 1, Math.floor((ev.clientX - rect.left) / cellW)))
            const rowInViewport = Math.max(0, Math.min(terminal.rows - 1, Math.floor((ev.clientY - rect.top) / cellH)))
            return { row: terminal.buffer.active.viewportY + rowInViewport, col }
          }
          const renderBlockOverlay = () => {
            const sel = getBlockSelection(key)
            if (!sel || !xtermScreenEl) { blockOverlay.style.display = 'none'; return }
            const buf = terminal.buffer.active
            const vp = buf.viewportY
            const start = Math.max(sel.startRow, vp)
            const end = Math.min(sel.endRow, vp + terminal.rows)
            if (end <= start) { blockOverlay.style.display = 'none'; return }
            const screenRect = xtermScreenEl.getBoundingClientRect()
            const containerRect = container.getBoundingClientRect()
            const precise = getXtermCellMetrics(terminal, xtermScreenEl)
            const cellW = precise?.cellWidth ?? screenRect.width / Math.max(1, terminal.cols)
            const cellH = precise?.cellHeight ?? screenRect.height / Math.max(1, terminal.rows)
            blockOverlay.style.display = 'block'
            blockOverlay.style.left = `${screenRect.left - containerRect.left + sel.startCol * cellW}px`
            blockOverlay.style.top = `${screenRect.top - containerRect.top + (start - vp) * cellH}px`
            blockOverlay.style.width = `${Math.max(0, (sel.endCol - sel.startCol) * cellW)}px`
            blockOverlay.style.height = `${(end - start) * cellH}px`
          }
          const onBlockMouseDown = (ev: MouseEvent) => {
            if (ev.button !== 0) return
            if (!ev.altKey) {
              if (getBlockSelection(key)) clearBlockSelection(key)
              return
            }
            const anchor = blockCellAt(ev)
            if (!anchor) return
            ev.preventDefault()
            ev.stopPropagation()
            terminal.clearSelection()
            setBlockSelection(key, { startRow: anchor.row, endRow: anchor.row + 1, startCol: anchor.col, endCol: anchor.col + 1 })
            const onMove = (me: MouseEvent) => {
              const p = blockCellAt(me)
              if (!p) return
              setBlockSelection(key, {
                startRow: Math.min(anchor.row, p.row),
                endRow: Math.max(anchor.row, p.row) + 1,
                startCol: Math.min(anchor.col, p.col),
                endCol: Math.max(anchor.col, p.col) + 1,
              })
            }
            const onUp = () => {
              document.removeEventListener('mousemove', onMove, true)
              document.removeEventListener('mouseup', onUp, true)
              const sel = getBlockSelection(key)
              if (sel && terminalSettingsRef.current.copyOnSelect) {
                const text = blockSelectionText(terminal.buffer.active, sel)
                if (text) writeText(text).catch(err => console.error('复制失败:', err))
              }
            }
            document.addEventListener('mousemove', onMove, true)
            document.addEventListener('mouseup', onUp, true)
          }
          container.addEventListener('mousedown', onBlockMouseDown, true)
          const unsubBlockStore = useTerminalBlockSelectionStore.subscribe((state, prev) => {
            if (state.selections[key] !== prev.selections[key]) renderBlockOverlay()
          })
          const blockScrollDisposable = terminal.onScroll(() => renderBlockOverlay())
          const blockResizeDisposable = terminal.onResize(() => renderBlockOverlay())
          registerBlockSelectionCleanup(key, () => {
            unsubBlockStore()
            blockScrollDisposable.dispose()
            blockResizeDisposable.dispose()
            container.removeEventListener('mousedown', onBlockMouseDown, true)
            blockOverlay.remove()
          })

          // 过滤视图（只看匹配行）与重复行折叠（设置开关控制，默认关）浮层
          mountTerminalFilterView(terminal, container, key, { onExit: exitTerminalFilter })
          mountTerminalRepeatFoldView(terminal, container, key)

          const textarea = terminal.element?.querySelector('textarea')
          if (textarea) {
            textarea.addEventListener('paste', (e: Event) => {
              e.preventDefault()
              e.stopPropagation()
            }, true)
          }

          // 命令提示引擎：打通所有环境的命令历史（当前连接优先，归并全环境历史与各连接导入的服务器历史）
          const ghostEngine = new GhostTextEngine(terminal, {
            getSuggestions: input => {
              const { caches, importedHistory, globalCache } = useHistoryStore.getState()
              const otherImported = Array.from(importedHistory.entries())
                .filter(([id]) => id !== connId)
                .map(([, list]) => list)
              return findSuggestions(
                input,
                caches.get(connId),
                importedHistory.get(connId),
                globalCache,
                ...otherImported,
              )
            },
          })
          ghostEnginesRef.current[key] = ghostEngine

          terminal.attachCustomKeyEventHandler(event => {
            if (event.type !== 'keydown') return true
            
            const settings = shortcutSettingsRef.current

            // 多行命令编辑器：Cmd/Ctrl+Shift+Enter
            if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key === 'Enter') {
              event.preventDefault()
              useMultiLineEditorStore.getState().open(key)
              return false
            }

            if (matchShortcut(event, settings.splitHorizontal, true)) {
              return false
            }
            if (matchShortcut(event, settings.splitVertical, true)) {
              return false
            }
            if (matchShortcut(event, settings.newSession, true)) {
              return false
            }
            if (matchShortcut(event, settings.closeSession, true)) {
              return false
            }
            if (matchShortcut(event, settings.nextSession, true)) {
              return false
            }
            if (matchShortcut(event, settings.prevSession, true)) {
              return false
            }
            if (matchShortcut(event, settings.fullscreen, true)) {
              return false
            }
            
            if (matchShortcut(event, settings.clearScreen, true)) {
              terminal.clear()
              return false
            }
            
            if (matchShortcut(event, settings.copy, true)) {
              const block = getBlockSelection(key)
              const selection = block ? blockSelectionText(terminal.buffer.active, block) : terminal.getSelection()
              if (selection) {
                writeText(selection).catch(err => {
                  console.error('复制失败:', err)
                })
              }
              return false
            }
            
            if (matchShortcut(event, settings.paste, true)) {
              terminal.clearSelection()
              clearBlockSelection(key)
              readText().then(text => {
                if (text) {
                  const currentShellId = shellIdsRef.current[key]
                  if (currentShellId) {
                    // 走统一写入队列，与后续按键保持 FIFO，避免粘贴后立即输入产生乱序
                    enqueueWrite(key, text)
                    noteExternalWrite(key, text)
                  }
                }
              }).catch(err => {
                console.error('粘贴失败:', err)
                message.error('粘贴失败')
              })
              return false
            }
            
            if (matchShortcut(event, settings.showHistory, true)) {
              showHistoryModal(key)
              return false
            }
            
            if (matchShortcut(event, settings.nextSuggestion, true)) {
              if (ghostEngine.view) cycleGhostSuggestion(key, 1)
              return false
            }
            
            if (matchShortcut(event, settings.prevSuggestion, true)) {
              if (ghostEngine.view) cycleGhostSuggestion(key, -1)
              return false
            }

            if (matchShortcut(event, settings.shortcutHelp, true)) {
              event.preventDefault()
              toggleShortcutHelp()
              return false
            }

            return true
          })

          terminal.onData(data => {
            // 用户开始输入时清掉矩形选区（与 xterm 原生选区行为一致）
            if (getBlockSelection(key)) clearBlockSelection(key)
            // 人在这个终端里敲键：后台期间的未读输出自然已经看到
            useTerminalActivityStore.getState().markSeen(key)
            const [connId] = key.split('_')
            const conn = connectedConnectionsRef.current.find(c => c.connectionId === connId)

            // 输入广播：把输入同步发送到所有其它活跃终端。广播仅在 broadcast 开启时生效，
            // 且只复用 enqueueWrite（纯字符写入），ghost text/命令追踪始终只作用于源终端。
            // 只广播到「存在于 connectedConnections 且未断开/重连」的连接，
            // 避免广播到已关闭但 shellIdsRef 残留 key 的死会话。
            const broadcastData = (payload: string) => {
              if (!broadcastEnabledRef.current) return
              for (const otherKey of Object.keys(shellIdsRef.current)) {
                if (otherKey === key) continue
                const [otherConnId] = otherKey.split('_')
                const otherConn = connectedConnectionsRef.current.find(c => c.connectionId === otherConnId)
                if (!otherConn || otherConn.disconnected || otherConn.reconnecting) continue
                if (!shellIdsRef.current[otherKey]) continue
                enqueueWrite(otherKey, payload)
              }
            }

            if (conn?.disconnected && !conn.reconnecting) {
              if (data === '\r' || data === '\n') {
                void handleReconnect(connId)
              }
              return
            }

            if (conn?.reconnecting) {
              return
            }

            // 备用屏（vi/nano/less/tmux/man/top 等全屏程序）下不做命令提示：
            // 这些程序自己管理屏幕和按键，把它们的按键累积成 shell 输入会导致
            // 退出后误触发提示或在编辑器/分页器里闪现幽灵文本。
            if (isAlternateBuffer(terminal)) {
              // 仍在备用屏时清掉残留的 ghost 状态，避免回到普通屏后错位显示
              clearGhostText(key)
              enqueueWrite(key, data)
              broadcastData(data)
              return
            }

            // 命令提示引擎先处理按键（只做字符串运算）：返回 accept 时改为写入建议
            // （已输入部分 shell 那边已有，只补建议文本，且不广播）；返回 swallow 时吞掉不发给 shell。
            const action = terminalSettingsRef.current.commandSuggestions
              ? ghostEngine.handleInput(data)
              : ({ type: 'pass' } as const)
            if (action.type === 'swallow') {
              scheduleGhostRender(key)
              return
            }
            if (action.type === 'accept') {
              enqueueWrite(key, action.text)
              scheduleGhostRender(key)
              return
            }
            if (data === '\r' || data === '\n') {
              commandTrackersRef.current[key]?.clearPendingCommand()
            }

            // 提示的读屏、候选匹配和绘制都推迟到下一帧，见 scheduleGhostRender
            scheduleGhostRender(key)
            enqueueWrite(key, data)
            broadcastData(data)
          })

          terminal.onResize(({ cols, rows }) => {
            const currentShellId = shellIdsRef.current[key]
            if (currentShellId) {
              invoke(currentShellId.startsWith('local-') ? 'resize_local_shell' : 'resize_shell', { id: currentShellId, cols, rows }).catch(err => {
                console.error('调整终端大小失败:', err)
              })
            }
            // 行内容被重新折行后由 shell 重绘：提示先收起，重绘到达后再按已追踪的输入重新定位
            ghostEngine.noteResize()
            scheduleGhostRender(key)
          })

          terminal.onSelectionChange(() => {
            if (terminalSettingsRef.current.copyOnSelect && terminal.hasSelection()) {
              const selection = terminal.getSelection()
              if (selection) {
                writeText(selection).catch(err => {
                  console.error('复制失败:', err)
                })
              }
            }
          })

          terminal.onScroll(() => {
            // 是否停在底部变了（驱动「回到底部」按钮）
            useTerminalActivityStore.getState().setBottomGap(key, bottomGapOf(terminal))
            // 视口滚离底部时提示要隐藏，滚回底部后按光标位置重画
            scheduleGhostRender(key)
            // 滚动可能让最底下一行变成/不再是内容行，重新判断顶部裁切
            syncTerminalTopClip(terminal)
          })

          // 输出解析完（含清屏、换行滚屏、光标移动等）后按屏上最底下一行是否有内容决定顶部是否裁切
          terminal.onWriteParsed(() => {
            syncTerminalTopClip(terminal)
          })

          // xterm 6 没有焦点事件：监听它那个接收键盘输入的 textarea
          terminal.textarea?.addEventListener('focus', () => {
            useTerminalActivityStore.getState().markSeen(key)
          })

          // 缓冲区切换（normal <-> alternate）：进入 vi/nano/less/tmux 等全屏程序时
          // 主动清掉残留的 ghost 状态，避免提示浮层在编辑器/分页器里错位显示；
          // 回到 normal 时也重置输入起点，因为光标位置已变。
          // 备用屏与正常屏的行数策略不同（正常屏会把整数行余量多做一行从顶部裁掉，备用屏保持整行），
          // 切换时重新适配一次尺寸。返回的 disposable 由 terminal.dispose() 统一释放，无需手动管理。
          terminal.buffer.onBufferChange(() => {
            clearGhostText(key)
            fitQuietly(fitAddon)
          })

          terminalInstances.current[key] = terminal
          fitAddons.current[key] = fitAddon
          shellIdsRef.current[key] = shellId
          commandTrackersRef.current[key] = createCommandTracker()

          const searchAddon = new SearchAddon()
          // 高亮全部匹配时插件会回报「第几个 / 共几个」；匹配数超过高亮上限时 index 为 -1
          searchAddon.onDidChangeResults(e => {
            setSearchResult(e.resultIndex < 0 ? null : { sessionKey: key, index: e.resultIndex, total: e.resultCount })
          })
          terminal.loadAddon(searchAddon)
          searchAddons.current[key] = searchAddon


          let resizeTimer: ReturnType<typeof setTimeout> | null = null
          const resizeObserver = new ResizeObserver(() => {
            if (resizeTimer) {
              clearTimeout(resizeTimer)
            }
            resizeTimer = setTimeout(() => {
              // 同上：容器卸载/隐藏时跳过 fit
              const el = terminalRefs.current[key]
              if (!el || !el.isConnected || el.clientWidth === 0 || el.clientHeight === 0) return
              const addon = fitAddons.current[key]
              if (addon) {
                fitQuietly(addon)
              }
              // 同上：命令提示按新布局重新定位，定位不了就不显示
              delete cellMetricsCacheRef.current[key]
              ghostEngine.noteResize()
              scheduleGhostRender(key)
              resizeTimer = null
            }, 100)
          })
          resizeObserver.observe(container)
          resizeObserversRef.current[key] = resizeObserver

          requestAnimationFrame(() => {
            // 容器还没布局（宽度为 0）时不适配：xterm 最少给 2 列，PTY 会被改成 2 列；稍后的 ResizeObserver 会适配
            if (container.clientWidth > 0 && container.clientHeight > 0) fitQuietly(fitAddon)
            try { terminal.focus() } catch { /* 终端刚打开、尚未可聚焦时忽略 */ }
          })

          const unlisten = await listenShellOutput(shellId, {
            key,
            logSessionOutput,
            scheduleGhostRender,
            terminalInstances,
            terminalRefs,
            commandTrackersRef,
            addCommand,
            setCurrentPath,
          })
          unlistenersRef.current[key] = unlisten

          initializedRef.current.add(key)

          void loadHistory(connId)
          // 导入服务器上的 shell 历史（~/.bash_history 等）作为命令提示候选，只在设置开启时
          if (useTerminalStore.getState().terminalSettings.importServerHistory) {
            void importShellHistory(connId)
          }
          // 该主机勾选了「连接时自动开启」的端口转发规则
          if (!connId.startsWith('local-')) {
            void autoStartPortForwards(connId)
          }

          try {
            if (!shellId.startsWith('local-')) {
              await invoke('start_shell_reader', { id: shellId })
            }
          } catch (err) {
            console.error('启动终端读取器失败:', err)
            messageRef.current.error('启动终端失败，请重试')
          }
        }

        initTerminal().then(() => {
            checkConnectionInitialized(connId)
          }).catch(err => {
            const errorMsg = '终端初始化失败: ' + String(err)
            console.error('[Terminal] initTerminal failed for', key, ':', err)
            messageRef.current.error(errorMsg)
            setConnectionInitializing(connId, false)
          })
      }
    }, 0)

    return () => clearTimeout(timerId)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 刻意按会话签名触发（每个会话只初始化一次）：补上里面的回调会让 effect 在每次 store 变化时重跑。回调用到的最新状态都经 ref / getState 读取
  }, [connectedConnections.length, activeConnectionId, visibleSessionsKey, paneStructureKey, storeReady, singleConnectionMode, loadHistory, cockpitMode, cockpitFontSize, cockpitMinimizedKey, activeSessionsSig])
}
