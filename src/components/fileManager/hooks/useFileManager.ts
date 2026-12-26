import { useState, useEffect, useCallback, useRef } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { App } from 'antd'
import { useTerminalStore } from '../../../stores/terminalStore'
import { TreeNode, RemoteFileEntry, TreeExpandInfo } from '../types'
import { getParentPath } from '../utils'

interface UseFileManagerOptions {
  connectionId: string
  visible: boolean
  viewMode: 'tree' | 'list'
  showHidden: boolean
}

/** 把 parentPath 目录的子节点替换成 children，返回新树（不改动入参） */
const updateTreeData = (list: TreeNode[], parentPath: string, children: TreeNode[]): TreeNode[] => {
  return list.map((node) => {
    if (node.path === parentPath) {
      return { ...node, children }
    }
    if (node.children) {
      return { ...node, children: updateTreeData(node.children, parentPath, children) }
    }
    return node
  })
}

/** 按路径在树里查找节点 */
const findNodeByPath = (nodes: TreeNode[], path: string): TreeNode | null => {
  for (const node of nodes) {
    if (node.path === path) return node
    if (node.children) {
      const found = findNodeByPath(node.children, path)
      if (found) return found
    }
  }
  return null
}

export function useFileManager({ connectionId, visible, viewMode, showHidden }: UseFileManagerOptions) {
  const { message } = App.useApp()
  const store = useTerminalStore()
  const connection = store.connectedConnections.find((c) => c.connectionId === connectionId)?.connection
  const currentPath = store.currentPaths[connectionId] || '/'
  const expandedKeys = store.expandedKeys[connectionId] || []

  const [treeData, setTreeData] = useState<TreeNode[]>([])
  const treeDataRef = useRef<TreeNode[]>(treeData)
  const [loading, setLoading] = useState(false)
  const loadingPathsRef = useRef<Set<string>>(new Set())

  useEffect(() => {
    treeDataRef.current = treeData
  }, [treeData])

  const [selectedKeys, setSelectedKeys] = useState<string[]>([])
  const [selectedNode, setSelectedNode] = useState<TreeNode | null>(null)
  const selectedNodeRef = useRef<TreeNode | null>(null)

  useEffect(() => {
    selectedNodeRef.current = selectedNode
  }, [selectedNode])

  const [pathInput, setPathInput] = useState(currentPath)
  // 跟踪面板内部导航设置的路径，用于区分"终端 cd 触发的路径变化" vs "面板自己点击的"，防回环
  const panelNavigatedPathRef = useRef<string | null>(null)

  const mapFilesToNodes = useCallback(
    (files: RemoteFileEntry[]): TreeNode[] => {
      const filteredFiles = showHidden ? files : files.filter((f) => !f.name.startsWith('.'))
      return filteredFiles.map((file) => ({
        key: file.path,
        title: file.name,
        isDirectory: file.is_directory,
        path: file.path,
        size: file.size,
        modified: file.modified,
        permissions: file.permissions,
        isLeaf: !file.is_directory,
      }))
    },
    [showHidden]
  )

  const loadDirectory = useCallback(
    // 内部写成命名函数：目录不存在时要回调自身加载根目录。若写成箭头函数去引用外层同名 const，
    // 那是「先使用后声明」；函数自己的名字在函数体内始终可用
    async function load(path: string, isRoot = false) {
      if (!connectionId) return
      if (loadingPathsRef.current.has(path)) return
      loadingPathsRef.current.add(path)

      // 导航 / 路径跳转 / 搜索定位到目录时清空旧选中项：
      // 旧节点已不在当前目录，保留它会让 Delete / F2 / Enter 等快捷键作用到刚离开的旧文件
      if (isRoot) {
        setSelectedNode(null)
        selectedNodeRef.current = null
        setSelectedKeys([])
      }

      if (isRoot && viewMode === 'list') {
        setLoading(true)
      }
      try {
        const files = await invoke<RemoteFileEntry[]>('list_directory', { connectionId, path })
        const nodes = mapFilesToNodes(files)
        if (viewMode === 'list') {
          setTreeData(nodes)
        } else {
          if (isRoot) {
            const rootNode: TreeNode = {
              key: path,
              title: path === '/' ? '/' : path.split('/').pop() || path,
              isDirectory: true,
              path: path,
              isLeaf: false,
              children: nodes,
            }
            setTreeData([rootNode])
            store.setExpandedKeys(connectionId, [path])
            setSelectedKeys([path])
          } else {
            setTreeData((prev) => updateTreeData(prev, path, nodes))
          }
        }
        if (isRoot) {
          // 标记这是面板内部导航触发的路径变化，让跟随 effect 跳过（防回环）
          panelNavigatedPathRef.current = path
          store.setCurrentPath(connectionId, path)
        }
        loadingPathsRef.current.delete(path)
      } catch (err) {
        loadingPathsRef.current.delete(path)
        if (path !== '/' && isRoot) {
          message.warning(`目录 "${path}" 不存在，已切换到根目录`)
          panelNavigatedPathRef.current = '/'
          store.setCurrentPath(connectionId, '/')
          void load('/', true)
          return
        }
        message.error(`加载目录失败: ${err}`)
      } finally {
        if (isRoot && viewMode === 'list') {
          setLoading(false)
        }
      }
    },
    [connectionId, mapFilesToNodes, message, selectedNodeRef, setSelectedKeys, setSelectedNode, store, viewMode]
  )

  const loadDirectoryRef = useRef(loadDirectory)
  const currentPathRef = useRef(currentPath)

  useEffect(() => {
    loadDirectoryRef.current = loadDirectory
    currentPathRef.current = currentPath
  }, [loadDirectory, currentPath])

  // 记录"上次跟随终端 cd 跳转到的路径"，仅在跟随 effect 实际加载后更新。
  // 不能用 currentPathRef 做比较基准——它会在每次渲染同步成最新 currentPath，
  // 导致跟随 effect 执行时 newPath === currentPathRef.current 永远成立而被短路，
  // 终端 cd 后面板不跳转。
  const lastFollowedPathRef = useRef<string | null>(null)

  useEffect(() => {
    if (visible && connectionId) {
      const timer = setTimeout(() => {
        const path = currentPathRef.current
        // 下面的跟随 effect 在面板打开时已经立即加载过当前路径；
        // 这里只补它没覆盖的情况（例如跟随 effect 因路径未变而短路），避免同一目录请求两次。
        // 第二次 isRoot 加载会清空用户刚选中的节点，也是之前测试要「等两次初始加载」的根因。
        if (lastFollowedPathRef.current === path) {
          setPathInput(path)
          setSelectedKeys([path])
          return
        }
        void loadDirectoryRef.current(path, true)
        setPathInput(path)
        setSelectedKeys([path])
      }, 200)
      return () => clearTimeout(timer)
    }
  }, [visible, connectionId])

  useEffect(() => {
    if (!visible || !connectionId) return
    const newPath = store.currentPaths[connectionId] || '/'
    // 如果是面板内部导航设置的路径（panelNavigatedPathRef），跳过跟随加载，避免回环
    if (panelNavigatedPathRef.current === newPath) {
      panelNavigatedPathRef.current = null
      return
    }
    // 与上次跟随跳转的路径比较，没变就不重复加载
    if (newPath === lastFollowedPathRef.current) return
    lastFollowedPathRef.current = newPath
    // 终端 cd 触发的路径变化 → 面板跟随切换目录
    setPathInput(newPath)
    void loadDirectoryRef.current(newPath, true)
    setSelectedKeys([newPath])
  }, [visible, connectionId, store.currentPaths])

  const refreshCurrent = useCallback(async () => {
    const targetPath =
      viewMode === 'list'
        ? currentPath
        : selectedNode
          ? selectedNode.isDirectory
            ? selectedNode.path
            : getParentPath(selectedNode.path)
          : currentPath
    try {
      const files = await invoke<RemoteFileEntry[]>('list_directory', { connectionId, path: targetPath })
      const nodes = mapFilesToNodes(files)
      if (viewMode === 'list') {
        setTreeData(nodes)
      } else {
        setTreeData((prev) => updateTreeData(prev, targetPath, nodes))
      }
    } catch (err) {
      message.error(`刷新失败: ${err}`)
    }
  }, [connectionId, currentPath, mapFilesToNodes, message, viewMode, selectedNode])

  const refreshDirectory = useCallback(
    async (dirPath: string) => {
      try {
        const files = await invoke<RemoteFileEntry[]>('list_directory', { connectionId, path: dirPath })
        const nodes = mapFilesToNodes(files)
        if (viewMode === 'list') {
          if (dirPath === currentPath) {
            setTreeData(nodes)
          }
        } else {
          setTreeData((prev) => updateTreeData(prev, dirPath, nodes))
        }
      } catch (err) {
        message.error(`刷新失败: ${err}`)
      }
    },
    [connectionId, currentPath, mapFilesToNodes, message, viewMode]
  )

  const goHome = useCallback(() => {
    // SFTP 会话的起始目录就是 home（root 是 /root、macOS 是 /Users/<用户名>，拼 /home/<用户名> 会猜错）。
    // 解析不了时退回原来的猜测，目录不存在由 loadDirectory 提示并回退到根目录
    void (async () => {
      let homePath = '/home/' + (connection?.username || '')
      try {
        const resolved = await invoke<string>('get_remote_home_dir', { connectionId })
        if (resolved) homePath = resolved
      } catch {
        // 取不到真实 home：退回猜测
      }
      panelNavigatedPathRef.current = homePath
      store.setCurrentPath(connectionId, homePath)
      await loadDirectory(homePath, true)
    })()
  }, [connection?.username, connectionId, loadDirectory, store])

  const onExpand = useCallback(
    (keys: React.Key[], info: TreeExpandInfo) => {
      store.setExpandedKeys(connectionId, keys as string[])
      if (info.expanded && info.node && !info.node.isLeaf) {
        const node = findNodeByPath(treeDataRef.current, info.node.key as string)
        if (node && !node.children) {
          void loadDirectory(node.path, false)
        }
      }
    },
    [connectionId, loadDirectory, store]
  )

  const onSelect = useCallback(
    (keys: React.Key[]) => {
      setSelectedKeys(keys as string[])
      if (keys.length > 0) {
        const nodePath = keys[0] as string
        const node = findNodeByPath(treeDataRef.current, nodePath)
        if (node) {
          setSelectedNode(node)
          selectedNodeRef.current = node
        }
      } else {
        // 取消选择时同步清空，避免 selectedNode / ref 残留导致右键、快捷键操作到旧文件
        setSelectedNode(null)
        selectedNodeRef.current = null
      }
    },
    []
  )

  // 从 state 派生：treeDataRef 要到提交后的 effect 才同步，渲染期读它会拿到上一棵树
  const selectedNodes = selectedKeys
    .map(key => findNodeByPath(treeData, key))
    .filter((n): n is TreeNode => n !== null)

  return {
    treeData,
    treeDataRef,
    loading,
    selectedKeys,
    setSelectedKeys,
    selectedNode,
    setSelectedNode,
    selectedNodeRef,
    selectedNodes,
    expandedKeys,
    currentPath,
    pathInput,
    setPathInput,
    connection,
    loadDirectory,
    refreshCurrent,
    refreshDirectory,
    goHome,
    onExpand,
    onSelect,
    findNodeByPath,
    mapFilesToNodes,
    updateTreeData,
  }
}
