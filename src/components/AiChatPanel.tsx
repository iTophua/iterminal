import { useEffect, useState, useCallback, useRef, memo } from 'react'
import { Alert, Button, Tooltip, Empty, Input, Select, App, Tag, Spin, Switch, Dropdown, Modal } from 'antd'
import type { TextAreaRef } from 'antd/es/input/TextArea'
import {
  CloseOutlined,
  PlusOutlined,
  DeleteOutlined,
  CopyOutlined,
  SendOutlined,
  PlayCircleOutlined,
  RobotOutlined,
  ReloadOutlined,
  MoreOutlined,
  PaperClipOutlined,
  StopOutlined,
  BulbOutlined,
  ThunderboltOutlined,
  LoadingOutlined,
  CheckCircleOutlined,
  ExclamationCircleOutlined,
  ClearOutlined,
  FolderOutlined,
} from '@ant-design/icons'
import { writeText } from '@tauri-apps/plugin-clipboard-manager'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import rehypeHighlight from 'rehype-highlight'
// 代码高亮配色在 global.css 中用 [data-theme] 选择器自定义，适配亮/暗主题
import {
  listConversations,
  createConversation,
  renameConversation,
  deleteConversation,
  clearMessages,
  getMessages,
  chatSendStream,
  confirmAgentTool,
  parseContext,
  type AiConversation,
  type AiMessage,
  type TerminalContext,
  type ToolEvent,
} from '../services/ai'
import { useTerminalStore } from '../stores/terminalStore'

interface AiChatPanelProps {
  /** 当前活动连接 id（用于筛选/新建关联对话） */
  connectionId: string | null
  onClose: () => void
  /** 将命令插入当前活动终端（不自动执行） */
  onInsertCommand?: (command: string) => void
  /** 将命令写入终端并执行（追加回车） */
  onRunCommand?: (command: string) => void
  /** 采集当前活动终端的上下文 */
  getTerminalContext?: () => TerminalContext | null
  /** 外部预填输入框（如终端右键「发送到 AI 对话」）。变化时填入输入框并聚焦。 */
  initialText?: string
}

/** 当前选中内容（快捷提问据此拼接），由 getTerminalContext 间接获得 */
function getSelectionFromContext(getTerminalContext?: () => TerminalContext | null): string {
  if (!getTerminalContext) return ''
  const ctx = getTerminalContext()
  return ctx?.selection || ''
}

/** 空会话时的示例提问（点击填入输入框） */
const EXAMPLE_PROMPTS = [
  '这台机器的磁盘快满了吗？怎么清理？',
  '最近有哪些进程占用内存最高？',
  '帮我看看 nginx 为什么启动失败',
]

/** 临时消息 id：同一毫秒内连发两条也不会撞（Date.now() 精度不够） */
function tmpId(suffix: string): string {
  return `tmp-${suffix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
}

/**
 * 流式空闲兜底：超过该时长没有收到任何 chunk（delta/done/error/tool）就视为流已失联，
 * 取消后端任务并复位发送状态，避免模型/网络卡死时界面永远卡在「停止」。
 */
const STREAM_IDLE_TIMEOUT_MS = 180_000
/**
 * 等待用户确认危险命令时的看门狗时长。
 * 后端为确认保留 300 秒（ai.rs 的 confirm 超时），这里必须比它长：
 * 否则前端先超时取消，弹窗还开着、后端任务却已中止——点「允许执行」无效，消息停在半截且没有重试入口。
 */
const CONFIRM_WAIT_TIMEOUT_MS = 330_000

export default function AiChatPanel({
  connectionId,
  onClose,
  onInsertCommand,
  onRunCommand,
  getTerminalContext,
  initialText,
}: AiChatPanelProps) {
  const { message, modal } = App.useApp()
  const [conversations, setConversations] = useState<AiConversation[]>([])
  const [activeId, setActiveId] = useState<string | null>(null)
  const [messages, setMessages] = useState<AiMessage[]>([])
  const [input, setInput] = useState('')
  const [sending, setSending] = useState(false)
  // 同步的发送中标志：重试按钮的闭包可能是旧 render 的（发送中），不能依赖 sending state 做防重
  const sendingRef = useRef(false)
  const [loadingConvs, setLoadingConvs] = useState(false)
  const [loadingMsgs, setLoadingMsgs] = useState(false)
  const [attachContext, setAttachContext] = useState(true)
  // Agent 智能体模式开关
  const [agentEnabled, setAgentEnabled] = useState(true)

  // 发送失败的 assistant 占位消息：id → 错误信息 + 原始提问（用于重试）
  const [sendErrors, setSendErrors] = useState<Record<string, { error: string; userText: string; userId: string }>>({})

  // 连接列表用于在危险命令确认弹窗里显示目标主机（解析见 confirmState 声明之后）
  const allConnections = useTerminalStore(s => s.allConnections)

  // 流式：正在生成的消息 id（用于显示打字光标 + 允许停止）
  const [streamingId, setStreamingId] = useState<string | null>(null)
  // 流式中对应的 conversationId（防止 effect 重新加载覆盖乐观消息）
  const streamingConvRef = useRef<string | null>(null)
  const cancelRef = useRef<(() => void) | null>(null)
  // 流式空闲兜底定时器（见 STREAM_IDLE_TIMEOUT_MS）
  const watchdogRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // 流式代际：停止/收尾/新发送都会自增；旧流的迟到 chunk 会被丢弃
  const streamEpochRef = useRef(0)
  // 看门狗超时生成错误卡片时要用的占位消息 id / 原提问（streamingId 是 state，定时器闭包里拿不到最新值）
  const streamingIdRef = useRef<string | null>(null)
  const streamUserTextRef = useRef('')
  const streamUserIdRef = useRef<string | undefined>(undefined)
  // 发起本次流式时用的连接：危险命令确认弹窗显示的目标必须以它为准（connectionId prop 跟随当前 tab）
  const streamConnectionIdRef = useRef<string | null>(null)
  // 流式期间切走再切回时，要重新接上的乐观消息（见加载消息的 effect）
  const streamMessagesRef = useRef<AiMessage[]>([])
  // 当前这次流式的工具步骤，以它为准累积：切换对话会清空上面的展示状态，
  // 流式期间切走再切回时，要把切走之前到达的步骤一并恢复
  const streamingStepsRef = useRef<ToolEvent[]>([])

  // 危险命令确认弹窗。targetConnectionId 是发起这次流式时用的连接：
  // connectionId prop 跟随当前激活的终端 tab，用户在弹窗期间切到别的 tab 时 prop 会变，
  // 而命令实际是在发起时的那台主机上执行，弹窗显示的目标必须以发起时为准。
  // （声明在 finishStream 之前：流结束时要把弹窗一并关掉）
  const [confirmState, setConfirmState] = useState<{ confirmId: string; command: string; targetConnectionId: string | null } | null>(null)

  // ---- 流式生命周期：sending 必须覆盖整个流式期间（直到 done/error/停止/兜底超时）----
  // 注意 chatSendStream 只负责注册监听并立刻返回 cancel 句柄，
  // 不能在 await 之后立刻复位发送状态，否则「停止」按钮会立刻消失、发送中防重也失效。
  const finishStream = useCallback(() => {
    if (watchdogRef.current) {
      clearTimeout(watchdogRef.current)
      watchdogRef.current = null
    }
    sendingRef.current = false
    cancelRef.current = null
    streamingConvRef.current = null
    streamConnectionIdRef.current = null
    streamMessagesRef.current = []
    streamingStepsRef.current = []
    streamEpochRef.current += 1
    setStreamingId(null)
    setSending(false)
    // 流已结束（含看门狗超时 / 停止）：确认弹窗引用的后端任务已不在，留着只会让用户点了没反应
    setConfirmState(null)
  }, [])

  const armWatchdog = useCallback((ms: number = STREAM_IDLE_TIMEOUT_MS) => {
    if (watchdogRef.current) clearTimeout(watchdogRef.current)
    watchdogRef.current = setTimeout(() => {
      watchdogRef.current = null
      // 长时间无任何 chunk：取消后端任务并复位。把占位消息标成失败卡片，用户才有「重试」入口，
      // 否则界面只剩半截回复、没有任何提示
      const placeholderId = streamingIdRef.current
      const userText = streamUserTextRef.current
      const userId = streamUserIdRef.current ?? ''
      cancelRef.current?.()
      finishStream()
      if (placeholderId) {
        setMessages(prev => prev.map(m => m.id === placeholderId ? { ...m, content: '' } : m))
        setSendErrors(prev => ({
          ...prev,
          [placeholderId]: { error: '等待模型响应超时，已停止本次生成', userText, userId },
        }))
      }
    }, ms)
  }, [finishStream])

  // Agent 工具步骤（按 messageId 索引，只用于展示）
  const [agentSteps, setAgentSteps] = useState<Record<string, ToolEvent[]>>({})
  // 确认弹窗显示的目标主机：以发起流式时的连接为准，而不是当前的 connectionId prop
  // （prop 跟随激活的终端 tab，用户在弹窗期间切 tab 后 prop 会变，但命令是在发起时的那台主机上执行）
  const targetConnectionId = confirmState?.targetConnectionId ?? null
  const targetConnection = targetConnectionId
    ? allConnections.find(c => c.id === targetConnectionId) ?? null
    : null

  const messagesEndRef = useRef<HTMLDivElement>(null)
  const messagesContainerRef = useRef<HTMLDivElement>(null)
  // 用户是否停留在底部附近（true=自动跟随新消息，false=用户手动上滚了）
  const stickToBottomRef = useRef(true)
  const lastScrollTopRef = useRef(0)
  const inputRef = useRef<TextAreaRef>(null)

  // ---- 加载对话列表 ----
  const refreshConversations = useCallback(async () => {
    setLoadingConvs(true)
    try {
      const list = await listConversations(connectionId || undefined)
      setConversations(list)
      setActiveId(prev => prev && list.some(c => c.id === prev) ? prev : (list[0]?.id ?? null))
    } catch (err) {
      message.error(`加载对话失败: ${err}`)
    } finally {
      setLoadingConvs(false)
    }
  }, [connectionId, message])

  useEffect(() => {
    void refreshConversations()
  }, [refreshConversations])

  // ---- 卸载时取消进行中的流式生成（防止监听器泄漏 + 后端 task 残留）----
  useEffect(() => {
    return () => {
      cancelRef.current?.()
      cancelRef.current = null
      streamingConvRef.current = null
      sendingRef.current = false
      if (watchdogRef.current) {
        clearTimeout(watchdogRef.current)
        watchdogRef.current = null
      }
    }
  }, [])

  // ---- 加载选中对话的消息 ----
  // 注意：如果正在对这个对话进行流式生成，跳过加载，避免覆盖正在填充的占位消息。
  // 典型场景：handleSend 新建对话 → setActiveId 触发本 effect → getMessages 返回空
  //   或只含 user 消息 → 覆盖掉正在接收 delta 的 placeholder → 看不到 AI 回复。
  // 但切换到其他对话时正常加载。
  useEffect(() => {
    // 切换对话后，上一个对话的发送失败卡片不再适用（正在流式的对话自身的错误卡在下面按需恢复）
    setSendErrors({})
    if (!activeId) {
      setMessages([])
      setAgentSteps({})
      return
    }
    // 正在对此对话流式生成 → 跳过加载（保留乐观消息）
    if (streamingConvRef.current === activeId) {
      // 中间切到过别的对话时展示状态已被清空：从 streamingStepsRef 恢复本次流式到目前为止的全部步骤
      if (streamingStepsRef.current.length) setAgentSteps({ [streamingIdRef.current!]: [...streamingStepsRef.current] })
      // 但若中间切到过别的对话，messages 已被那个对话的内容覆盖（标题是 A、正文是 B）。
      // 这里重新拉一次 A 的历史，再把流式中的乐观消息接回去，流结束后也不会串台。
      if (streamingIdRef.current && !messages.some(m => m.id === streamingIdRef.current)) {
        let cancelled = false
        setLoadingMsgs(true)
        getMessages(activeId)
          .then(msgs => {
            if (cancelled) return
            setMessages(prev => {
              // 请求期间又切走了就不动
              if (streamingConvRef.current !== activeId) return prev
              const live = streamMessagesRef.current
              return live.length ? [...msgs, ...live] : msgs
            })
          })
          .catch(err => { if (!cancelled) message.error(`加载消息失败: ${err}`) })
          .finally(() => { if (!cancelled) setLoadingMsgs(false) })
        return () => { cancelled = true }
      }
      return
    }
    // 切换对话时恢复自动跟随到底部
    stickToBottomRef.current = true
    setAgentSteps({})
    let cancelled = false
    setLoadingMsgs(true)
    getMessages(activeId)
      .then(msgs => { if (!cancelled) setMessages(msgs) })
      .catch(err => { if (!cancelled) message.error(`加载消息失败: ${err}`) })
      .finally(() => { if (!cancelled) setLoadingMsgs(false) })
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- messages 刻意不进依赖：本 effect 只应在切换对话时跑，messages 只用来判断流式占位消息是否还在当前列表里；放进依赖会让每个流式 chunk 都重跑（清空错误卡片、重复拉历史）
  }, [activeId, message])

  // ---- 新消息 / 流式输出 / Agent 步骤更新时自动滚动到底部 ----
  useEffect(() => {
    if (!stickToBottomRef.current) return
    const raf = requestAnimationFrame(() => {
      const el = messagesContainerRef.current
      if (!el) return
      el.scrollTop = el.scrollHeight
      lastScrollTopRef.current = el.scrollTop
    })
    return () => cancelAnimationFrame(raf)
  }, [messages, agentSteps, streamingId, loadingMsgs])

  // ---- 检测用户手动滚动：仅当用户主动向上滚时暂停自动跟随，滚回底部时恢复 ----
  const handleMessagesScroll = useCallback(() => {
    const el = messagesContainerRef.current
    if (!el) return
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    const scrolledUp = el.scrollTop < lastScrollTopRef.current - 2
    lastScrollTopRef.current = el.scrollTop
    if (distFromBottom < 40) {
      stickToBottomRef.current = true
    } else if (scrolledUp && distFromBottom > 60) {
      stickToBottomRef.current = false
    }
  }, [])

  // ---- 外部预填输入框（终端右键「发送到 AI 对话」）----
  useEffect(() => {
    if (initialText !== undefined && initialText !== '') {
      setInput(initialText)
      // 延迟聚焦，确保面板已渲染
      setTimeout(() => inputRef.current?.focus(), 50)
    }
  }, [initialText])

  // ---- 新建对话 ----
  const handleNewConversation = useCallback(async () => {
    try {
      const conv = await createConversation('新对话', connectionId || undefined)
      setConversations(prev => [conv, ...prev])
      setActiveId(conv.id)
      setInput('')
      inputRef.current?.focus()
    } catch (err) {
      message.error(`新建对话失败: ${err}`)
    }
  }, [connectionId, message])

  // ---- 删除对话 ----
  const handleDeleteConversation = useCallback(async (id: string) => {
    modal.confirm({
      title: '删除对话',
      content: '将永久删除该对话及其所有消息，确定？',
      okText: '删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: async () => {
        try {
          await deleteConversation(id)
          setConversations(prev => prev.filter(c => c.id !== id))
          if (activeId === id) setActiveId(null)
          message.success('已删除')
        } catch (err) {
          message.error(`删除失败: ${err}`)
        }
      },
    })
  }, [activeId, message, modal])

  // ---- 清空当前会话消息（保留对话壳）----
  const handleClearMessages = useCallback(async (id: string) => {
    modal.confirm({
      title: '清空会话',
      content: '将清空当前会话的所有消息，对话标题保留。确定？',
      okText: '清空',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: async () => {
        try {
          await clearMessages(id)
          setMessages([])
          setAgentSteps({})
          message.success('已清空')
        } catch (err) {
          message.error(`清空失败: ${err}`)
        }
      },
    })
  }, [message, modal])

  // ---- 重命名对话 ----
  const handleRenameConversation = useCallback(async (id: string) => {
    const conv = conversations.find(c => c.id === id)
    if (!conv) return
    let newTitle = conv.title
    modal.confirm({
      title: '重命名对话',
      content: (
        <Input
          defaultValue={conv.title}
          onChange={e => { newTitle = e.target.value }}
          autoFocus
        />
      ),
      okText: '保存',
      cancelText: '取消',
      onOk: async () => {
        const t = newTitle.trim()
        if (!t) return
        try {
          await renameConversation(id, t)
          setConversations(prev => prev.map(c => c.id === id ? { ...c, title: t } : c))
        } catch (err) {
          message.error(`重命名失败: ${err}`)
        }
      },
    })
  }, [conversations, message, modal])

  // ---- 发送消息（流式）----
  const sendMessage = useCallback(async (rawText: string, opts?: { retry?: boolean }) => {
    const text = rawText.trim()
    if (!text || sendingRef.current) return
    sendingRef.current = true
    stickToBottomRef.current = true
    // 必须有活动对话；没有则自动建一个（建不出来就提示并复位发送状态，放弃本次发送）。
    // convId 单独算出来、不重赋值：直接改写 activeId 的局部拷贝，会让依赖分析误以为在改 state
    const resolveConvId = async (): Promise<string | null> => {
      if (activeId) return activeId
      try {
        const conv = await createConversation('新对话', connectionId || undefined)
        setConversations(prev => [conv, ...prev])
        setActiveId(conv.id)
        return conv.id
      } catch (err) {
        message.error(`新建对话失败: ${err}`)
        sendingRef.current = false
        return null
      }
    }
    const convId = await resolveConvId()
    if (!convId) return

    // 采集上下文一次，复用给乐观消息和真实发送
    const ctx = attachContext ? (getTerminalContext?.() ?? undefined) : undefined

    // 乐观插入 user 消息
    const optimisticUser: AiMessage = {
      id: tmpId('user'),
      conversationId: convId,
      role: 'user',
      content: text,
      context: ctx ? JSON.stringify(ctx) : null,
      createdAt: Date.now(),
    }
    // 占位 assistant 消息（流式填充）
    const placeholderId = tmpId('assistant')
    const placeholder: AiMessage = {
      id: placeholderId,
      conversationId: convId,
      role: 'assistant',
      content: '',
      context: null,
      createdAt: Date.now() + 1,
    }
    setMessages(prev => [...prev, optimisticUser, placeholder])
    setInput('')
    // 用户主动发送消息，强制跟随到底部看回复
    stickToBottomRef.current = true
    setSending(true)
    setStreamingId(placeholderId)
    streamingConvRef.current = convId
    // 记录本次流式的上下文，供热插拔的场景使用：看门狗超时生成错误卡片、切回对话时接回乐观消息、确认弹窗显示目标主机
    streamingIdRef.current = placeholderId
    streamUserTextRef.current = text
    streamUserIdRef.current = optimisticUser.id
    streamConnectionIdRef.current = connectionId ?? null
    streamMessagesRef.current = [optimisticUser, placeholder]
    streamingStepsRef.current = []

    // 本次流式是否已收尾（done / error / 停止 / 兜底超时），避免重复复位
    let settled = false
    const epoch = ++streamEpochRef.current
    const settle = () => {
      if (settled) return
      settled = true
      finishStream()
    }

    try {
      const useAgent = agentEnabled && !!connectionId
      const { cancel } = await chatSendStream(convId, text, ctx, (chunk) => {
        // 已收尾（done/error/停止/超时）或已被新一轮发送接替后，忽略迟到的 chunk
        if (settled || epoch !== streamEpochRef.current || !sendingRef.current) return
        // 任何 chunk 都重置空闲兜底计时（长时间无输出才判定失联）
        armWatchdog()
        if (chunk.error) {
          // 出错：清空占位内容，改为错误卡片（带重试按钮）
          setMessages(prev => prev.map(m => m.id === placeholderId
            ? { ...m, content: '' }
            : m))
          setSendErrors(prev => ({
            ...prev,
            [placeholderId]: { error: String(chunk.error), userText: text, userId: optimisticUser.id },
          }))
          settle()
        } else if (chunk.done) {
          // 完成：后端已持久化 assistant 消息。保留占位消息（内容已完整），
          // 下次加载对话时会自动替换为真实 id。仅刷新对话列表（标题可能更新）。
          void refreshConversations()
          settle()
        } else if (chunk.tool) {
          // Agent 工具事件
          const tool = chunk.tool
          if (tool.status === 'confirm') {
            // 危险命令确认弹窗：目标主机按发起流式时的连接显示
            setConfirmState({ confirmId: tool.confirmId!, command: tool.args, targetConnectionId: streamConnectionIdRef.current })
            // 等用户确认期间不会有 chunk：看门狗改用比后端确认超时（300s）更长的时限，
            // 否则前端先取消、弹窗还开着，点「允许执行」却已没有后端任务
            armWatchdog(CONFIRM_WAIT_TIMEOUT_MS)
          } else {
            // running / done：并入本次流式的步骤，再投影到展示状态（保留 map 里其它消息的步骤）
            const nextSteps = mergeToolEvent(streamingStepsRef.current, tool)
            streamingStepsRef.current = nextSteps
            setAgentSteps(prev => ({ ...prev, [placeholderId]: nextSteps }))
          }
        } else if (chunk.delta) {
          // 增量拼接（同时同步到 ref，切走再切回时接回的是最新内容）
          streamMessagesRef.current = streamMessagesRef.current.map(m => m.id === placeholderId
            ? { ...m, content: m.content + chunk.delta }
            : m)
          setMessages(prev => prev.map(m => m.id === placeholderId
            ? { ...m, content: m.content + chunk.delta }
            : m))
        }
      }, {
        agentMode: useAgent,
        connectionId: useAgent ? connectionId : undefined,
        retry: opts?.retry ?? false,
      })
      // chatSendStream 在注册好监听后就返回 cancel 句柄（不等待生成结束）：
      // 只有流尚未结束时才挂上 cancel 并启动空闲兜底；sending 保持到 done/error。
      if (!settled && sendingRef.current) {
        cancelRef.current = cancel
        armWatchdog()
      } else if (!settled) {
        // 监听建立之前用户就点了「停止」：cancelRef 还没挂上，这里补取消后端任务
        cancel()
      }
    } catch (err) {
      // 启动阶段就失败（listen 注册失败等）：撤回乐观消息并复位
      if (settled) return
      setMessages(prev => prev.filter(m => m.id !== optimisticUser.id && m.id !== placeholderId))
      message.error(`发送失败: ${err}`)
      settle()
    }
  }, [activeId, connectionId, attachContext, agentEnabled, getTerminalContext, message, refreshConversations, finishStream, armWatchdog])

  const handleSend = useCallback(() => {
    void sendMessage(input)
  }, [sendMessage, input])

  // ---- 失败重试：撤掉失败的一对临时消息，用原提问重新发送 ----
  // 带 retry: true 重发：后端发现历史末尾已是同内容的 user 消息时复用已持久化的那条，
  // 不再重复写入；刷新对话后不会出现两条相同的提问。
  const handleRetry = useCallback((placeholderId: string) => {
    const entry = sendErrors[placeholderId]
    if (!entry) return
    setSendErrors(prev => {
      const next = { ...prev }
      delete next[placeholderId]
      return next
    })
    setMessages(prev => prev.filter(m => m.id !== placeholderId && m.id !== entry.userId))
    void sendMessage(entry.userText, { retry: true })
  }, [sendErrors, sendMessage])

  // ---- 停止生成 ----
  const handleStop = useCallback(() => {
    cancelRef.current?.()
    finishStream()
  }, [finishStream])

  // ---- Agent 危险命令确认 ----
  const handleConfirm = useCallback(async (approved: boolean) => {
    if (!confirmState) return
    try {
      await confirmAgentTool(confirmState.confirmId, approved)
    } catch {
      // ignore
    }
    setConfirmState(null)
  }, [confirmState])

  // ---- 复制命令 ----
  const handleCopy = useCallback(async (cmd: string) => {
    try {
      await writeText(cmd)
      message.success('已复制')
    } catch (err) {
      message.error(`复制失败: ${err}`)
    }
  }, [message])

  const activeConv = conversations.find(c => c.id === activeId)

  // 点击「解释报错/优化命令」时才取 selection（避免每次 render 都遍历 buffer）
  // 如果终端有选中文本，会自动拼到提问内容里，用户不需要手动复制粘贴
  const handleQuickExplain = useCallback(() => {
    const sel = getSelectionFromContext(getTerminalContext)
    setInput(sel ? `解释这段终端输出的报错原因并给出修复建议：\n\n${sel}` : '解释这段输出的报错原因并给出修复建议')
    setTimeout(() => inputRef.current?.focus(), 30)
  }, [getTerminalContext])

  const handleQuickOptimize = useCallback(() => {
    const sel = getSelectionFromContext(getTerminalContext)
    setInput(sel ? `优化这条命令：\n\n\`\`\`bash\n${sel}\n\`\`\`` : '优化我接下来要粘贴的命令')
    setTimeout(() => inputRef.current?.focus(), 30)
  }, [getTerminalContext])

  return (
    <div style={{
      width: '100%',
      height: '100%',
      display: 'flex',
      flexDirection: 'column',
      background: 'var(--color-bg-container)',
    }}>
      {/* 头部：对话下拉 + 新建 + 关闭 */}
      <div style={{
        display: 'flex',
        alignItems: 'center',
        gap: 6,
        padding: '8px 10px',
        borderBottom: '1px solid var(--color-border)',
        flexShrink: 0,
      }}>
        <RobotOutlined style={{ color: 'var(--color-primary)', flexShrink: 0 }} />
        <Select
          size="small"
          style={{ flex: 1, minWidth: 0 }}
          value={activeId || undefined}
          onChange={setActiveId}
          placeholder={loadingConvs ? '加载中...' : '选择对话'}
          loading={loadingConvs}
          showSearch
          optionFilterProp="label"
          options={conversations.map(c => ({ label: c.title, value: c.id }))}
          notFoundContent={loadingConvs ? null : '暂无对话'}
          allowClear
        />
        {activeConv && (
          <Dropdown
            trigger={['click']}
            menu={{
              items: [
                { key: 'rename', label: '重命名', icon: <ReloadOutlined /> },
                { key: 'clear', label: '清空会话', icon: <ClearOutlined /> },
                { type: 'divider' as const },
                { key: 'delete', label: '删除对话', icon: <DeleteOutlined />, danger: true },
              ],
              onClick: ({ key }) => {
                if (key === 'rename') void handleRenameConversation(activeConv.id)
                else if (key === 'clear') void handleClearMessages(activeConv.id)
                else if (key === 'delete') void handleDeleteConversation(activeConv.id)
              },
            }}
          >
            <Tooltip title="对话操作">
              <Button size="small" type="text" icon={<MoreOutlined />} aria-label="对话操作" />
            </Tooltip>
          </Dropdown>
        )}
        <Tooltip title="新建对话">
          <Button size="small" type="text" icon={<PlusOutlined />} onClick={handleNewConversation} aria-label="新建对话" />
        </Tooltip>
        <Tooltip title="关闭">
          <Button size="small" type="text" icon={<CloseOutlined />} onClick={onClose} aria-label="关闭 AI 面板" />
        </Tooltip>
      </div>

      {/* 消息区 */}
      <div
        ref={messagesContainerRef}
        onScroll={handleMessagesScroll}
        style={{ flex: 1, overflow: 'auto', padding: '12px 10px' }}
        className="ai-chat-messages"
      >
        {loadingMsgs ? (
          <div style={{ textAlign: 'center', padding: 40 }}><Spin /></div>
        ) : messages.length === 0 ? (
          <div style={{ marginTop: 40 }}>
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={activeId ? '发送第一条消息开始对话' : '新建对话或从下拉选择'}
              style={{ marginTop: 0 }}
            />
            {activeId && (
              <div style={{ marginTop: 8 }}>
                <div style={{ fontSize: 12, color: 'var(--color-text-tertiary)', textAlign: 'center', marginBottom: 6 }}>
                  试试这些示例：
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, justifyContent: 'center' }}>
                  {EXAMPLE_PROMPTS.map(prompt => (
                    <Tag
                      key={prompt}
                      role="button"
                      tabIndex={0}
                      aria-label={`使用示例提问：${prompt}`}
                      style={{ margin: 0, cursor: 'pointer', fontSize: 12 }}
                      onClick={() => {
                        setInput(prompt)
                        setTimeout(() => inputRef.current?.focus(), 30)
                      }}
                      onKeyDown={e => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          setInput(prompt)
                          setTimeout(() => inputRef.current?.focus(), 30)
                        }
                      }}
                    >
                      {prompt}
                    </Tag>
                  ))}
                </div>
              </div>
            )}
          </div>
        ) : (
          <>
            {messages.map(m => (
              <MessageBubble
                key={m.id}
                message={m}
                streaming={m.id === streamingId}
                agentSteps={agentSteps[m.id]}
                error={sendErrors[m.id]?.error}
                onRetry={sendErrors[m.id] ? () => handleRetry(m.id) : undefined}
                onCopy={handleCopy}
                onInsert={onInsertCommand}
                onRun={onRunCommand}
              />
            ))}
            <div ref={messagesEndRef} />
          </>
        )}
      </div>

      {/* 输入区 */}
      <div style={{
        borderTop: '1px solid var(--color-border)',
        padding: '8px 10px',
        flexShrink: 0,
      }}>
        {/* 快捷提问 */}
        <div style={{
          display: 'flex',
          flexWrap: 'wrap',
          gap: 4,
          marginBottom: 6,
        }}>
          <Tooltip title="自动带上终端选中的内容">
            <Tag
              role="button"
              tabIndex={0}
              aria-label="解释报错（自动带上终端选中的内容）"
              style={{ margin: 0, cursor: 'pointer', fontSize: 11 }}
              onClick={handleQuickExplain}
              onKeyDown={e => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  handleQuickExplain()
                }
              }}
            >
              <BulbOutlined /> 解释报错
            </Tag>
          </Tooltip>
          <Tooltip title="自动带上终端选中的命令">
            <Tag
              role="button"
              tabIndex={0}
              aria-label="优化命令（自动带上终端选中的命令）"
              style={{ margin: 0, cursor: 'pointer', fontSize: 11 }}
              onClick={handleQuickOptimize}
              onKeyDown={e => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  handleQuickOptimize()
                }
              }}
            >
              <ThunderboltOutlined /> 优化命令
            </Tag>
          </Tooltip>
        </div>

        <Input.TextArea
          ref={inputRef}
          value={input}
          onChange={e => setInput(e.target.value)}
          placeholder="问点什么... (Enter 发送，Shift+Enter 换行)"
          autoSize={{ minRows: 2, maxRows: 6 }}
          onPressEnter={e => {
            // 中文/日文输入法组合中按回车是确认候选词（keyCode 229），不要发送
            if (e.nativeEvent.isComposing || e.keyCode === 229) return
            if (!e.shiftKey) {
              e.preventDefault()
              if (!sending) handleSend()
            }
          }}
          style={{ fontFamily: 'Menlo, Monaco, monospace', fontSize: 12, resize: 'none' }}
        />
        <div style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          marginTop: 6,
          gap: 8,
          flexWrap: 'wrap',
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
            {/* 整行可点，但点 Switch 自身时由 Switch 的 onChange 处理，避免点一次切两次 */}
            <Tooltip title={connectionId ? "AI 可自主执行命令查看系统状态、诊断问题，危险命令会弹窗确认" : "需要先连接服务器才能使用智能体"}>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 4,
                  cursor: connectionId ? 'pointer' : 'not-allowed',
                  fontSize: 12,
                  color: 'var(--color-text-secondary)',
                }}
                onClick={e => {
                  if ((e.target as HTMLElement).closest('[data-switch-control]')) return
                  if (!connectionId) return
                  setAgentEnabled(v => !v)
                }}
              >
                <RobotOutlined style={{ color: agentEnabled && connectionId ? 'var(--color-primary)' : undefined }} />
                <span style={{ color: agentEnabled && connectionId ? 'var(--color-primary)' : 'var(--color-text-tertiary)' }}>智能体</span>
                <span data-switch-control onClick={e => e.stopPropagation()}>
                  <Switch
                    size="small"
                    checked={agentEnabled && !!connectionId}
                    onChange={setAgentEnabled}
                    disabled={!connectionId}
                    aria-label="启用智能体（AI 自主执行命令）"
                  />
                </span>
              </div>
            </Tooltip>
            <Tooltip title="开启后，本轮会附带当前终端最近输出和选中文本">
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 4,
                  cursor: 'pointer',
                  fontSize: 12,
                  color: 'var(--color-text-secondary)',
                }}
                onClick={e => {
                  if ((e.target as HTMLElement).closest('[data-switch-control]')) return
                  setAttachContext(v => !v)
                }}
              >
                <PaperClipOutlined style={{ color: attachContext ? 'var(--color-primary)' : undefined }} />
                <span style={{ color: attachContext ? 'var(--color-primary)' : 'var(--color-text-tertiary)' }}>终端上下文</span>
                <span data-switch-control onClick={e => e.stopPropagation()}>
                  <Switch
                    size="small"
                    checked={attachContext}
                    onChange={setAttachContext}
                    aria-label="附带终端上下文"
                  />
                </span>
              </div>
            </Tooltip>
          </div>
          {sending ? (
            <Button
              size="small"
              danger
              icon={<StopOutlined />}
              onClick={handleStop}
            >
              停止
            </Button>
          ) : (
            <Button
              type="primary"
              size="small"
              icon={<SendOutlined />}
              disabled={!input.trim()}
              onClick={handleSend}
            >
              发送
            </Button>
          )}
        </div>
      </div>

      {/* Agent 危险命令确认弹窗 */}
      <Modal
        open={!!confirmState}
        title={(
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <ExclamationCircleOutlined style={{ color: 'var(--color-error)' }} />
            AI 请求执行命令
          </span>
        )}
        okText="允许执行"
        cancelText="拒绝"
        okButtonProps={{ danger: true }}
        mask={{ closable: false }}
        onOk={() => handleConfirm(true)}
        onCancel={() => handleConfirm(false)}
      >
        <p style={{ marginBottom: 8 }}>
          AI 想在{targetConnection
            ? `「${targetConnection.name}」（${targetConnection.username}@${targetConnection.host}）`
            : '当前服务器'}上执行以下命令：
        </p>
        <pre style={{
          padding: '8px 12px',
          background: 'color-mix(in srgb, var(--color-error) 8%, transparent)',
          border: '1px solid color-mix(in srgb, var(--color-error) 30%, transparent)',
          borderLeft: '3px solid var(--color-error)',
          borderRadius: 4,
          fontFamily: 'Menlo, Monaco, monospace',
          fontSize: 12,
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-all',
        }}>{confirmState?.command}</pre>
        <Alert
          type="warning"
          showIcon
          style={{ marginTop: 12 }}
          message="该命令会直接在远程主机上执行，可能修改、删除文件或影响服务，请确认这是你期望的操作。"
        />
      </Modal>
    </div>
  )
}

// ============ Agent 工具步骤展示 ============

/** 工具名 → 友好标签 */
const toolLabel: Record<string, string> = {
  exec_command: '执行命令',
  read_file: '读取文件',
  system_monitor: '系统监控',
  docker_action: 'Docker',
}

/** 把一个工具事件并入步骤列表：running 追加一条；done 把最后一条同名同参数的 running 步骤更新为它的结果 */
function mergeToolEvent(steps: ToolEvent[], tool: ToolEvent): ToolEvent[] {
  if (tool.status === 'running') return [...steps, { ...tool }]
  const updated = [...steps]
  for (let i = updated.length - 1; i >= 0; i--) {
    if (updated[i].name === tool.name && updated[i].args === tool.args && updated[i].status === 'running') {
      updated[i] = { ...tool }
      break
    }
  }
  return updated
}

function AgentSteps({ steps }: { steps: ToolEvent[] }) {
  if (!steps || steps.length === 0) return null
  return (
    <div style={{ marginBottom: 8 }}>
      {steps.map((s, i) => (
        <div key={i} style={{
          fontSize: 11,
          padding: '4px 8px',
          margin: '3px 0',
          background: s.success === false
            ? 'color-mix(in srgb, var(--color-error) 8%, transparent)'
            : 'var(--color-fill, rgba(128,128,128,0.08))',
          borderRadius: 4,
          border: '1px solid var(--color-border)',
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            {s.status === 'running' ? (
              <LoadingOutlined style={{ color: 'var(--color-primary)', fontSize: 11 }} />
            ) : s.success === false ? (
              <ExclamationCircleOutlined style={{ color: 'var(--color-error)', fontSize: 11 }} />
            ) : (
              <CheckCircleOutlined style={{ color: 'var(--color-success)', fontSize: 11 }} />
            )}
            <span style={{ color: 'var(--color-text-tertiary)', flexShrink: 0 }}>
              {toolLabel[s.name] || s.name}:
            </span>
            <code style={{
              color: 'var(--color-text-secondary)',
              fontFamily: 'Menlo, Monaco, monospace',
              fontSize: 11,
              wordBreak: 'break-all',
              flex: 1,
            }}>{s.args}</code>
          </div>
          {s.result && (
            <pre style={{
              margin: '4px 0 0 0',
              padding: '4px 6px',
              maxHeight: 80,
              overflow: 'auto',
              color: 'var(--color-text-tertiary)',
              fontSize: 12,
              fontFamily: 'Menlo, Monaco, monospace',
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-all',
              background: 'var(--color-fill, rgba(128,128,128,0.08))',
              borderRadius: 3,
            }}>{s.result.length > 200 ? s.result.slice(0, 200) + '…' : s.result}</pre>
          )}
        </div>
      ))}
    </div>
  )
}

// ============ 消息气泡（Markdown 渲染）============

const MessageBubble = memo(function MessageBubble({
  message: msg,
  streaming,
  agentSteps,
  error,
  onRetry,
  onCopy,
  onInsert,
  onRun,
}: {
  message: AiMessage
  streaming: boolean
  agentSteps?: ToolEvent[]
  /** 发送失败的错误信息（有值时不渲染正文，改为错误卡片 + 重试） */
  error?: string
  onRetry?: () => void
  onCopy: (cmd: string) => void
  onInsert?: (cmd: string) => void
  onRun?: (cmd: string) => void
}) {
  const isUser = msg.role === 'user'
  const ctx = parseContext(msg.context)
  // 流式且内容为空时显示加载态
  const isEmpty = streaming && msg.content === ''

  // 附带的上下文标签
  const contextTags = ctx && (ctx.recentOutput || ctx.selection || ctx.cwd) ? (
    <div style={{ marginBottom: 6, display: 'flex', flexWrap: 'wrap', gap: 4 }}>
      {ctx.selection && (
        <Tag color="blue" style={{ margin: 0, fontSize: 11 }}>
          <PaperClipOutlined /> 含选中内容
          {ctx.selection.length > 30 ? ` (${ctx.selection.slice(0, 30)}…)` : ` (${ctx.selection})`}
        </Tag>
      )}
      {ctx.recentOutput && (
        <Tag color="geekblue" style={{ margin: 0, fontSize: 11 }}>
          <PaperClipOutlined /> 含最近终端输出
        </Tag>
      )}
      {ctx.cwd && (
        <Tag style={{ margin: 0, fontSize: 11 }}><FolderOutlined /> {ctx.cwd}</Tag>
      )}
    </div>
  ) : null

  // ---- 用户消息：右对齐 + 气泡 ----
  if (isUser) {
    return (
      <div style={{ marginBottom: 16, display: 'flex', flexDirection: 'column', alignItems: 'flex-end' }}>
        {contextTags}
        <div style={{
          maxWidth: '85%',
          padding: '8px 12px',
          borderRadius: 12,
          borderTopRightRadius: 4,
          background: 'var(--color-primary)',
          color: 'var(--color-text-inverse)',
          fontSize: 13,
          lineHeight: 1.6,
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
        }}>
          {msg.content}
        </div>
      </div>
    )
  }

  // ---- AI 消息：左对齐 + 全宽 Markdown（无气泡）----
  return (
    <div style={{
      marginBottom: 16,
    }}>
      <div style={{
        fontSize: 11,
        color: 'var(--color-text-tertiary)',
        marginBottom: 4,
        fontWeight: 500,
      }}>
        AI
      </div>

      {contextTags}

      {/* Agent 工具执行步骤 */}
      <AgentSteps steps={agentSteps || []} />

      {/* 内容（失败时显示错误卡片 + 重试，不显示错误文本当正文） */}
      {error ? (
        <div style={{
          padding: '8px 10px',
          borderRadius: 6,
          border: '1px solid color-mix(in srgb, var(--color-error) 35%, transparent)',
          borderLeft: '3px solid var(--color-error)',
          background: 'color-mix(in srgb, var(--color-error) 8%, transparent)',
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, color: 'var(--color-error)', fontSize: 12, fontWeight: 500 }}>
            <ExclamationCircleOutlined />
            发送失败
          </div>
          <div style={{
            margin: '4px 0 8px',
            fontSize: 12,
            color: 'var(--color-text-secondary)',
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
          }}>
            {error}
          </div>
          {onRetry && (
            <Button size="small" icon={<ReloadOutlined />} onClick={onRetry}>重试</Button>
          )}
        </div>
      ) : isEmpty ? (
        <div style={{ padding: 4 }}><Spin size="small" /></div>
      ) : (
        <div className="ai-chat-content" style={{ position: 'relative', fontSize: 13, lineHeight: 1.6 }}>
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            rehypePlugins={[rehypeHighlight]}
            components={{
              code: (props) => <CodeBlock {...props} onCopy={onCopy} onInsert={onInsert} onRun={onRun} />,
            }}
          >
            {msg.content + (streaming ? ' ▍' : '')}
          </ReactMarkdown>
        </div>
      )}
    </div>
  )
}, (prev, next) => {
  // 自定义比较：id 相同时 role/context 必然不变，只需比 content（流式更新）和 streaming。
  // 忽略 onCopy/onInsert/onRun 引用变化（它们语义稳定，引用变化不应触发重渲）。
  // 这样流式拼接当前消息时，历史消息不会重渲（markdown 解析是 CPU 大头）。
  return (
    prev.message.id === next.message.id &&
    prev.message.content === next.message.content &&
    prev.streaming === next.streaming &&
    prev.agentSteps === next.agentSteps &&
    prev.error === next.error
  )
})

// ============ 代码块（带复制/插入/运行按钮）============

/**
 * react-markdown 传入的 children 里，React 元素上提取纯文本会用到的字段
 * （React 元素的 props 是 unknown，这里只声明需要的结构）
 */
type ReactElementWithChildren = { props: { children?: React.ReactNode } }

/**
 * 从 react-markdown 传入的 children（React node 数组）中递归提取纯文本。
 *
 * react-markdown v10 的 code 组件，block code 的 children 是多元素数组
 *（含高亮后的 <span>），直接 String(children) 会得到 "[object Object]"。
 */
function extractText(node: React.ReactNode): string {
  if (node == null || node === false) return ''
  if (typeof node === 'string') return node
  if (typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(extractText).join('')
  if (typeof node === 'object' && 'props' in node) {
    return extractText((node as ReactElementWithChildren).props.children)
  }
  return ''
}

/**
 * 判断代码块是否像可在终端执行的命令。
 * 只有 shell 类语言标注（bash/sh/zsh...）或无标注但内容是单行命令时才返回 true。
 * 排除：纯文本流程图（含 ↓→ 等箭头）、多行说明、配置文件、日志等。
 */
function isCommandLike(lang: string, text: string): boolean {
  // 明确标注的 shell 类语言 → 命令
  const SHELL_LANGS = ['bash', 'sh', 'shell', 'zsh', 'fish', 'ksh', 'csh']
  if (SHELL_LANGS.includes(lang.toLowerCase())) return true

  // 有其它语言标注（如 text, json, python, rust）→ 不是命令
  if (lang) return false

  // 无语言标注：用启发式判断
  const trimmed = text.trim()
  if (!trimmed) return false

  // 含箭头/流程图符号 → 是说明性文本，不是命令
  if (/[↓→←↑]/.test(trimmed)) return false

  // 多行内容：只有每行都像命令（以常见命令开头或含管道/重定向/&&）才视为命令
  const lines = trimmed.split('\n').filter(l => l.trim())
  if (lines.length > 1) {
    return lines.every(line => isSingleCommandLine(line))
  }

  // 单行：判断是否像命令
  return isSingleCommandLine(trimmed)
}

/** 判断单行文本是否像 shell 命令 */
function isSingleCommandLine(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed) return false
  // 常见命令前缀
  const CMD_PREFIXES = /^(sudo\s+)?(ls|cd|cat|grep|find|ps|docker|kubectl|systemctl|journalctl|ssh|scp|rsync|tar|zip|unzip|curl|wget|ping|netstat|ss|ifconfig|ip|df|du|free|top|htop|uname|whoami|who|last|head|tail|awk|sed|sort|uniq|wc|chmod|chown|mkdir|rmdir|rm|cp|mv|touch|echo|printf|export|source|alias|history|kill|killall|crontab|service|apt|apt-get|yum|dnf|brew|npm|npx|yarn|pnpm|git|mvn|gradle|cargo|go|python|python3|pip|java|javac|node|ruby|gem|make|cmake)\b/
  if (CMD_PREFIXES.test(trimmed)) return true
  // 管道 / 重定向 / 逻辑连接：必须像命令结构（管道符两边有内容、命令内重定向），
  // 而非普通文本里出现的孤立符号（如 "a > b"、英文分号、& 字符）。
  if (/\b\w+\s*\|/.test(trimmed)) return true       // xxx | yyy 管道
  if (/\b\w+\s*>{1,2}\s*\S/.test(trimmed)) return true // 命令重定向到文件
  if (/&&|\|\|/.test(trimmed)) return true           // 逻辑连接 && ||
  // 以 $ 或 # 提示符开头（shell 提示符，非注释）
  if (/^\$\s/.test(trimmed)) return true
  return false
}

function CodeBlock({
  className,
  children,
  onCopy,
  onInsert,
  onRun,
}: {
  className?: string
  children?: React.ReactNode
  onCopy: (cmd: string) => void
  onInsert?: (cmd: string) => void
  onRun?: (cmd: string) => void
}) {
  // react-markdown v10: inline code 无 className（language-xxx），block code 有
  const match = /language-(\w+)/.exec(className || '')
  const lang = match ? match[1] : ''
  // 从 React node 中提取纯文本（避免 [object Object]）
  const text = extractText(children).replace(/\n$/, '')
  // 判断是否 inline（无 className 且 children 是单行短文本）
  const isInline = !className && !text.includes('\n')

  if (isInline) {
    return (
      <code style={{
        padding: '1px 4px',
        borderRadius: 3,
        background: 'var(--color-fill, rgba(128,128,128,0.15))',
        fontFamily: 'Menlo, Monaco, monospace',
        fontSize: '0.9em',
      }}>
        {children}
      </code>
    )
  }

  // 只有命令类代码块才显示插入终端/运行按钮（普通文本、配置、流程图等只保留复制）
  const runnable = isCommandLike(lang, text)

  return (
    <div style={{ margin: '6px 0' }}>
      <div style={{
        background: 'var(--color-bg-elevated)',
        border: '1px solid var(--color-border)',
        borderRadius: 4,
        overflow: 'hidden',
      }}>
        {lang && (
          <div style={{
            fontSize: 12,
            color: 'var(--color-text-tertiary)',
            padding: '2px 8px',
            borderBottom: '1px solid var(--color-border)',
            background: 'var(--color-fill, transparent)',
            textTransform: 'uppercase',
          }}>
            {lang}
          </div>
        )}
        <pre
          className={className}
          style={{
            margin: 0,
            padding: '6px 8px',
            fontFamily: 'Menlo, Monaco, monospace',
            fontSize: 12,
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
            overflowX: 'auto',
          }}
        >
          {children}
        </pre>
        {/* 代码块操作：复制始终显示；插入终端/运行仅对命令类代码块显示 */}
        <div style={{
          display: 'flex',
          gap: 4,
          padding: '4px 6px',
          borderTop: '1px solid var(--color-border)',
          background: 'var(--color-fill, transparent)',
          justifyContent: 'flex-end',
        }}>
          <Button size="small" type="text" icon={<CopyOutlined />}
            onClick={() => onCopy(text)}
            style={{ fontSize: 11 }}
          >复制</Button>
          {runnable && onInsert && (
            <Button size="small" type="text" icon={<PlayCircleOutlined />}
              onClick={() => onInsert(text)}
              style={{ fontSize: 11 }}
            >插入终端</Button>
          )}
          {runnable && onRun && (
            <Button size="small" type="text" danger icon={<SendOutlined />}
              onClick={() => onRun(text)}
              style={{ fontSize: 11 }}
            >运行</Button>
          )}
        </div>
      </div>
    </div>
  )
}
