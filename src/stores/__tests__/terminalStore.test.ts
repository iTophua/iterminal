import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest'
import { useTerminalStore, Connection, DEFAULT_TERMINAL_SETTINGS, SplitPane } from '../terminalStore'

const mockLocalStorage = (() => {
  let store: Record<string, string> = {}
  return {
    getItem: vi.fn((key: string) => store[key] || null),
    setItem: vi.fn((key: string, value: string) => { store[key] = value }),
    removeItem: vi.fn((key: string) => { delete store[key] }),
    clear: vi.fn(() => { store = {} }),
  }
})()

Object.defineProperty(window, 'localStorage', { value: mockLocalStorage })

function countSessionsInPane(pane: SplitPane): number {
  if (pane.children) {
    return pane.children.reduce((sum, child) => sum + countSessionsInPane(child), 0)
  }
  return pane.sessions.length
}

describe('terminalStore', () => {
  const mockConnection: Connection = {
    id: 'conn-1',
    name: 'Test Server',
    host: '192.168.1.1',
    port: 22,
    username: 'root',
    password: 'secret',
    group: 'Production',
    tags: ['tag1'],
    status: 'offline',
  }

  beforeEach(() => {
    mockLocalStorage.clear()
    vi.clearAllMocks()
    useTerminalStore.setState({
      connectedConnections: [],
      activeConnectionId: null,
      connectionSplitIds: [],
      connectionSplitDirection: 'horizontal',
      layoutMode: 'classic',
      cockpitTheme: 'force',
      cockpitWindowGeometry: {},
      cockpitConnectionGeometry: {},
      cockpitFocusKey: null,
      sidebarCollapsed: false,
      fileManagerVisible: {},
      transferManagerVisible: {},
      transferTasks: {},
      currentPaths: {},
      expandedKeys: {},
      terminalSettings: DEFAULT_TERMINAL_SETTINGS,
      settingsVisible: false,
      availableFonts: [],
      fontsLoading: false,
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  describe('addConnection', () => {
    it('should add a new connection with initial session', () => {
      const sessionId = useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      
      const state = useTerminalStore.getState()
      expect(state.connectedConnections).toHaveLength(1)
      expect(state.connectedConnections[0].connectionId).toBe('conn-1')
      expect(state.connectedConnections[0].rootPane.sessions).toHaveLength(1)
      expect(state.connectedConnections[0].rootPane.sessions[0].shellId).toBe('shell-1')
      expect(state.activeConnectionId).toBe('conn-1')
      expect(sessionId).toBeTruthy()
    })

    it('should set default path based on username', () => {
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      
      const state = useTerminalStore.getState()
      expect(state.currentPaths['conn-1']).toBe('/home/root')
    })
  })

  describe('addSession', () => {
    it('should add a new session to existing connection', () => {
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      
      const sessionId = useTerminalStore.getState().addSession('conn-1', 'shell-2')
      
      const state = useTerminalStore.getState()
      const conn = state.connectedConnections.find(c => c.connectionId === 'conn-1')
      expect(conn?.rootPane.sessions).toHaveLength(2)
      expect(conn?.rootPane.activeSessionId).toBe(sessionId)
    })

    it('should return empty string if connection not found', () => {
      const sessionId = useTerminalStore.getState().addSession('non-existent', 'shell-1')
      expect(sessionId).toBe('')
    })
  })

  describe('updateSessionTitle', () => {
    it('更新目标会话标题，其它会话与原标题不变；标题没变时不触发更新', () => {
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      const firstId = useTerminalStore.getState().connectedConnections[0].rootPane.sessions[0].id
      vi.useFakeTimers()
      vi.advanceTimersByTime(100)
      const secondId = useTerminalStore.getState().addSession('conn-1', 'shell-2')
      vi.useRealTimers()

      useTerminalStore.getState().updateSessionTitle('conn-1', secondId, 'admin@host: ~/app')
      const conn = useTerminalStore.getState().connectedConnections[0]
      expect(conn.rootPane.sessions.find(s => s.id === secondId)?.title).toBe('admin@host: ~/app')
      expect(conn.rootPane.sessions.find(s => s.id === firstId)?.title).toBe('会话1')

      const paneBefore = conn.rootPane
      useTerminalStore.getState().updateSessionTitle('conn-1', secondId, 'admin@host: ~/app')
      expect(useTerminalStore.getState().connectedConnections[0].rootPane).toBe(paneBefore)
    })

    it('分屏里的会话与不存在的会话', () => {
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      const firstId = useTerminalStore.getState().connectedConnections[0].rootPane.sessions[0].id
      useTerminalStore.getState().splitPane('conn-1', useTerminalStore.getState().connectedConnections[0].rootPane.id, 'horizontal', 'p2', 'shell-2')
      useTerminalStore.getState().updateSessionTitle('conn-1', 'p2', 'new title')
      const conn2 = useTerminalStore.getState().connectedConnections[0]
      const all = (conn2.rootPane.children ?? []).flatMap(c => [...c.sessions, ...(c.children ?? []).flatMap(cc => cc.sessions)])
      expect(all.find(s => s.id === 'p2')?.title).toBe('new title')
      // 相邻会话不受影响
      expect(all.find(s => s.id === firstId)?.title).toBe('会话1')
      // 空标题不覆盖原值；未知连接不报错
      useTerminalStore.getState().updateSessionTitle('conn-1', 'p2', '   ')
      const conn3 = useTerminalStore.getState().connectedConnections[0]
      const all3 = (conn3.rootPane.children ?? []).flatMap(c => [...c.sessions])
      expect(all3.find(s => s.id === 'p2')?.title).toBe('new title')
      useTerminalStore.getState().updateSessionTitle('nope', 'p2', 'x')
    })
  })

  describe('closeSession', () => {
    it('should remove session from connection', () => {
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      
      const stateBeforeAdd = useTerminalStore.getState()
      const firstSessionId = stateBeforeAdd.connectedConnections[0].rootPane.sessions[0].id
      
      vi.useFakeTimers()
      vi.advanceTimersByTime(100)
      const sessionId = useTerminalStore.getState().addSession('conn-1', 'shell-2')
      vi.useRealTimers()
      
      useTerminalStore.getState().closeSession('conn-1', sessionId)
      
      const state = useTerminalStore.getState()
      const conn = state.connectedConnections.find(c => c.connectionId === 'conn-1')
      expect(conn?.rootPane.sessions).toHaveLength(1)
      expect(conn?.rootPane.sessions[0].id).toBe(firstSessionId)
    })

    it('should remove entire connection when last session is closed', () => {
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      const state1 = useTerminalStore.getState()
      const sessionId = state1.connectedConnections[0].rootPane.sessions[0].id
      
      useTerminalStore.getState().closeSession('conn-1', sessionId)
      
      const state = useTerminalStore.getState()
      expect(state.connectedConnections).toHaveLength(0)
      expect(state.activeConnectionId).toBe(null)
    })

    it('should clean up related state when connection is removed', () => {
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      useTerminalStore.getState().setFileManagerVisible('conn-1', true)
      useTerminalStore.getState().setCurrentPath('conn-1', '/custom/path')
      
      const state1 = useTerminalStore.getState()
      const sessionId = state1.connectedConnections[0].rootPane.sessions[0].id
      useTerminalStore.getState().closeSession('conn-1', sessionId)
      
      const state = useTerminalStore.getState()
      expect(state.fileManagerVisible['conn-1']).toBeUndefined()
      expect(state.currentPaths['conn-1']).toBeUndefined()
    })
  })

  describe('closeConnection', () => {
    it('should remove connection and all related state', () => {
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      useTerminalStore.getState().setFileManagerVisible('conn-1', true)
      useTerminalStore.getState().setTransferManagerVisible('conn-1', true)
      
      useTerminalStore.getState().closeConnection('conn-1')
      
      const state = useTerminalStore.getState()
      expect(state.connectedConnections).toHaveLength(0)
      expect(state.activeConnectionId).toBe(null)
      expect(state.fileManagerVisible['conn-1']).toBeUndefined()
      expect(state.transferManagerVisible['conn-1']).toBeUndefined()
    })

    it('should switch active connection to another when closing current', () => {
      const conn2: Connection = { ...mockConnection, id: 'conn-2', name: 'Server 2' }
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      useTerminalStore.getState().addConnection(conn2, 'shell-2')
      
      useTerminalStore.getState().closeConnection('conn-1')
      
      const state = useTerminalStore.getState()
      expect(state.connectedConnections).toHaveLength(1)
      expect(state.activeConnectionId).toBe('conn-2')
    })
  })

  describe('setActiveConnection/setActiveSession', () => {
    it('should set active connection', () => {
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      
      useTerminalStore.getState().setActiveConnection('conn-1')
      
      expect(useTerminalStore.getState().activeConnectionId).toBe('conn-1')
    })

    it('should set active session and update connection', () => {
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      const sessionId = useTerminalStore.getState().addSession('conn-1', 'shell-2')
      
      useTerminalStore.getState().setActiveSession('conn-1', sessionId)
      
      const state = useTerminalStore.getState()
      expect(state.activeConnectionId).toBe('conn-1')
      const conn = state.connectedConnections.find(c => c.connectionId === 'conn-1')
      expect(conn?.rootPane.activeSessionId).toBe(sessionId)
    })
  })

  describe('getActiveSession', () => {
    it('should return active session', () => {
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      
      const session = useTerminalStore.getState().getActiveSession()
      
      expect(session).not.toBeNull()
      expect(session?.shellId).toBe('shell-1')
    })

    it('should return null when no active connection', () => {
      const session = useTerminalStore.getState().getActiveSession()
      expect(session).toBeNull()
    })
  })

  describe('reorderConnections', () => {
    it('should reorder connections', () => {
      const conn2: Connection = { ...mockConnection, id: 'conn-2' }
      const conn3: Connection = { ...mockConnection, id: 'conn-3' }
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      useTerminalStore.getState().addConnection(conn2, 'shell-2')
      useTerminalStore.getState().addConnection(conn3, 'shell-3')
      
      useTerminalStore.getState().reorderConnections(0, 2)
      
      const state = useTerminalStore.getState()
      expect(state.connectedConnections[0].connectionId).toBe('conn-2')
      expect(state.connectedConnections[1].connectionId).toBe('conn-3')
      expect(state.connectedConnections[2].connectionId).toBe('conn-1')
    })

    it('should handle invalid indices', () => {
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      
      useTerminalStore.getState().reorderConnections(-1, 0)
      useTerminalStore.getState().reorderConnections(0, 100)
      
      expect(useTerminalStore.getState().connectedConnections).toHaveLength(1)
    })
  })

  describe('transferTasks', () => {
    it('should add transfer task', () => {
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      
      const taskId = useTerminalStore.getState().addTransferTask('conn-1', {
        connectionId: 'conn-1',
        type: 'upload',
        localPath: '/local/file.txt',
        remotePath: '/remote/file.txt',
        fileName: 'file.txt',
        fileSize: 1024,
        transferred: 0,
        status: 'pending',
      })
      
      const state = useTerminalStore.getState()
      expect(state.transferTasks['conn-1']).toHaveLength(1)
      expect(state.transferTasks['conn-1'][0].id).toBe(taskId)
      expect(state.transferTasks['conn-1'][0].startTime).toBeDefined()
    })

    it('should update transfer task', () => {
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      const taskId = useTerminalStore.getState().addTransferTask('conn-1', {
        connectionId: 'conn-1',
        type: 'upload',
        localPath: '/local/file.txt',
        remotePath: '/remote/file.txt',
        fileName: 'file.txt',
        fileSize: 1024,
        transferred: 0,
        status: 'pending',
      })
      
      useTerminalStore.getState().updateTransferTask('conn-1', taskId, {
        transferred: 512,
        status: 'transferring',
      })
      
      const state = useTerminalStore.getState()
      expect(state.transferTasks['conn-1'][0].transferred).toBe(512)
      expect(state.transferTasks['conn-1'][0].status).toBe('transferring')
    })

    it('should remove transfer task', () => {
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      const taskId = useTerminalStore.getState().addTransferTask('conn-1', {
        connectionId: 'conn-1',
        type: 'upload',
        localPath: '/local/file.txt',
        remotePath: '/remote/file.txt',
        fileName: 'file.txt',
        fileSize: 1024,
        transferred: 0,
        status: 'pending',
      })
      
      useTerminalStore.getState().removeTransferTask('conn-1', taskId)
      
      expect(useTerminalStore.getState().transferTasks['conn-1']).toHaveLength(0)
    })
  })

  describe('terminalSettings', () => {
    it('should update terminal settings', () => {
      useTerminalStore.getState().updateTerminalSettings({
        fontSize: 18,
        fontFamily: 'Monaco',
      })
      
      const state = useTerminalStore.getState()
      expect(state.terminalSettings.fontSize).toBe(18)
      expect(state.terminalSettings.fontFamily).toBe('Monaco')
    })

    it('should clamp fontSize to valid range', () => {
      useTerminalStore.getState().updateTerminalSettings({ fontSize: 5 })
      expect(useTerminalStore.getState().terminalSettings.fontSize).toBe(10)
      
      useTerminalStore.getState().updateTerminalSettings({ fontSize: 30 })
      expect(useTerminalStore.getState().terminalSettings.fontSize).toBe(24)
    })

    it('should clamp scrollback to valid range', () => {
      useTerminalStore.getState().updateTerminalSettings({ scrollback: 50 })
      expect(useTerminalStore.getState().terminalSettings.scrollback).toBe(100)

      useTerminalStore.getState().updateTerminalSettings({ scrollback: 200000 })
      expect(useTerminalStore.getState().terminalSettings.scrollback).toBe(100000)
    })
  })

  describe('shortcutSettings', () => {
    it('should update shortcut settings', () => {
      useTerminalStore.getState().updateShortcutSettings({
        clearScreen: 'Ctrl+K',
        copy: 'Ctrl+C',
      })

      const state = useTerminalStore.getState()
      expect(state.shortcutSettings.clearScreen).toBe('Ctrl+K')
      expect(state.shortcutSettings.copy).toBe('Ctrl+C')
    })

    it('should reset shortcut settings to default', () => {
      useTerminalStore.getState().updateShortcutSettings({
        clearScreen: 'Ctrl+K',
        copy: 'Ctrl+C',
      })

      useTerminalStore.getState().resetShortcutSettings()

      const state = useTerminalStore.getState()
      expect(state.shortcutSettings.clearScreen).toBe('Ctrl+L')
      expect(state.shortcutSettings.copy).toBe('Ctrl+Shift+C')
    })
  })

  describe('splitPane', () => {
    it('should split pane horizontally', () => {
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      const state1 = useTerminalStore.getState()
      const paneId = state1.connectedConnections[0].rootPane.id

      useTerminalStore.getState().splitPane('conn-1', paneId, 'horizontal', 'pane-2', 'shell-2')

      const state = useTerminalStore.getState()
      const conn = state.connectedConnections.find(c => c.connectionId === 'conn-1')
      expect(conn?.rootPane.splitDirection).toBe('horizontal')
      expect(conn?.rootPane.children).toHaveLength(2)
      expect(countSessionsInPane(conn!.rootPane)).toBe(2)
    })

    it('should split pane vertically', () => {
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      const state1 = useTerminalStore.getState()
      const paneId = state1.connectedConnections[0].rootPane.id

      useTerminalStore.getState().splitPane('conn-1', paneId, 'vertical', 'pane-2', 'shell-2')

      const state = useTerminalStore.getState()
      const conn = state.connectedConnections.find(c => c.connectionId === 'conn-1')
      expect(conn?.rootPane.splitDirection).toBe('vertical')
      expect(conn?.rootPane.children).toHaveLength(2)
    })

    it('should support nested splits', () => {
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      const state1 = useTerminalStore.getState()
      const rootPaneId = state1.connectedConnections[0].rootPane.id

      useTerminalStore.getState().splitPane('conn-1', rootPaneId, 'horizontal', 'pane-2', 'shell-2')

      const state2 = useTerminalStore.getState()
      const childPaneId = state2.connectedConnections[0].rootPane.children![1].id

      useTerminalStore.getState().splitPane('conn-1', childPaneId, 'vertical', 'pane-3', 'shell-3')

      const state = useTerminalStore.getState()
      const conn = state.connectedConnections.find(c => c.connectionId === 'conn-1')
      expect(countSessionsInPane(conn!.rootPane)).toBe(3)
      expect(conn?.rootPane.children).toHaveLength(2)
      expect(conn?.rootPane.children![1].children).toHaveLength(2)
    })
  })

  describe('closePane', () => {
    it('should remove split pane', () => {
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      const state1 = useTerminalStore.getState()
      const rootPaneId = state1.connectedConnections[0].rootPane.id

      useTerminalStore.getState().splitPane('conn-1', rootPaneId, 'horizontal', 'pane-2', 'shell-2')

      const state2 = useTerminalStore.getState()
      const childPaneId = state2.connectedConnections[0].rootPane.children![1].id

      useTerminalStore.getState().closePane('conn-1', childPaneId)

      const state = useTerminalStore.getState()
      const conn = state.connectedConnections.find(c => c.connectionId === 'conn-1')
      expect(conn?.rootPane.children).toBeUndefined()
      expect(conn?.rootPane.sessions).toHaveLength(1)
    })
  })

  describe('connection disconnected state', () => {
    it('should mark connection as disconnected', () => {
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')

      useTerminalStore.getState().markConnectionDisconnected('conn-1', 'server_close')

      const state = useTerminalStore.getState()
      expect(state.connectedConnections).toHaveLength(1)
      expect(state.connectedConnections[0].disconnected).toBe(true)
      expect(state.connectedConnections[0].disconnectReason).toBe('server_close')
    })

    it('should preserve sessions when disconnecting', () => {
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      useTerminalStore.getState().addSession('conn-1', 'shell-2')

      useTerminalStore.getState().markConnectionDisconnected('conn-1', 'channel_closed')

      const state = useTerminalStore.getState()
      expect(countSessionsInPane(state.connectedConnections[0].rootPane)).toBe(2)
    })

    it('should clear disconnected state', () => {
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      useTerminalStore.getState().markConnectionDisconnected('conn-1', 'unknown')

      useTerminalStore.getState().clearConnectionDisconnected('conn-1')

      const state = useTerminalStore.getState()
      expect(state.connectedConnections[0].disconnected).toBeFalsy()
      expect(state.connectedConnections[0].disconnectReason).toBeUndefined()
    })

    it('should set reconnecting state', () => {
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      useTerminalStore.getState().markConnectionDisconnected('conn-1', 'server_close')

      useTerminalStore.getState().setConnectionReconnecting('conn-1', true, 2, 10)

      const state = useTerminalStore.getState()
      expect(state.connectedConnections[0].reconnecting).toBe(true)
      expect(state.connectedConnections[0].reconnectAttempt).toBe(2)
      expect(state.connectedConnections[0].reconnectNextDelay).toBe(10)
    })
  })

  describe('sidebarCollapsed', () => {
    it('should toggle sidebar collapsed state', () => {
      expect(useTerminalStore.getState().sidebarCollapsed).toBe(false)

      useTerminalStore.getState().setSidebarCollapsed(true)
      expect(useTerminalStore.getState().sidebarCollapsed).toBe(true)

      useTerminalStore.getState().setSidebarCollapsed(false)
      expect(useTerminalStore.getState().sidebarCollapsed).toBe(false)
    })
  })

  describe('activePaneId', () => {
    it('should update activePaneId when setActiveSessionInPane is called in split pane', () => {
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      const state1 = useTerminalStore.getState()
      const rootPaneId = state1.connectedConnections[0].rootPane.id

      useTerminalStore.getState().splitPane('conn-1', rootPaneId, 'horizontal', 'pane-2', 'shell-2')

      const state2 = useTerminalStore.getState()
      const rightPane = state2.connectedConnections[0].rootPane.children![1]
      const rightSessionId = rightPane.sessions[0].id

      useTerminalStore.getState().setActiveSessionInPane('conn-1', rightPane.id, rightSessionId)

      const state = useTerminalStore.getState()
      const conn = state.connectedConnections[0]
      expect(conn.rootPane.activePaneId).toBe(rightPane.id)
    })

    it('should not set activePaneId when there is no split', () => {
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      
      const state1 = useTerminalStore.getState()
      const paneId = state1.connectedConnections[0].rootPane.id
      const sessionId = state1.connectedConnections[0].rootPane.sessions[0].id
      
      useTerminalStore.getState().setActiveSessionInPane('conn-1', paneId, sessionId)

      const state = useTerminalStore.getState()
      expect(state.connectedConnections[0].rootPane.activePaneId).toBeUndefined()
    })
  })

  describe('setActiveSessionInPane', () => {
    it('should update activeSessionId in the correct pane', () => {
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      const state1 = useTerminalStore.getState()
      const paneId = state1.connectedConnections[0].rootPane.id

      const sessionId2 = useTerminalStore.getState().addSession('conn-1', 'shell-2')

      useTerminalStore.getState().setActiveSessionInPane('conn-1', paneId, sessionId2)

      const state = useTerminalStore.getState()
      const conn = state.connectedConnections.find(c => c.connectionId === 'conn-1')
      expect(conn?.rootPane.activeSessionId).toBe(sessionId2)
    })

    it('should find and update nested pane', () => {
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      const state1 = useTerminalStore.getState()
      const rootPaneId = state1.connectedConnections[0].rootPane.id

      useTerminalStore.getState().splitPane('conn-1', rootPaneId, 'horizontal', 'pane-2', 'shell-2')
      
      const state2 = useTerminalStore.getState()
      const rightPane = state2.connectedConnections[0].rootPane.children![1]
      
      useTerminalStore.getState().splitPane('conn-1', rightPane.id, 'vertical', 'pane-3', 'shell-3')

      const state3 = useTerminalStore.getState()
      const nestedPane = state3.connectedConnections[0].rootPane.children![1].children![1]
      const nestedSessionId = nestedPane.sessions[0].id

      useTerminalStore.getState().setActiveSessionInPane('conn-1', nestedPane.id, nestedSessionId)

      const state = useTerminalStore.getState()
      const conn = state.connectedConnections.find(c => c.connectionId === 'conn-1')
      const foundPane = conn?.rootPane.children![1].children![1]
      expect(foundPane?.activeSessionId).toBe(nestedSessionId)
    })
  })

  describe('addSessionToPane', () => {
    it('should add session to specific pane and set it as active', () => {
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      const state1 = useTerminalStore.getState()
      const paneId = state1.connectedConnections[0].rootPane.id

      const newSessionId = useTerminalStore.getState().addSessionToPane('conn-1', paneId, 'shell-2')

      const state = useTerminalStore.getState()
      const conn = state.connectedConnections.find(c => c.connectionId === 'conn-1')
      expect(conn?.rootPane.sessions).toHaveLength(2)
      expect(conn?.rootPane.activeSessionId).toBe(newSessionId)
    })

    it('should add session to split pane', () => {
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      const state1 = useTerminalStore.getState()
      const rootPaneId = state1.connectedConnections[0].rootPane.id

      useTerminalStore.getState().splitPane('conn-1', rootPaneId, 'horizontal', 'pane-2', 'shell-2')

      const state2 = useTerminalStore.getState()
      const leftPane = state2.connectedConnections[0].rootPane.children![0]

      useTerminalStore.getState().addSessionToPane('conn-1', leftPane.id, 'shell-3')

      const state = useTerminalStore.getState()
      const conn = state.connectedConnections.find(c => c.connectionId === 'conn-1')
      const leftPaneAfter = conn?.rootPane.children![0]
      expect(leftPaneAfter?.sessions).toHaveLength(2)
    })
  })

  describe('closeSessionInPane', () => {
    it('should close session in specific pane', () => {
      vi.useFakeTimers()
      
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      vi.advanceTimersByTime(100)
      const sessionId2 = useTerminalStore.getState().addSession('conn-1', 'shell-2')
      vi.useRealTimers()

      const state2 = useTerminalStore.getState()
      const paneId = state2.connectedConnections[0].rootPane.id

      useTerminalStore.getState().closeSessionInPane('conn-1', paneId, sessionId2)

      const state = useTerminalStore.getState()
      const conn = state.connectedConnections.find(c => c.connectionId === 'conn-1')
      expect(conn?.rootPane.sessions).toHaveLength(1)
    })
  })

  describe('findPaneBySession', () => {
    it('should find pane by session id', () => {
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      const state1 = useTerminalStore.getState()
      const sessionId = state1.connectedConnections[0].rootPane.sessions[0].id

      const pane = useTerminalStore.getState().findPaneBySession('conn-1', sessionId)

      expect(pane).not.toBeNull()
      expect(pane?.sessions.some(s => s.id === sessionId)).toBe(true)
    })

    it('should find pane in nested structure', () => {
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      const state1 = useTerminalStore.getState()
      const rootPaneId = state1.connectedConnections[0].rootPane.id

      useTerminalStore.getState().splitPane('conn-1', rootPaneId, 'horizontal', 'pane-2', 'shell-2')

      const state2 = useTerminalStore.getState()
      const rightPane = state2.connectedConnections[0].rootPane.children![1]
      const rightSessionId = rightPane.sessions[0].id

      const pane = useTerminalStore.getState().findPaneBySession('conn-1', rightSessionId)

      expect(pane?.id).toBe(rightPane.id)
    })
  })

  describe('restoreConnection', () => {
    it('should restore connection with existing rootPane', () => {
      const rootPane: SplitPane = {
        id: 'pane-restored',
        sessions: [
          { id: 'sess-1', connectionId: 'conn-1', shellId: 'shell-restored', title: 'Session 1' }
        ],
        activeSessionId: 'sess-1',
      }

      useTerminalStore.getState().restoreConnection(mockConnection, rootPane)

      const state = useTerminalStore.getState()
      expect(state.connectedConnections).toHaveLength(1)
      expect(state.connectedConnections[0].connectionId).toBe('conn-1')
      expect(state.connectedConnections[0].rootPane.sessions).toHaveLength(1)
      expect(state.connectedConnections[0].rootPane.sessions[0].shellId).toBe('shell-restored')
    })

    it('should restore connection with split panes', () => {
      const rootPane: SplitPane = {
        id: 'pane-root',
        sessions: [],
        activeSessionId: null,
        splitDirection: 'horizontal',
        children: [
          { id: 'pane-left', sessions: [{ id: 'sess-1', connectionId: 'conn-1', shellId: 'shell-1', title: 'Left' }], activeSessionId: 'sess-1' },
          { id: 'pane-right', sessions: [{ id: 'sess-2', connectionId: 'conn-1', shellId: 'shell-2', title: 'Right' }], activeSessionId: 'sess-2' }
        ],
        sizes: [50, 50],
      }

      useTerminalStore.getState().restoreConnection(mockConnection, rootPane)

      const state = useTerminalStore.getState()
      const conn = state.connectedConnections[0]
      expect(conn.rootPane.splitDirection).toBe('horizontal')
      expect(conn.rootPane.children).toHaveLength(2)
      expect(countSessionsInPane(conn.rootPane)).toBe(2)
    })
  })

  describe('moveSessionToSplitPane', () => {
    it('should move session to new split pane within same pane', () => {
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      vi.useFakeTimers()
      vi.advanceTimersByTime(100)
      useTerminalStore.getState().addSession('conn-1', 'shell-2')
      vi.useRealTimers()

      const state1 = useTerminalStore.getState()
      const paneId = state1.connectedConnections[0].rootPane.id
      const sessionToMove = state1.connectedConnections[0].rootPane.sessions[1]

      useTerminalStore.getState().moveSessionToSplitPane(
        'conn-1',
        paneId,
        sessionToMove.id,
        paneId,
        'horizontal',
        'first'
      )

      const state = useTerminalStore.getState()
      const conn = state.connectedConnections[0]
      expect(conn.rootPane.splitDirection).toBe('horizontal')
      expect(conn.rootPane.children).toHaveLength(2)
    })

    it('should place moved session in first child when position is first', () => {
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      vi.useFakeTimers()
      vi.advanceTimersByTime(100)
      useTerminalStore.getState().addSession('conn-1', 'shell-2')
      vi.useRealTimers()

      const state1 = useTerminalStore.getState()
      const paneId = state1.connectedConnections[0].rootPane.id
      const sessionToMove = state1.connectedConnections[0].rootPane.sessions[1]

      useTerminalStore.getState().moveSessionToSplitPane(
        'conn-1',
        paneId,
        sessionToMove.id,
        paneId,
        'horizontal',
        'first'
      )

      const state = useTerminalStore.getState()
      const conn = state.connectedConnections[0]
      expect(conn.rootPane.children![0].sessions[0].id).toBe(sessionToMove.id)
    })
  })

  describe('updatePaneSizes', () => {
    it('should update pane sizes', () => {
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      const state1 = useTerminalStore.getState()
      const rootPaneId = state1.connectedConnections[0].rootPane.id

      useTerminalStore.getState().splitPane('conn-1', rootPaneId, 'horizontal', 'pane-2', 'shell-2')

      const state2 = useTerminalStore.getState()
      const conn2 = state2.connectedConnections[0]
      
      useTerminalStore.getState().updatePaneSizes('conn-1', conn2.rootPane.id, [30, 70])

      const state = useTerminalStore.getState()
      const conn = state.connectedConnections[0]
      expect(conn.rootPane.sizes).toEqual([30, 70])
    })

    it('equalizeSplits 把嵌套分屏全部重置为均分', () => {
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      const rootId = useTerminalStore.getState().connectedConnections[0].rootPane.id
      useTerminalStore.getState().splitPane('conn-1', rootId, 'horizontal', 'pane-2', 'shell-2')
      const splitRoot = useTerminalStore.getState().connectedConnections[0].rootPane
      useTerminalStore.getState().updatePaneSizes('conn-1', splitRoot.id, [30, 70])
      const rightPaneId = splitRoot.children![1].id
      useTerminalStore.getState().splitPane('conn-1', rightPaneId, 'vertical', 'pane-3', 'shell-3')
      useTerminalStore.getState().updatePaneSizes('conn-1', rightPaneId, [20, 80])

      useTerminalStore.getState().equalizeSplits('conn-1')
      const root = useTerminalStore.getState().connectedConnections[0].rootPane
      expect(root.sizes).toEqual([50, 50])
      expect(root.children![1].sizes).toEqual([50, 50])
    })
  })

  describe('closeSessionInPane - edge cases', () => {
    it('should leave empty pane when last session is closed', () => {
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      const state1 = useTerminalStore.getState()
      const rootPaneId = state1.connectedConnections[0].rootPane.id

      useTerminalStore.getState().splitPane('conn-1', rootPaneId, 'horizontal', 'pane-2', 'shell-2')

      const state2 = useTerminalStore.getState()
      const rightPane = state2.connectedConnections[0].rootPane.children![1]
      const rightSessionId = rightPane.sessions[0].id

      useTerminalStore.getState().closeSessionInPane('conn-1', rightPane.id, rightSessionId)

      const state = useTerminalStore.getState()
      const rightPaneAfter = state.connectedConnections[0].rootPane.children![1]
      expect(rightPaneAfter.sessions).toHaveLength(0)
    })

    it('should close pane when using closePane', () => {
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      const state1 = useTerminalStore.getState()
      const rootPaneId = state1.connectedConnections[0].rootPane.id

      useTerminalStore.getState().splitPane('conn-1', rootPaneId, 'horizontal', 'pane-2', 'shell-2')

      const state2 = useTerminalStore.getState()
      const rightPaneId = state2.connectedConnections[0].rootPane.children![1].id

      useTerminalStore.getState().closePane('conn-1', rightPaneId)

      const state = useTerminalStore.getState()
      const conn = state.connectedConnections[0]
      expect(conn.rootPane.children).toBeUndefined()
      expect(conn.rootPane.sessions).toHaveLength(1)
    })
  })

  describe('splitPaneWithPosition', () => {
    it('should split pane with position first', () => {
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      const state1 = useTerminalStore.getState()
      const rootPaneId = state1.connectedConnections[0].rootPane.id

      useTerminalStore.getState().splitPaneWithPosition(
        'conn-1',
        rootPaneId,
        'horizontal',
        'pane-new',
        'shell-2',
        'first'
      )

      const state = useTerminalStore.getState()
      const conn = state.connectedConnections[0]
      expect(conn.rootPane.splitDirection).toBe('horizontal')
      expect(conn.rootPane.children).toHaveLength(2)
      const firstChild = conn.rootPane.children![0]
      expect(firstChild.sessions[0].shellId).toBe('shell-2')
    })

    it('should split pane with position second', () => {
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      const state1 = useTerminalStore.getState()
      const rootPaneId = state1.connectedConnections[0].rootPane.id

      useTerminalStore.getState().splitPaneWithPosition(
        'conn-1',
        rootPaneId,
        'vertical',
        'pane-new',
        'shell-2',
        'second'
      )

      const state = useTerminalStore.getState()
      const conn = state.connectedConnections[0]
      expect(conn.rootPane.splitDirection).toBe('vertical')
      const secondChild = conn.rootPane.children![1]
      expect(secondChild.sessions[0].shellId).toBe('shell-2')
    })
  })

  describe('updateSessionShellId', () => {
    it('should update session shellId', () => {
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      const state1 = useTerminalStore.getState()
      const sessionId = state1.connectedConnections[0].rootPane.sessions[0].id

      useTerminalStore.getState().updateSessionShellId('conn-1', sessionId, 'shell-new')

      const state = useTerminalStore.getState()
      const session = state.connectedConnections[0].rootPane.sessions[0]
      expect(session.shellId).toBe('shell-new')
    })
  })

  describe('connectionSplitView', () => {
    const mockConnection2: Connection = { ...mockConnection, id: 'conn-2', host: '192.168.1.2' }
    const mockConnection3: Connection = { ...mockConnection, id: 'conn-3', host: '192.168.1.3' }

    function connectThree() {
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      useTerminalStore.getState().addConnection(mockConnection2, 'shell-2')
      useTerminalStore.getState().addConnection(mockConnection3, 'shell-3')
    }

    it('首次加入分屏时应带上当前活动连接', () => {
      connectThree()
      // 当前活动是 conn-3，把 conn-1 加进分屏 → [conn-3, conn-1]
      useTerminalStore.getState().addConnectionToSplitView('conn-1', 'horizontal')

      const state = useTerminalStore.getState()
      expect(state.connectionSplitIds).toEqual(['conn-3', 'conn-1'])
      expect(state.connectionSplitDirection).toBe('horizontal')
      expect(state.activeConnectionId).toBe('conn-1')
    })

    it('分屏已激活时继续追加连接', () => {
      connectThree()
      useTerminalStore.getState().addConnectionToSplitView('conn-1', 'horizontal')
      useTerminalStore.getState().addConnectionToSplitView('conn-2')

      const state = useTerminalStore.getState()
      expect(state.connectionSplitIds).toEqual(['conn-3', 'conn-1', 'conn-2'])
    })

    it('重复加入同一连接不应产生重复', () => {
      connectThree()
      useTerminalStore.getState().addConnectionToSplitView('conn-1', 'horizontal')
      useTerminalStore.getState().addConnectionToSplitView('conn-1')

      expect(useTerminalStore.getState().connectionSplitIds).toEqual(['conn-3', 'conn-1'])
    })

    it('removeConnectionFromSplitView 剩 1 个时应退出分屏并激活剩余连接', () => {
      connectThree()
      useTerminalStore.getState().addConnectionToSplitView('conn-1', 'vertical')
      useTerminalStore.getState().removeConnectionFromSplitView('conn-1')
      // [conn-3, conn-1] 移除 conn-1 → 只剩 conn-3 → 退出分屏
      const state = useTerminalStore.getState()
      expect(state.connectionSplitIds).toEqual([])
      expect(state.activeConnectionId).toBe('conn-3')
    })

    it('removeConnectionFromSplitView 剩多个时应保留分屏', () => {
      connectThree()
      useTerminalStore.getState().addConnectionToSplitView('conn-1', 'horizontal')
      useTerminalStore.getState().addConnectionToSplitView('conn-2')
      useTerminalStore.getState().removeConnectionFromSplitView('conn-3')

      expect(useTerminalStore.getState().connectionSplitIds).toEqual(['conn-1', 'conn-2'])
    })

    it('移除的若是活动连接且分屏仍剩多个，应聚焦到剩余成员保持分屏', () => {
      connectThree()
      useTerminalStore.getState().addConnectionToSplitView('conn-1', 'horizontal')
      // addConnectionToSplitView 会激活新加入的连接，此时活动是 conn-2
      useTerminalStore.getState().addConnectionToSplitView('conn-2')
      expect(useTerminalStore.getState().activeConnectionId).toBe('conn-2')
      // 把活动连接 conn-2 从分屏移除，剩 [conn-3, conn-1]
      useTerminalStore.getState().removeConnectionFromSplitView('conn-2')

      const state = useTerminalStore.getState()
      expect(state.connectionSplitIds).toEqual(['conn-3', 'conn-1'])
      // 活动连接必须仍在分屏内，否则视图会退回单连接
      expect(state.activeConnectionId).toBe('conn-3')
    })

    it('关闭活动分屏成员且分屏仍剩多个时，应保持分屏并优先聚焦剩余分屏成员', () => {
      // 列表顺序 [conn-2, conn-3, conn-4, conn-1]，conn-2 不进分屏；
      // 分屏 [conn-1, conn-3, conn-4]，活动 conn-1。
      // 关闭 conn-1 时兜底会选列表第一个 conn-2（不在分屏内），
      // 应被覆盖为分屏剩余成员，否则整个分屏视图会塌缩
      const conn2: Connection = { ...mockConnection, id: 'conn-2', host: '192.168.1.2' }
      const conn3: Connection = { ...mockConnection, id: 'conn-3', host: '192.168.1.3' }
      const conn4: Connection = { ...mockConnection, id: 'conn-4', host: '192.168.1.4' }
      useTerminalStore.getState().addConnection(conn2, 'shell-2')
      useTerminalStore.getState().addConnection(conn3, 'shell-3')
      useTerminalStore.getState().addConnection(conn4, 'shell-4')
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      useTerminalStore.getState().addConnectionToSplitView('conn-3', 'horizontal')
      useTerminalStore.getState().addConnectionToSplitView('conn-4')
      // 重复加入已存在的成员仅激活它
      useTerminalStore.getState().addConnectionToSplitView('conn-1')
      useTerminalStore.getState().closeConnection('conn-1')

      const state = useTerminalStore.getState()
      expect(state.connectionSplitIds).toEqual(['conn-3', 'conn-4'])
      expect(state.activeConnectionId).toBe('conn-3')
    })

    it('clearConnectionSplitView 应清空分屏', () => {
      connectThree()
      useTerminalStore.getState().addConnectionToSplitView('conn-1', 'horizontal')
      useTerminalStore.getState().clearConnectionSplitView()

      expect(useTerminalStore.getState().connectionSplitIds).toEqual([])
    })

    it('切换到分屏外的连接时应退出分屏', () => {
      connectThree()
      useTerminalStore.getState().addConnectionToSplitView('conn-1', 'horizontal')
      // conn-2 不在分屏里
      useTerminalStore.getState().setActiveConnection('conn-2')

      const state = useTerminalStore.getState()
      expect(state.activeConnectionId).toBe('conn-2')
      expect(state.connectionSplitIds).toEqual([])
    })

    it('切换到分屏内的连接时应保留分屏', () => {
      connectThree()
      useTerminalStore.getState().addConnectionToSplitView('conn-1', 'horizontal')
      // conn-3 在分屏里（首次加入时自动带入）
      useTerminalStore.getState().setActiveConnection('conn-3')

      const state = useTerminalStore.getState()
      expect(state.activeConnectionId).toBe('conn-3')
      expect(state.connectionSplitIds).toEqual(['conn-3', 'conn-1'])
    })

    it('新连接接入时应退出分屏', () => {
      connectThree()
      useTerminalStore.getState().addConnectionToSplitView('conn-1', 'horizontal')

      const conn4: Connection = { ...mockConnection, id: 'conn-4', host: '192.168.1.4' }
      useTerminalStore.getState().addConnection(conn4, 'shell-4')

      const state = useTerminalStore.getState()
      expect(state.activeConnectionId).toBe('conn-4')
      expect(state.connectionSplitIds).toEqual([])
    })

    it('关闭分屏中的连接时应从分屏剔除', () => {
      connectThree()
      useTerminalStore.getState().addConnectionToSplitView('conn-1', 'horizontal')
      useTerminalStore.getState().addConnectionToSplitView('conn-2')
      // 关闭 conn-1（分屏变 [conn-3, conn-2]）
      useTerminalStore.getState().closeConnection('conn-1')

      const state = useTerminalStore.getState()
      expect(state.connectionSplitIds).toEqual(['conn-3', 'conn-2'])
    })

    it('关闭分屏连接导致剩 1 个时应退出分屏', () => {
      connectThree()
      useTerminalStore.getState().addConnectionToSplitView('conn-1', 'horizontal')
      // 分屏 [conn-3, conn-1]，关闭 conn-3 → 剩 conn-1 → 退出分屏
      useTerminalStore.getState().closeConnection('conn-3')

      const state = useTerminalStore.getState()
      expect(state.connectionSplitIds).toEqual([])
      expect(state.connectedConnections.map(c => c.connectionId)).toEqual(['conn-1', 'conn-2'])
    })
  })

  describe('cockpit（驾驶舱布局）', () => {
    const mockConnection2: Connection = { ...mockConnection, id: 'conn-2', host: '192.168.1.2' }

    it('切入驾驶舱时保留连接分屏状态，切回经典可恢复', () => {
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      useTerminalStore.getState().addConnection(mockConnection2, 'shell-2')
      useTerminalStore.getState().addConnectionToSplitView('conn-1', 'horizontal')
      expect(useTerminalStore.getState().connectionSplitIds).toHaveLength(2)

      useTerminalStore.getState().setLayoutMode('cockpit')
      expect(useTerminalStore.getState().layoutMode).toBe('cockpit')
      // 分屏成员保留；驾驶舱中聚焦非分屏连接会按需退出，聚焦分屏成员则切回经典自动恢复
      expect(useTerminalStore.getState().connectionSplitIds).toHaveLength(2)

      // 聚焦分屏成员：分屏保留
      useTerminalStore.getState().setActiveConnection('conn-2')
      expect(useTerminalStore.getState().connectionSplitIds).toHaveLength(2)

      // 聚焦分屏外的连接：分屏按需退出
      const conn3: Connection = { ...mockConnection, id: 'conn-3', host: '192.168.1.3' }
      useTerminalStore.getState().addConnection(conn3, 'shell-3')
      expect(useTerminalStore.getState().connectionSplitIds).toEqual([])

      useTerminalStore.getState().setLayoutMode('classic')
      expect(useTerminalStore.getState().layoutMode).toBe('classic')
    })

    it('布局模式应持久化到 localStorage', () => {
      useTerminalStore.getState().setLayoutMode('cockpit')
      useTerminalStore.getState().setCockpitTheme('aurora')
      const saved = JSON.parse(mockLocalStorage.getItem('iterminal_cockpit') || '{}')
      expect(saved.layoutMode).toBe('cockpit')
      expect(saved.cockpitTheme).toBe('aurora')
    })

    it('驾驶舱字号可设置并持久化（钳制 10-18）', () => {
      useTerminalStore.getState().setCockpitFontSize(11)
      expect(useTerminalStore.getState().cockpitFontSize).toBe(11)
      useTerminalStore.getState().setCockpitFontSize(99)
      expect(useTerminalStore.getState().cockpitFontSize).toBe(18)
      const saved = JSON.parse(mockLocalStorage.getItem('iterminal_cockpit') || '{}')
      expect(saved.cockpitFontSize).toBe(18)
    })

    it('窗口几何应可提交并在会话关闭时清理', () => {
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      const state1 = useTerminalStore.getState()
      const sessionId = state1.connectedConnections[0].rootPane.sessions[0].id
      const key = `conn-1_${sessionId}`

      useTerminalStore.getState().setCockpitWindowGeometry(key, { x: 320, y: 20, w: 600, h: 400 })
      expect(useTerminalStore.getState().cockpitWindowGeometry[key]).toEqual({ x: 320, y: 20, w: 600, h: 400 })

      // 关闭最后一个会话 → 连接移除 → 几何清理
      useTerminalStore.getState().closeSession('conn-1', sessionId)
      expect(useTerminalStore.getState().cockpitWindowGeometry[key]).toBeUndefined()
    })

    it('提交窗口几何时按连接记住最后一次普通矩形并持久化', () => {
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      const sid = useTerminalStore.getState().connectedConnections[0].rootPane.sessions[0].id
      useTerminalStore.getState().setCockpitWindowGeometry(`conn-1_${sid}`, { x: 10, y: 20, w: 500, h: 300 })
      expect(useTerminalStore.getState().cockpitConnectionGeometry['conn-1']).toEqual({ x: 10, y: 20, w: 500, h: 300 })
      // 最大化时记住还原前的矩形
      useTerminalStore.getState().setCockpitWindowGeometry(`conn-1_${sid}`, { x: 0, y: 0, w: 1000, h: 700, zoomed: true, prev: { x: 30, y: 40, w: 520, h: 320 } })
      expect(useTerminalStore.getState().cockpitConnectionGeometry['conn-1']).toEqual({ x: 30, y: 40, w: 520, h: 320 })
      const saved = JSON.parse(mockLocalStorage.getItem('iterminal_cockpit') || '{}')
      expect(saved.connectionGeometry['conn-1']).toEqual({ x: 30, y: 40, w: 520, h: 320 })
    })

    it('关闭连接应清理该连接全部窗口几何', () => {
      useTerminalStore.getState().addConnection(mockConnection, 'shell-1')
      useTerminalStore.getState().addConnection(mockConnection2, 'shell-2')
      const s1 = useTerminalStore.getState().connectedConnections[0].rootPane.sessions[0].id
      const s2 = useTerminalStore.getState().connectedConnections[1].rootPane.sessions[0].id
      useTerminalStore.getState().setCockpitWindowGeometry(`conn-1_${s1}`, { x: 1, y: 1, w: 1, h: 1 })
      useTerminalStore.getState().setCockpitWindowGeometry(`conn-2_${s2}`, { x: 2, y: 2, w: 2, h: 2 })

      useTerminalStore.getState().closeConnection('conn-1')
      const geo = useTerminalStore.getState().cockpitWindowGeometry
      expect(geo[`conn-1_${s1}`]).toBeUndefined()
      expect(geo[`conn-2_${s2}`]).toBeDefined()
    })
  })
})
// 迁移发生在模块加载时（读 localStorage 建初始状态），所以要清掉模块缓存重新导入
describe('终端设置里旧内置字体的迁移', () => {
  const loadFresh = async (saved: Record<string, unknown>) => {
    mockLocalStorage.clear()
    mockLocalStorage.setItem('iterminal_terminal_settings', JSON.stringify(saved))
    vi.resetModules()
    return (await import('../terminalStore')).useTerminalStore.getState().terminalSettings
  }

  it('旧默认值 JetBrains Mono 迁移到新内置字体 Maple Mono', async () => {
    const settings = await loadFresh({ fontFamily: 'JetBrains Mono', fontSize: 16 })
    expect(settings.fontFamily).toBe('Maple Mono')
    expect(settings.fontSize).toBe(16)
  })

  it('用户自己选的其他字体保留', async () => {
    expect((await loadFresh({ fontFamily: 'Menlo' })).fontFamily).toBe('Menlo')
  })
})

// 迁移发生在模块加载时（读 localStorage 建初始状态），所以要清掉模块缓存重新导入
describe('驾驶舱持久化状态的迁移', () => {
  const loadFresh = async (saved?: Record<string, unknown>) => {
    mockLocalStorage.clear()
    if (saved) mockLocalStorage.setItem('iterminal_cockpit', JSON.stringify(saved))
    vi.resetModules()
    return (await import('../terminalStore')).useTerminalStore.getState()
  }

  it('没存过：默认经典布局、字号 13、驾驶舱跟随应用主题', async () => {
    const state = await loadFresh()
    expect(state.layoutMode).toBe('classic')
    expect(state.cockpitFontSize).toBe(13)
    expect(state.cockpitTheme).toBe('follow')
  })

  it('没带版本号的旧状态里，12 是当时的默认字号，升级到 13', async () => {
    const state = await loadFresh({ layoutMode: 'cockpit', cockpitTheme: 'aurora', cockpitFontSize: 12, geometry: {} })
    expect(state.layoutMode).toBe('cockpit')
    expect(state.cockpitTheme).toBe('aurora')
    expect(state.cockpitFontSize).toBe(13)
  })

  it('旧状态里用户自己选的其他字号保留', async () => {
    expect((await loadFresh({ layoutMode: 'cockpit', cockpitTheme: 'force', cockpitFontSize: 11 })).cockpitFontSize).toBe(11)
    expect((await loadFresh({ layoutMode: 'cockpit', cockpitTheme: 'force', cockpitFontSize: 16 })).cockpitFontSize).toBe(16)
  })

  it('带版本号的状态里，12 是用户的选择，保留', async () => {
    const state = await loadFresh({ version: 3, layoutMode: 'cockpit', cockpitTheme: 'force', cockpitFontSize: 12 })
    expect(state.cockpitFontSize).toBe(12)
  })

  it('老版本里的默认主题 force 迁到跟随应用主题；v3 里选过的 force 保留', async () => {
    expect((await loadFresh({ version: 2, layoutMode: 'cockpit', cockpitTheme: 'force' })).cockpitTheme).toBe('follow')
    expect((await loadFresh({ version: 3, layoutMode: 'cockpit', cockpitTheme: 'force' })).cockpitTheme).toBe('force')
    expect((await loadFresh({ version: 3, layoutMode: 'cockpit', cockpitTheme: 'aurora' })).cockpitTheme).toBe('aurora')
  })

  it('保存时带上版本号：升过级的用户再选 12 不会被改回去', async () => {
    vi.resetModules()
    const fresh = await import('../terminalStore')
    fresh.useTerminalStore.getState().setCockpitFontSize(12)
    const saved = JSON.parse(mockLocalStorage.getItem('iterminal_cockpit') || '{}')
    expect(saved.version).toBe(3)
    expect(saved.cockpitFontSize).toBe(12)
    expect((await loadFresh(saved)).cockpitFontSize).toBe(12)
  })
})
