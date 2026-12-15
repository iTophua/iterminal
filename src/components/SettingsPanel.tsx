import { Modal, Select, Slider, Typography, Button, Menu, Spin, Radio, Divider, Switch, message, Input, Tag, Space, Tooltip, Badge, Segmented } from 'antd'
import { useTerminalStore, type TerminalSettings, type ShortcutSettings, formatShortcutForDisplay } from '../stores/terminalStore'
import { useThemeStore } from '../stores/themeStore'
import { useLicenseStore } from '../stores/licenseStore'
import { useHistoryStore } from '../stores/historyStore'
import { useUpdateStore } from '../stores/updateStore'

import { useState, useEffect, useCallback } from 'react'
import { useNavigate } from 'react-router-dom'
import { CodeOutlined, BgColorsOutlined, KeyOutlined, InfoCircleOutlined, SunOutlined, MoonOutlined, DesktopOutlined, CloudServerOutlined, CheckCircleOutlined, CopyOutlined, CrownOutlined, ReloadOutlined, CheckOutlined, RobotOutlined, CloudDownloadOutlined, SafetyCertificateOutlined } from '@ant-design/icons'
import KnownHostsSettings from './KnownHostsSettings'
import AboutSettings from './AboutSettings'
import HighlightRulesSettings from './HighlightRulesSettings'
import SyncSettings from './SyncSettings'
import { terminalThemesList } from '../styles/themes/terminal-themes'
import { themeList } from '../styles/themes/app-themes'
import { COCKPIT_THEME_LIST } from '../styles/themes/cockpit-themes'
import { invoke } from '@tauri-apps/api/core'
import { getVersion } from '@tauri-apps/api/app'
import { open } from '@tauri-apps/plugin-shell'
import { STORAGE_KEYS } from '../config/constants'
import { getAiConfig, saveAiConfig, listAiModels, testAiConnection, AI_BASE_URL_PRESETS, type AiConfig } from '../services/ai'
import { resolveSessionLogDir } from '../services/sessionLog'
import { terminalFontStack } from '../utils/terminalFont'
import { FONT_WEIGHT_VALUE, LETTER_SPACING_PX } from '../utils/terminalOptions'

const { Text } = Typography

interface SettingsPanelProps {
  visible: boolean
  onClose: () => void
}

const PREVIEW_TEXT = `$ ls -la
total 48
drwxr-xr-x  12 user  staff   384 Mar 14 10:00 .
-rw-r--r--   1 user  staff  1234 Mar 14 10:00 config.json
[INFO] Server started on port 8080
user@server:~$ echo "Hello, Terminal!"
Hello, Terminal!`

type SettingCategory = 'appearance' | 'terminal' | 'security' | 'sync' | 'mcp' | 'ai' | 'license' | 'shortcuts' | 'about'

const SETTING_CATEGORIES = [
  { key: 'appearance', label: '外观', icon: <BgColorsOutlined /> },
  { key: 'terminal', label: '终端', icon: <CodeOutlined /> },
  { key: 'security', label: '安全', icon: <SafetyCertificateOutlined /> },
  { key: 'sync', label: '云同步', icon: <CloudDownloadOutlined /> },
  { key: 'mcp', label: 'MCP', icon: <CloudServerOutlined /> },
  { key: 'ai', label: 'AI 助手', icon: <RobotOutlined /> },
  { key: 'shortcuts', label: '快捷键', icon: <KeyOutlined /> },
  { key: 'about', label: '关于', icon: <InfoCircleOutlined /> },
]

export default function SettingsPanel({ visible, onClose }: SettingsPanelProps) {
  const terminalSettings = useTerminalStore(state => state.terminalSettings)
  const updateTerminalSettings = useTerminalStore(state => state.updateTerminalSettings)
  const shortcutSettings = useTerminalStore(state => state.shortcutSettings)
  const updateShortcutSettings = useTerminalStore(state => state.updateShortcutSettings)
  const importShellHistory = useHistoryStore(state => state.importShellHistory)
  const clearImportedHistory = useHistoryStore(state => state.clearImportedHistory)
  const resetShortcutSettings = useTerminalStore(state => state.resetShortcutSettings)
  const availableFonts = useTerminalStore(state => state.availableFonts)
  const fontsLoading = useTerminalStore(state => state.fontsLoading)
  const reloadFonts = useTerminalStore(state => state.reloadFonts)
  
  const layoutMode = useTerminalStore(state => state.layoutMode)
  const setLayoutMode = useTerminalStore(state => state.setLayoutMode)
  const cockpitTheme = useTerminalStore(state => state.cockpitTheme)
  const setCockpitTheme = useTerminalStore(state => state.setCockpitTheme)
  const cockpitFontSize = useTerminalStore(state => state.cockpitFontSize)
  const setCockpitFontSize = useTerminalStore(state => state.setCockpitFontSize)

  const appThemeMode = useThemeStore(state => state.appThemeMode)
  const selectedTheme = useThemeStore(state => state.selectedTheme)
  const terminalTheme = useThemeStore(state => state.terminalTheme)
  const setAppThemeMode = useThemeStore(state => state.setAppThemeMode)
  const setSelectedTheme = useThemeStore(state => state.setSelectedTheme)
  const setTerminalTheme = useThemeStore(state => state.setTerminalTheme)
  
  const navigate = useNavigate()
  // 独立终端窗口没有主 app 的页面栈，切换布局后不导航（原地切换渲染）
  const isStandaloneWindow = window.location.hash.startsWith('#/terminal-window')

  const [activeCategory, setActiveCategory] = useState<SettingCategory>(() => {
    const saved = localStorage.getItem('iterminal_settings_category')
    return (saved as SettingCategory) || 'appearance'
  })
  
  const handleCategoryChange = useCallback((category: SettingCategory) => {
    setActiveCategory(category)
    localStorage.setItem('iterminal_settings_category', category)
  }, [])

  const hasUpdate = useUpdateStore(s => Boolean(s.updateInfo?.has_update))

  useEffect(() => {
    const onOpenCategory = (e: Event) => {
      const category = (e as CustomEvent<SettingCategory>).detail
      if (category) {
        handleCategoryChange(category)
      }
    }
    window.addEventListener('iterminal:open-settings-category', onOpenCategory)
    return () => window.removeEventListener('iterminal:open-settings-category', onOpenCategory)
  }, [handleCategoryChange])
  // 设置改动即时生效：直接写入 store（它负责持久化），不再有「保存 / 取消」。
  // 两个滑块拖动时先用草稿值预览，松手才真正应用到所有终端——字体、回滚缓冲区一变终端就要重排
  const [fontSizeDraft, setFontSizeDraft] = useState<number | null>(null)
  const [scrollbackDraft, setScrollbackDraft] = useState<number | null>(null)
  const [mcpEnabled, setMcpEnabled] = useState(() => {
    const saved = localStorage.getItem(STORAGE_KEYS.MCP_ENABLED)
    return saved ? saved === 'true' : false
  })
  const [mcpLoading, setMcpLoading] = useState(false)
  const [mcpToken, setMcpToken] = useState<string | null>(null)
  const [mcpTokenFile, setMcpTokenFile] = useState('~/.iterminal/mcp_token')
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [appVersion, setAppVersion] = useState<string>('')
  
  const licenseInfo = useLicenseStore(state => state.licenseInfo)
  const licenseLoading = useLicenseStore(state => state.loading)
  const fetchLicense = useLicenseStore(state => state.fetchLicense)
  const verifyLicense = useLicenseStore(state => state.verifyLicense)
  const [licenseKey, setLicenseKey] = useState('')
  const [editingShortcutKey, setEditingShortcutKey] = useState<string | null>(null)
  const [tempShortcutKey, setTempShortcutKey] = useState<string>('')

  // ============ AI 助手配置状态 ============
  const aiFeatureAvailable = useLicenseStore(state => state.isFeatureAvailable('ai_assistant'))
  const [aiConfig, setAiConfig] = useState<AiConfig | null>(null)
  const [aiBaseUrl, setAiBaseUrl] = useState('')
  const [aiApiKey, setAiApiKey] = useState('')
  const [aiModel, setAiModel] = useState('')
  const [aiModels, setAiModels] = useState<string[]>([])
  const [aiSaving, setAiSaving] = useState(false)
  const [aiFetchingModels, setAiFetchingModels] = useState(false)
  const [aiTesting, setAiTesting] = useState(false)

  useEffect(() => {
    if (!editingShortcutKey) return

    const handleKeyDown = (e: KeyboardEvent) => {
      e.preventDefault()
      e.stopPropagation()
      
      if (e.key === 'Escape') {
        setEditingShortcutKey(null)
        setTempShortcutKey('')
        return
      }
      
      if (e.key === 'Delete' || e.key === 'Backspace') {
        updateShortcutSettings({ [editingShortcutKey as keyof ShortcutSettings]: '' })
        setEditingShortcutKey(null)
        setTempShortcutKey('')
        return
      }
      
      if (e.key === 'Enter') {
        updateShortcutSettings({ [editingShortcutKey as keyof ShortcutSettings]: tempShortcutKey })
        setEditingShortcutKey(null)
        setTempShortcutKey('')
        return
      }
      
      const isMac = navigator.platform.toUpperCase().indexOf('MAC') >= 0
      const parts: string[] = []
      
      if (e.ctrlKey) parts.push('Ctrl')
      if (e.altKey) parts.push('Alt')
      if (e.shiftKey) parts.push('Shift')
      if (isMac && e.metaKey) parts.push('Cmd')
      if (!isMac && e.metaKey) parts.push('Meta')
      
      const modifierKeys = ['Control', 'Shift', 'Alt', 'Meta']
      
      if (!modifierKeys.includes(e.key)) {
        const codeToKey: Record<string, string> = {
          'Space': 'Space',
          'ArrowUp': 'Up',
          'ArrowDown': 'Down',
          'ArrowLeft': 'Left',
          'ArrowRight': 'Right',
          'Enter': 'Enter',
          'Backspace': 'Backspace',
          'Delete': 'Delete',
          'Tab': 'Tab',
        }
        
        let keyName = e.code
        if (keyName.startsWith('Key')) {
          keyName = keyName.slice(3)
        } else if (keyName.startsWith('Digit')) {
          keyName = keyName.slice(5)
        } else if (keyName.startsWith('Numpad')) {
          keyName = 'Num' + keyName.slice(6)
        } else if (codeToKey[keyName]) {
          keyName = codeToKey[keyName]
        }
        
        parts.push(keyName.toUpperCase())
      }
      
      setTempShortcutKey(parts.join('+'))
    }

    const handleBlur = () => {
      if (editingShortcutKey) {
        updateShortcutSettings({ [editingShortcutKey as keyof ShortcutSettings]: tempShortcutKey })
      }
      setEditingShortcutKey(null)
      setTempShortcutKey('')
    }

    window.addEventListener('keydown', handleKeyDown, true)
    window.addEventListener('mousedown', handleBlur, true)
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true)
      window.removeEventListener('mousedown', handleBlur, true)
    }
  }, [editingShortcutKey, tempShortcutKey, updateShortcutSettings])

  useEffect(() => {
    const fetchVersion = async () => {
      try {
        const version = await getVersion()
        setAppVersion(version)
      } catch (e) {
        console.error('Failed to get app version:', e)
        setAppVersion('1.0.0')
      }
    }
    fetchVersion()
  }, [])

  useEffect(() => {
    const checkMcpStatus = async () => {
      try {
        const running = await invoke<boolean>('is_api_server_running')
        const saved = localStorage.getItem(STORAGE_KEYS.MCP_ENABLED)
        const enabled = saved ? saved === 'true' : false
        if (enabled && !running) {
          await invoke('start_api_server_command')
        } else if (!enabled && running) {
          await invoke('stop_api_server')
        }
        // 加载 API token
        const token = await invoke<string | null>('get_mcp_token')
        setMcpToken(token)
        // token 文件的位置跟构建有关（开发构建是 mcp_token-dev），由后端给
        setMcpTokenFile(await invoke<string>('get_mcp_token_file'))
      } catch (e) {
        console.error('Failed to check MCP status:', e)
      }
    }
    checkMcpStatus()
  }, [])

  const handleMcpToggle = async (checked: boolean) => {
    setMcpLoading(true)
    try {
      if (checked) {
        await invoke('start_api_server_command')
        setMcpEnabled(true)
        localStorage.setItem(STORAGE_KEYS.MCP_ENABLED, 'true')
      } else {
        await invoke('stop_api_server')
        setMcpEnabled(false)
        localStorage.setItem(STORAGE_KEYS.MCP_ENABLED, 'false')
      }
      // 通知其他组件 MCP 状态变更
      window.dispatchEvent(new CustomEvent('mcp-status-change', { detail: checked }))
    } catch (e) {
      message.error(`MCP 服务${checked ? '启动' : '停止'}失败: ${e}`)
    } finally {
      setMcpLoading(false)
    }
  }

  const handleResetToken = async () => {
    try {
      const newToken = await invoke<string>('reset_mcp_token')
      setMcpToken(newToken)
      // 重启 API 服务让新 token 生效
      if (mcpEnabled) {
        await invoke('stop_api_server')
        await invoke('start_api_server_command')
      }
      message.success('Token 已重置')
    } catch (e) {
      message.error(`重置 Token 失败: ${e}`)
    }
  }

  useEffect(() => {
    if (visible) {
      fetchLicense()
    }
  }, [visible, fetchLicense])

  // 进入 AI 助手分类时加载已存配置（apiKey 脱敏：只回 hasApiKey）
  useEffect(() => {
    if (visible && activeCategory === 'ai') {
      getAiConfig()
        .then(cfg => {
          setAiConfig(cfg)
          setAiBaseUrl(cfg.baseUrl || '')
          setAiModel(cfg.model || '')
          // apiKey 输入框留空；后端保存时空字符串/undefined 表示不变
          setAiApiKey('')
        })
        .catch(err => message.error(`加载 AI 配置失败: ${err}`))
    }
  }, [visible, activeCategory])

  const handleFontChange = (value: TerminalSettings['fontFamily']) => {
    updateTerminalSettings({ fontFamily: value })
  }

  const handleFontSizeChange = (value: number) => {
    setFontSizeDraft(null)
    updateTerminalSettings({ fontSize: value })
  }

  const handleScrollbackChange = (value: number) => {
    setScrollbackDraft(null)
    updateTerminalSettings({ scrollback: value })
  }

  const handleCopyOnSelectChange = (checked: boolean) => {
    updateTerminalSettings({ copyOnSelect: checked })
  }

  const handleCursorStyleChange = (value: 'block' | 'underline' | 'bar') => {
    updateTerminalSettings({ cursorStyle: value })
  }

  const handleCursorBlinkChange = (checked: boolean) => {
    updateTerminalSettings({ cursorBlink: checked })
  }

  const handleCommandSuggestionsChange = (checked: boolean) => {
    updateTerminalSettings({ commandSuggestions: checked })
  }

  const handleImportServerHistoryChange = (checked: boolean) => {
    updateTerminalSettings({ importServerHistory: checked })
    if (!checked) {
      // 关掉：已导入的立即作废；重新打开后下次连接再导入
      clearImportedHistory()
    } else {
      // 打开：已连接的服务器现在就导入
      for (const conn of useTerminalStore.getState().connectedConnections) {
        void importShellHistory(conn.connectionId)
      }
    }
  }

  const handleSessionLogEnabledChange = (checked: boolean) => {
    updateTerminalSettings({ sessionLogEnabled: checked })
  }

  const handleSessionLogDirChange = (value: string) => {
    updateTerminalSettings({ sessionLogDir: value })
  }

  const handleOpenSessionLogDir = async () => {
    try {
      await open(await resolveSessionLogDir(terminalSettings.sessionLogDir))
    } catch (err) {
      message.error(`无法打开日志目录: ${err}`)
    }
  }

  const renderTerminalSettings = () => (
    <div style={{ padding: '0 16px' }}>
      <Text strong style={{ color: 'var(--color-text)', display: 'block', marginBottom: 16 }}>
        终端设置
      </Text>

      <div style={{ marginBottom: 20 }}>
        <Text style={{ color: 'var(--color-text-secondary)', display: 'block', marginBottom: 8 }}>
          回滚缓冲区: {(scrollbackDraft ?? terminalSettings.scrollback).toLocaleString()} 行
        </Text>
        <Slider
          min={100}
          max={100000}
          step={100}
          value={scrollbackDraft ?? terminalSettings.scrollback}
          onChange={value => setScrollbackDraft(value)}
          onChangeComplete={handleScrollbackChange}
          marks={{ 100: '100', 10000: '1万', 50000: '5万', 100000: '10万' }}
        />
      </div>

      <div style={{ marginBottom: 20 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <Text style={{ color: 'var(--color-text-secondary)' }}>选中即复制</Text>
          <Switch
            checked={terminalSettings.copyOnSelect}
            onChange={handleCopyOnSelectChange}
          />
        </div>
        <Text type="secondary" style={{ fontSize: 12, display: 'block', marginTop: 4 }}>
          选中终端文本时自动复制到剪贴板
        </Text>
      </div>

      <div style={{ marginBottom: 20 }}>
        <Text style={{ color: 'var(--color-text-secondary)', display: 'block', marginBottom: 8 }}>
          光标样式
        </Text>
        <Select
          value={terminalSettings.cursorStyle}
          onChange={handleCursorStyleChange}
          options={[
            { value: 'block', label: '块状' },
            { value: 'underline', label: '下划线' },
            { value: 'bar', label: '竖线' },
          ]}
          style={{ width: '100%' }}
        />
      </div>

      <div style={{ marginBottom: 20 }}>
        <Text style={{ color: 'var(--color-text-secondary)', display: 'block', marginBottom: 8 }}>
          未聚焦时的光标
        </Text>
        <Segmented
          block
          value={terminalSettings.cursorInactiveStyle}
          onChange={(v) => updateTerminalSettings({ cursorInactiveStyle: v as TerminalSettings['cursorInactiveStyle'] })}
          options={[
            { value: 'bar', label: '细线' },
            { value: 'outline', label: '空心框' },
            { value: 'none', label: '不显示' },
          ]}
        />
        <Text type="secondary" style={{ fontSize: 12, display: 'block', marginTop: 4 }}>
          分屏或驾驶舱里没选中的终端不再画空心方块，只留一条细线（或不显示）
        </Text>
      </div>

      <div style={{ marginBottom: 20 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <Text style={{ color: 'var(--color-text-secondary)' }}>光标闪烁</Text>
          <Switch
            checked={terminalSettings.cursorBlink}
            onChange={handleCursorBlinkChange}
          />
        </div>
      </div>

      <div style={{ marginBottom: 20 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <Text style={{ color: 'var(--color-text-secondary)' }}>加粗文字显示为亮色</Text>
          <Switch
            checked={terminalSettings.boldAsBright}
            onChange={(checked) => updateTerminalSettings({ boldAsBright: checked })}
          />
        </div>
        <Text type="secondary" style={{ fontSize: 12, display: 'block', marginTop: 4 }}>
          传统终端行为：加粗的同时把颜色换成调色板里的亮色。关掉后加粗只是变粗，颜色和普通文字一致，日志级别颜色更统一
        </Text>
      </div>

      <div style={{ marginBottom: 20 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <Text style={{ color: 'var(--color-text-secondary)' }}>颜色太暗时自动提亮</Text>
          <Switch
            checked={terminalSettings.minContrast}
            onChange={(checked) => updateTerminalSettings({ minContrast: checked })}
          />
        </div>
        <Text type="secondary" style={{ fontSize: 12, display: 'block', marginTop: 4 }}>
          文字和背景对比度不足时自动把文字调亮到能看清为止（会改动主题原本的颜色，略增开销）
        </Text>
      </div>

      <div style={{ marginBottom: 20 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <Text style={{ color: 'var(--color-text-secondary)' }}>平滑滚动</Text>
          <Switch
            checked={terminalSettings.smoothScroll}
            onChange={(checked) => updateTerminalSettings({ smoothScroll: checked })}
          />
        </div>
        <Text type="secondary" style={{ fontSize: 12, display: 'block', marginTop: 4 }}>
          滚轮滚动带一小段过渡动画。快速翻长日志时会略显拖沓，觉得不跟手就关掉
        </Text>
      </div>

      <div style={{ marginBottom: 20 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <Text style={{ color: 'var(--color-text-secondary)' }}>宽度超出时缩小字符</Text>
          <Switch
            checked={terminalSettings.rescaleWideGlyphs}
            onChange={(checked) => updateTerminalSettings({ rescaleWideGlyphs: checked })}
          />
        </div>
        <Text type="secondary" style={{ fontSize: 12, display: 'block', marginTop: 4 }}>
          中文等宽字符或图标超出格子时自动缩小塞进去，避免相邻字符被盖住。只在 GPU 渲染下生效
        </Text>
      </div>

      <div style={{ marginBottom: 20 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <Text style={{ color: 'var(--color-text-secondary)' }}>命令提示：输入时给出灰字建议</Text>
          <Switch
            checked={terminalSettings.commandSuggestions}
            onChange={handleCommandSuggestionsChange}
          />
        </div>
        <Text type="secondary" style={{ fontSize: 12, display: 'block', marginTop: 4 }}>
          → 接受建议，⌥↑ / ⌥↓ 切换候选，Esc 隐藏。Tab 仍是服务器自带的补全
        </Text>
      </div>

      <div style={{ marginBottom: 20 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <Text style={{ color: 'var(--color-text-secondary)' }}>命令提示：导入服务器历史</Text>
          <Switch
            checked={terminalSettings.importServerHistory}
            onChange={handleImportServerHistoryChange}
          />
        </div>
        <Text type="secondary" style={{ fontSize: 12, display: 'block', marginTop: 4 }}>
          连接时读取服务器上的 shell 历史（~/.bash_history 等）作为命令提示的候选，不写入本地历史
        </Text>
      </div>

      <div style={{ marginBottom: 20 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <Text style={{ color: 'var(--color-text-secondary)' }}>命令耗时与退出码（Shell 集成）</Text>
          <Switch
            checked={terminalSettings.shellIntegration}
            onChange={(checked) => updateTerminalSettings({ shellIntegration: checked })}
          />
        </div>
        <Text type="secondary" style={{ fontSize: 12, display: 'block', marginTop: 4 }}>
          识别终端 OSC 133 序列，命令完成后轻提示耗时与非零退出码，不改动远端 Shell 配置
        </Text>
      </div>

      <div style={{ marginBottom: 20 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <Text style={{ color: 'var(--color-text-secondary)' }}>远程复制同步到本机剪贴板</Text>
          <Switch
            checked={terminalSettings.osc52Clipboard}
            onChange={(checked) => updateTerminalSettings({ osc52Clipboard: checked })}
          />
        </div>
        <Text type="secondary" style={{ fontSize: 12, display: 'block', marginTop: 4 }}>
          在远程 tmux、vim 等程序里复制的内容直接进本机剪贴板（OSC 52），不用再拖选。只接收写入；仅当应用在前台、且该终端正在输入时生效，后台会话不会覆盖你正在用的剪贴板。远程程序读不到本机剪贴板
        </Text>
      </div>

      <div style={{ marginBottom: 20 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <Text style={{ color: 'var(--color-text-secondary)' }}>会话日志：把终端输出记录到本地文件</Text>
          <Switch
            checked={terminalSettings.sessionLogEnabled}
            onChange={handleSessionLogEnabledChange}
          />
        </div>
        {terminalSettings.sessionLogEnabled && (
          <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
            <Input
              value={terminalSettings.sessionLogDir}
              onChange={(e) => handleSessionLogDirChange(e.target.value)}
              placeholder="~/iTerminal/logs"
              style={{ fontFamily: 'monospace' }}
            />
            <Button onClick={() => void handleOpenSessionLogDir()}>打开目录</Button>
          </div>
        )}
        <Text type="secondary" style={{ fontSize: 12, display: 'block', marginTop: 4 }}>
          每个会话一个文本文件（去掉颜色等转义序列，保留命令输出），文件名含连接名和时间。开启后从当前还在输出的会话开始记录，关掉立即停止。
          日志里可能有命令输出带出的敏感信息，注意保管。
        </Text>
      </div>

      <div style={{ marginBottom: 20 }}>
        <Text style={{ color: 'var(--color-text-secondary)', display: 'block', marginBottom: 8 }}>
          字体 {fontsLoading && <Spin size="small" />}
        </Text>
        <div style={{ display: 'flex', gap: 8 }}>
          <Select
            value={terminalSettings.fontFamily}
            onChange={handleFontChange}
            options={availableFonts.map(font => ({
              value: font,
              label: font,
            }))}
            style={{ flex: 1 }}
            popupMatchSelectWidth
            disabled={fontsLoading || availableFonts.length === 0}
            showSearch
            filterOption={(input, option) =>
              (option?.label ?? '').toLowerCase().includes(input.toLowerCase())
            }
          />
          <Tooltip title="重新加载字体列表">
            <Button
              icon={<ReloadOutlined />}
              loading={fontsLoading}
              onClick={() => reloadFonts()}
            />
          </Tooltip>
        </div>
        <div style={{ display: 'flex', gap: 12, marginTop: 10 }}>
          <div style={{ flex: 1 }}>
            <Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 4 }}>字重</Text>
            <Segmented
              block
              value={terminalSettings.fontWeight}
              onChange={(v) => updateTerminalSettings({ fontWeight: v as TerminalSettings['fontWeight'] })}
              options={[
                { value: 'light', label: '细' },
                { value: 'normal', label: '常规' },
                { value: 'medium', label: '中等' },
              ]}
            />
          </div>
          <div style={{ flex: 1 }}>
            <Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 4 }}>字距</Text>
            <Segmented
              block
              value={terminalSettings.letterSpacing}
              onChange={(v) => updateTerminalSettings({ letterSpacing: v as TerminalSettings['letterSpacing'] })}
              options={[
                { value: 'tight', label: '紧凑' },
                { value: 'normal', label: '标准' },
                { value: 'loose', label: '宽松' },
              ]}
            />
          </div>
        </div>
        <Text type="secondary" style={{ fontSize: 12, display: 'block', marginTop: 6 }}>
          字重和字距对本地已装的字体同样生效；所选字体没有「细」或「中等」字重时按常规显示
        </Text>
      </div>

      {layoutMode !== 'cockpit' ? (
      <div style={{ marginBottom: 20 }}>
        <Text style={{ color: 'var(--color-text-secondary)', display: 'block', marginBottom: 8 }}>
          字体大小: {(fontSizeDraft ?? terminalSettings.fontSize)}px
        </Text>
        <Slider
          min={10}
          max={24}
          value={fontSizeDraft ?? terminalSettings.fontSize}
          onChange={value => setFontSizeDraft(value)}
          onChangeComplete={handleFontSizeChange}
          marks={{ 10: '10', 14: '14', 18: '18', 24: '24' }}
        />
      </div>
      ) : (
      <div style={{ marginBottom: 20 }}>
        <Text style={{ color: 'var(--color-text-secondary)', display: 'block', marginBottom: 8 }}>
          终端字号（驾驶舱）: {cockpitFontSize}px
        </Text>
        <Slider
          min={10}
          max={18}
          value={cockpitFontSize}
          onChange={(v) => setCockpitFontSize(v as number)}
          marks={{ 10: '10', 12: '12', 14: '14', 18: '18' }}
        />
        <Text type="secondary" style={{ fontSize: 12 }}>
          驾驶舱布局使用独立终端字号（浮动窗口更小）；全局字号在经典布局下生效
        </Text>
      </div>
      )}

      <div>
        <Text style={{ color: 'var(--color-text-secondary)', display: 'block', marginBottom: 8 }}>
          预览
        </Text>
        <div
          className="term-font-preview"
          style={{
            background: 'var(--color-bg-container)',
            border: '1px solid var(--color-border)',
            borderRadius: 6,
            padding: 12,
            fontFamily: terminalFontStack(terminalSettings.fontFamily),
            fontWeight: FONT_WEIGHT_VALUE[terminalSettings.fontWeight],
            letterSpacing: `${LETTER_SPACING_PX[terminalSettings.letterSpacing]}px`,
            fontSize: terminalSettings.fontSize,
            color: 'var(--color-text)',
            whiteSpace: 'pre-wrap',
            lineHeight: 1.5,
            overflow: 'auto',
            maxHeight: 200,
          }}
        >
          {PREVIEW_TEXT}
        </div>
      </div>

      <HighlightRulesSettings />
    </div>
  )

  const renderAppearanceSettings = () => (
    <div style={{ padding: '0 16px' }}>
      <Text strong style={{ color: 'var(--color-text)', display: 'block', marginBottom: 16 }}>
        外观设置
      </Text>

      {/* 界面布局：经典 / 驾驶舱 */}
      <div style={{ marginBottom: 24 }}>
        <Text style={{ color: 'var(--color-text-secondary)', display: 'block', marginBottom: 12 }}>
          界面布局
        </Text>
        <div style={{ display: 'flex', gap: 12 }}>
          <div
            onClick={() => { setLayoutMode('classic'); if (!isStandaloneWindow) navigate('/terminal') }}
            style={{
              flex: 1, cursor: 'pointer', borderRadius: 10, padding: 12,
              border: `1.5px solid ${layoutMode === 'classic' ? 'var(--color-primary)' : 'var(--color-border)'}`,
              background: layoutMode === 'classic' ? 'var(--color-primary-subtle)' : 'var(--color-bg-container)',
            }}
          >
            <div style={{ fontWeight: 600, marginBottom: 4, color: 'var(--color-text)' }}>经典布局</div>
            <div style={{ fontSize: 12, color: 'var(--color-text-tertiary)', lineHeight: 1.6 }}>
              连接标签页 + 分栏分屏，适合长时间多会话并行
            </div>
          </div>
          <div
            onClick={() => { setLayoutMode('cockpit'); if (!isStandaloneWindow) navigate('/terminal') }}
            style={{
              flex: 1, cursor: 'pointer', borderRadius: 10, padding: 12,
              border: `1.5px solid ${layoutMode === 'cockpit' ? 'var(--color-primary)' : 'var(--color-border)'}`,
              background: layoutMode === 'cockpit' ? 'var(--color-primary-subtle)' : 'var(--color-bg-container)',
            }}
          >
            <div style={{ fontWeight: 600, marginBottom: 4, color: 'var(--color-text)' }}>驾驶舱布局</div>
            <div style={{ fontSize: 12, color: 'var(--color-text-tertiary)', lineHeight: 1.6 }}>
              可拖动浮动终端窗口 + 底部停靠栏，主机入口走 ⌘K 与连接管理
            </div>
          </div>
        </div>
        {layoutMode === 'cockpit' && (
          <div style={{ marginTop: 12 }}>
            <Text style={{ color: 'var(--color-text-secondary)', display: 'block', marginBottom: 8 }}>
              驾驶舱主题
            </Text>
            <div style={{ display: 'flex', gap: 8 }}>
              {COCKPIT_THEME_LIST.map(t => (
                <div
                  key={t.id}
                  onClick={() => setCockpitTheme(t.id)}
                  title={t.desc}
                  style={{
                    display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer',
                    padding: '4px 12px', borderRadius: 999,
                    border: `1px solid ${cockpitTheme === t.id ? 'var(--color-primary)' : 'var(--color-border)'}`,
                    color: cockpitTheme === t.id ? 'var(--color-primary)' : 'var(--color-text-secondary)',
                  }}
                >
                  <span style={{ width: 10, height: 10, borderRadius: '50%', background: t.swatch }} />
                  {t.name}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* 经典布局专属：应用配色主题 + 终端主题（驾驶舱布局由驾驶舱主题接管终端配色） */}
      {layoutMode === 'classic' && (
      <>
      <div style={{ marginBottom: 24 }}>
        <Text style={{ color: 'var(--color-text-secondary)', display: 'block', marginBottom: 12 }}>
          配色主题
        </Text>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(5, 1fr)', gap: 8 }}>
          {themeList.map((theme) => {
            const isActive = selectedTheme === theme.id
            const lightColor = theme.colors.light['--color-primary']
            const darkColor = theme.colors.dark['--color-primary']
            const lightBg = theme.colors.light['--color-bg-base']
            const darkBg = theme.colors.dark['--color-bg-base']

            return (
              <div
                key={theme.id}
                onClick={() => setSelectedTheme(theme.id)}
                style={{
                  cursor: 'pointer',
                  borderRadius: 10,
                  overflow: 'hidden',
                  background: isActive
                    ? 'var(--color-bg-spotlight)'
                    : 'transparent',
                  border: `2px solid ${isActive ? 'var(--color-primary)' : 'var(--color-border-secondary)'}`,
                  transition: 'all 0.25s cubic-bezier(0.4, 0, 0.2, 1)',
                  transform: isActive ? 'translateY(-2px)' : 'none',
                  boxShadow: isActive
                    ? `0 4px 12px ${lightColor}30`
                    : '0 1px 3px rgba(0,0,0,0.08)',
                }}
                onMouseEnter={(e) => {
                  if (!isActive) {
                    e.currentTarget.style.transform = 'translateY(-3px)'
                    e.currentTarget.style.boxShadow = '0 4px 12px rgba(0,0,0,0.12)'
                  }
                }}
                onMouseLeave={(e) => {
                  if (!isActive) {
                    e.currentTarget.style.transform = 'translateY(0)'
                    e.currentTarget.style.boxShadow = '0 1px 3px rgba(0,0,0,0.08)'
                  }
                }}
              >
                {/* 主题预览缩略图 */}
                <div
                  style={{
                    position: 'relative',
                    height: 52,
                    display: 'flex',
                    overflow: 'hidden',
                    borderRadius: '8px 8px 0 0',
                  }}
                >
                  {/* 亮色模式预览 */}
                  <div
                    style={{
                      flex: 1,
                      background: lightBg,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      position: 'relative',
                    }}
                  >
                    <div
                      className="theme-color-block"
                      style={{
                        '--block-color': lightColor,
                        width: 18,
                        height: 18,
                        borderRadius: 5,
                        background: lightColor,
                        boxShadow: `0 0 10px ${lightColor}50`,
                      } as React.CSSProperties}
                    />
                    <div
                      style={{
                        position: 'absolute',
                        right: 5,
                        top: 5,
                        fontSize: 9,
                        color: theme.colors.light['--color-text-tertiary'],
                        opacity: 0.6,
                      }}
                    >
                      <SunOutlined />
                    </div>
                  </div>

                  {/* 分隔线 */}
                  <div style={{ width: 1, background: 'var(--color-border)' }} />

                  {/* 暗色模式预览 */}
                  <div
                    style={{
                      flex: 1,
                      background: darkBg,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      position: 'relative',
                    }}
                  >
                    <div
                      className="theme-color-block"
                      style={{
                        '--block-color': darkColor,
                        width: 18,
                        height: 18,
                        borderRadius: 5,
                        background: darkColor,
                        boxShadow: `0 0 10px ${darkColor}50`,
                      } as React.CSSProperties}
                    />
                    <div
                      style={{
                        position: 'absolute',
                        right: 5,
                        top: 5,
                        fontSize: 9,
                        color: theme.colors.dark['--color-text-tertiary'],
                        opacity: 0.6,
                      }}
                    >
                      <MoonOutlined />
                    </div>
                  </div>

                  {/* 激活状态覆盖层 */}
                  {isActive && (
                    <div
                      style={{
                        position: 'absolute',
                        inset: 0,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        background: `${lightColor}18`,
                        backdropFilter: 'blur(1px)',
                      }}
                    >
                      <CheckOutlined
                        style={{
                          color: lightColor,
                          fontSize: 22,
                          filter: 'drop-shadow(0 2px 6px rgba(0,0,0,0.4))',
                        }}
                      />
                    </div>
                  )}
                </div>

                {/* 主题名称 */}
                <div style={{ padding: '6px 4px', textAlign: 'center' }}>
                  <Text
                    style={{
                      fontSize: 11,
                      color: isActive ? 'var(--color-primary)' : 'var(--color-text-secondary)',
                      fontWeight: isActive ? 600 : 400,
                      display: 'block',
                      lineHeight: 1.3,
                    }}
                  >
                    {theme.name}
                  </Text>
                </div>
              </div>
            )
          })}
        </div>
        <Text type="secondary" style={{ fontSize: 12, marginTop: 10, display: 'block' }}>
          {(() => {
            const t = themeList.find(th => th.id === selectedTheme)
            return t?.description || ''
          })()}
        </Text>
      </div>

      <Divider style={{ margin: '16px 0', borderColor: 'var(--color-border)' }} />

      <div style={{ marginBottom: 24 }}>
        <Text style={{ color: 'var(--color-text-secondary)', display: 'block', marginBottom: 12 }}>
          明暗模式
        </Text>
        <Radio.Group
          value={appThemeMode}
          onChange={(e) => setAppThemeMode(e.target.value)}
          optionType="button"
          buttonStyle="solid"
        >
          <Radio.Button value="system">
            <DesktopOutlined /> 跟随系统
          </Radio.Button>
          <Radio.Button value="light">
            <SunOutlined /> 浅色
          </Radio.Button>
          <Radio.Button value="dark">
            <MoonOutlined /> 深色
          </Radio.Button>
        </Radio.Group>
      </div>

      <Divider style={{ margin: '16px 0', borderColor: 'var(--color-border)' }} />

      <div>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
          <Text style={{ color: 'var(--color-text-secondary)' }}>
            终端主题
          </Text>
          <Tooltip title="跟随应用主题时，终端颜色会自动匹配当前应用主题">
            <span style={{ fontSize: 12, color: 'var(--color-text-tertiary)', cursor: 'help' }}>
              什么是跟随模式？
            </span>
          </Tooltip>
        </div>

        {/* 跟随应用主题开关 */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '10px 12px',
            marginBottom: 12,
            background: terminalTheme === null ? 'var(--color-bg-spotlight)' : 'var(--color-bg-container)',
            border: `1px solid ${terminalTheme === null ? 'var(--color-primary)' : 'var(--color-border)'}`,
            borderRadius: 8,
            cursor: 'pointer',
            transition: 'all 0.2s ease',
          }}
          onClick={() => setTerminalTheme(null)}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <CheckCircleOutlined
              style={{
                color: terminalTheme === null ? 'var(--color-primary)' : 'var(--color-text-quaternary)',
                fontSize: 16,
              }}
            />
            <div>
              <Text style={{
                color: terminalTheme === null ? 'var(--color-primary)' : 'var(--color-text)',
                fontWeight: terminalTheme === null ? 600 : 400,
              }}>
                跟随应用主题
              </Text>
              <Text type="secondary" style={{ fontSize: 11, display: 'block', marginTop: 2 }}>
                终端颜色自动匹配当前应用主题
              </Text>
            </div>
          </div>
          {terminalTheme === null && (
            <Tag color="green" style={{ margin: 0 }}>当前</Tag>
          )}
        </div>

        <Text style={{ color: 'var(--color-text-secondary)', fontSize: 12, display: 'block', marginBottom: 8 }}>
          或选择固定主题
        </Text>

        {/* 终端主题网格选择 */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(5, 1fr)', gap: 8, marginBottom: 8 }}>
          {terminalThemesList.map((theme) => {
            const isActive = terminalTheme === theme.id
            const themeColors = theme.colors
            return (
              <div
                key={theme.id}
                onClick={() => setTerminalTheme(theme.id)}
                style={{
                  cursor: 'pointer',
                  borderRadius: 8,
                  padding: '8px 6px',
                  background: isActive
                    ? 'var(--color-bg-spotlight)'
                    : 'var(--color-bg-container)',
                  border: `2px solid ${isActive ? 'var(--color-primary)' : 'var(--color-border-secondary)'}`,
                  transition: 'all 0.2s ease',
                  textAlign: 'center',
                }}
                onMouseEnter={(e) => {
                  if (!isActive) {
                    e.currentTarget.style.transform = 'translateY(-2px)'
                    e.currentTarget.style.borderColor = 'var(--color-text-quaternary)'
                  }
                }}
                onMouseLeave={(e) => {
                  if (!isActive) {
                    e.currentTarget.style.transform = 'translateY(0)'
                    e.currentTarget.style.borderColor = 'var(--color-border-secondary)'
                  }
                }}
              >
                <div
                  style={{
                    width: 32,
                    height: 32,
                    borderRadius: 6,
                    margin: '0 auto 4px',
                    background: themeColors.background,
                    border: `1px solid ${themeColors.foreground}40`,
                    position: 'relative',
                    boxShadow: isActive
                      ? `0 2px 8px ${themeColors.foreground}40`
                      : '0 1px 3px rgba(0,0,0,0.15)',
                    transition: 'box-shadow 0.2s ease, transform 0.15s ease',
                  }}
                >
                  <div
                    style={{
                      position: 'absolute',
                      inset: 4,
                      borderRadius: 3,
                      background: `linear-gradient(135deg, ${themeColors.green} 0%, ${themeColors.blue} 100%)`,
                      opacity: 0.6,
                    }}
                  />
                  {isActive && (
                    <CheckOutlined
                      style={{
                        position: 'absolute',
                        top: '50%',
                        left: '50%',
                        transform: 'translate(-50%, -50%)',
                        color: '#fff',
                        fontSize: 14,
                        textShadow: '0 1px 3px rgba(0,0,0,0.6)',
                        zIndex: 1,
                      }}
                    />
                  )}
                </div>
                <Text
                  style={{
                    fontSize: 10,
                    color: isActive ? 'var(--color-primary)' : 'var(--color-text-secondary)',
                    fontWeight: isActive ? 600 : 400,
                    display: 'block',
                    lineHeight: 1.3,
                  }}
                >
                  {theme.name}
                </Text>
              </div>
            )
          })}
        </div>

        <Text type="secondary" style={{ fontSize: 12, display: 'block' }}>
          {terminalTheme
            ? terminalThemesList.find(t => t.id === terminalTheme)?.description || ''
            : '终端主题将跟随应用主题自动切换'
          }
        </Text>
      </div>
      </>
      )}
    </div>
  )

  const renderMcpSettings = () => {

    return (
      <div style={{ padding: '0 16px' }}>
        <div style={{ marginBottom: 16 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
            <Text style={{ color: 'var(--color-text)', fontWeight: 500 }}>
              <CloudServerOutlined style={{ marginRight: 8 }} />MCP 服务
            </Text>
            <Switch
              checked={mcpEnabled}
              loading={mcpLoading}
              onChange={handleMcpToggle}
            />
          </div>
          <Text type="secondary" style={{ fontSize: 12, display: 'block' }}>
            {mcpEnabled ? '服务运行中，AI 工具可通过 MCP 协议控制 SSH 连接' : '服务已停止'}
          </Text>
        </div>

        <Divider style={{ margin: '16px 0', borderColor: 'var(--color-border)' }} />

        {/* API Token 鉴权：MCP 自动读取，仅怀疑泄露时重置 */}
        <div style={{ marginBottom: 16 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <KeyOutlined style={{ color: 'var(--color-primary)' }} />
            <Text style={{ color: 'var(--color-text)', fontWeight: 500, whiteSpace: 'nowrap' }}>鉴权 Token</Text>
            <Text style={{
              fontFamily: 'monospace',
              fontSize: 12,
              color: 'var(--color-text-secondary)',
              flex: 1,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}>
              {mcpToken
                ? `${mcpToken.slice(0, 8)}${'•'.repeat(12)}${mcpToken.slice(-4)}`
                : '未生成'}
            </Text>
            <Tooltip title="重置鉴权 Token（怀疑泄露时使用）">
              <Button
                size="small"
                type="text"
                icon={<ReloadOutlined />}
                onClick={handleResetToken}
              />
            </Tooltip>
          </div>
          <Text type="secondary" style={{ fontSize: 12, display: 'block', marginTop: 4 }}>
            MCP 服务器自动从 <code style={{ fontSize: 11 }}>{mcpTokenFile}</code> 读取，无需手动配置
          </Text>
        </div>

        <Divider style={{ margin: '16px 0', borderColor: 'var(--color-border)' }} />

        <div>
          <Text style={{ color: 'var(--color-text)', fontWeight: 500, display: 'block', marginBottom: 4 }}>
            接入 AI 工具
          </Text>
          <Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 12 }}>
            MCP server 内置于 iTerminal 应用本身（Rust 原生实现，运行不依赖 Node.js）。复制安装指令发给任意 AI 工具，由它自己完成配置——各工具格式由其自行处理，无需手动适配
          </Text>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Button
              type="primary"
              icon={copiedKey === 'install-instruction' ? <CheckCircleOutlined /> : <CopyOutlined />}
              onClick={async () => {
                try {
                  const text = await invoke<string>('get_mcp_install_instruction')
                  await navigator.clipboard.writeText(text)
                  setCopiedKey('install-instruction')
                  setTimeout(() => setCopiedKey(null), 2000)
                  message.success('已复制，粘贴给任意 AI 工具即可让它自行完成安装')
                } catch (e) {
                  message.error(`生成安装指令失败: ${e}`)
                }
              }}
            >
              复制安装指令
            </Button>
            <Text type="secondary" style={{ fontSize: 12 }}>
              无需 Node.js；应用安装路径不变时注册一次即可
            </Text>
          </div>

          <Text type="secondary" style={{ fontSize: 12, display: 'block', marginTop: 8 }}>
            配置后重启 AI 工具生效。AI 工具调用工具时若 iTerminal 没打开，会在后台自动启动（需保持 MCP 服务开启）
          </Text>
        </div>

        <Divider style={{ margin: '16px 0', borderColor: 'var(--color-border)' }} />

        <div>
          <Text style={{ color: 'var(--color-text)', fontWeight: 500, display: 'block', marginBottom: 12 }}>
            可用工具 (37个)
          </Text>

          <div style={{ fontSize: 12, color: 'var(--color-text-secondary)' }}>
            <div style={{ marginBottom: 12 }}>
              <b style={{ color: 'var(--color-text)' }}>连接管理（8）</b>
              <div style={{ marginLeft: 12, marginTop: 4 }}>
                <div>• <code style={{ background: 'var(--color-bg-spotlight)', padding: '1px 4px', borderRadius: 3 }}>iter_status</code> — 检查 API 服务状态</div>
                <div>• <code style={{ background: 'var(--color-bg-spotlight)', padding: '1px 4px', borderRadius: 3 }}>iter_connect</code> — 创建 SSH 连接</div>
                <div>• <code style={{ background: 'var(--color-bg-spotlight)', padding: '1px 4px', borderRadius: 3 }}>iter_disconnect</code> — 断开连接</div>
                <div>• <code style={{ background: 'var(--color-bg-spotlight)', padding: '1px 4px', borderRadius: 3 }}>iter_test_connection</code> — 测试连接</div>
                <div>• <code style={{ background: 'var(--color-bg-spotlight)', padding: '1px 4px', borderRadius: 3 }}>iter_list_connections</code> — 列出活跃连接</div>
                <div>• <code style={{ background: 'var(--color-bg-spotlight)', padding: '1px 4px', borderRadius: 3 }}>iter_list_saved_connections</code> — 列出已保存连接</div>
                <div>• <code style={{ background: 'var(--color-bg-spotlight)', padding: '1px 4px', borderRadius: 3 }}>iter_quick_connect</code> — 用已保存连接快速连接</div>
                <div>• <code style={{ background: 'var(--color-bg-spotlight)', padding: '1px 4px', borderRadius: 3 }}>iter_save_connection</code> — 新建并保存连接</div>
              </div>
            </div>
            <div style={{ marginBottom: 12 }}>
              <b style={{ color: 'var(--color-text)' }}>命令执行（2）</b>
              <div style={{ marginLeft: 12, marginTop: 4 }}>
                <div>• <code style={{ background: 'var(--color-bg-spotlight)', padding: '1px 4px', borderRadius: 3 }}>iter_exec</code> — 在远程服务器执行命令</div>
                <div>• <code style={{ background: 'var(--color-bg-spotlight)', padding: '1px 4px', borderRadius: 3 }}>iter_batch_exec</code> — 多台服务器并发执行同一条命令</div>
              </div>
            </div>
            <div style={{ marginBottom: 12 }}>
              <b style={{ color: 'var(--color-text)' }}>系统监控（4）</b>
              <div style={{ marginLeft: 12, marginTop: 4 }}>
                <div>• <code style={{ background: 'var(--color-bg-spotlight)', padding: '1px 4px', borderRadius: 3 }}>iter_monitor</code> — CPU/内存/磁盘</div>
                <div>• <code style={{ background: 'var(--color-bg-spotlight)', padding: '1px 4px', borderRadius: 3 }}>iter_network_stats</code> — 网络流量统计</div>
                <div>• <code style={{ background: 'var(--color-bg-spotlight)', padding: '1px 4px', borderRadius: 3 }}>iter_list_processes</code> — 进程列表</div>
                <div>• <code style={{ background: 'var(--color-bg-spotlight)', padding: '1px 4px', borderRadius: 3 }}>iter_kill_process</code> — 杀进程</div>
              </div>
            </div>
            <div style={{ marginBottom: 12 }}>
              <b style={{ color: 'var(--color-text)' }}>文件系统（6）</b>
              <div style={{ marginLeft: 12, marginTop: 4 }}>
                <div>• <code style={{ background: 'var(--color-bg-spotlight)', padding: '1px 4px', borderRadius: 3 }}>iter_list_dir</code> — 列目录</div>
                <div>• <code style={{ background: 'var(--color-bg-spotlight)', padding: '1px 4px', borderRadius: 3 }}>iter_mkdir</code> — 创建目录</div>
                <div>• <code style={{ background: 'var(--color-bg-spotlight)', padding: '1px 4px', borderRadius: 3 }}>iter_rm</code> — 删除文件</div>
                <div>• <code style={{ background: 'var(--color-bg-spotlight)', padding: '1px 4px', borderRadius: 3 }}>iter_rename</code> — 重命名</div>
                <div>• <code style={{ background: 'var(--color-bg-spotlight)', padding: '1px 4px', borderRadius: 3 }}>iter_create_file</code> — 创建空文件</div>
                <div>• <code style={{ background: 'var(--color-bg-spotlight)', padding: '1px 4px', borderRadius: 3 }}>iter_delete_directory</code> — 删除目录（含内容）</div>
              </div>
            </div>
            <div style={{ marginBottom: 12 }}>
              <b style={{ color: 'var(--color-text)' }}>文件内容（2）</b>
              <div style={{ marginLeft: 12, marginTop: 4 }}>
                <div>• <code style={{ background: 'var(--color-bg-spotlight)', padding: '1px 4px', borderRadius: 3 }}>iter_read_file</code> — 读文件内容</div>
                <div>• <code style={{ background: 'var(--color-bg-spotlight)', padding: '1px 4px', borderRadius: 3 }}>iter_write_file</code> — 写文件内容</div>
              </div>
            </div>
            <div style={{ marginBottom: 12 }}>
              <b style={{ color: 'var(--color-text)' }}>传输（4）</b>
              <div style={{ marginLeft: 12, marginTop: 4 }}>
                <div>• <code style={{ background: 'var(--color-bg-spotlight)', padding: '1px 4px', borderRadius: 3 }}>iter_upload_file</code> — 上传文件</div>
                <div>• <code style={{ background: 'var(--color-bg-spotlight)', padding: '1px 4px', borderRadius: 3 }}>iter_download_file</code> — 下载文件</div>
                <div>• <code style={{ background: 'var(--color-bg-spotlight)', padding: '1px 4px', borderRadius: 3 }}>iter_upload_folder</code> — 上传整个目录</div>
                <div>• <code style={{ background: 'var(--color-bg-spotlight)', padding: '1px 4px', borderRadius: 3 }}>iter_transfer_status</code> — 查询传输进度</div>
              </div>
            </div>
            <div style={{ marginBottom: 12 }}>
              <b style={{ color: 'var(--color-text)' }}>压缩 / 搜索（3）</b>
              <div style={{ marginLeft: 12, marginTop: 4 }}>
                <div>• <code style={{ background: 'var(--color-bg-spotlight)', padding: '1px 4px', borderRadius: 3 }}>iter_compress</code> — 压缩文件/目录</div>
                <div>• <code style={{ background: 'var(--color-bg-spotlight)', padding: '1px 4px', borderRadius: 3 }}>iter_extract</code> — 解压归档</div>
                <div>• <code style={{ background: 'var(--color-bg-spotlight)', padding: '1px 4px', borderRadius: 3 }}>iter_search_files</code> — 搜索文件</div>
              </div>
            </div>
            <div style={{ marginBottom: 12 }}>
              <b style={{ color: 'var(--color-text)' }}>配置与诊断（5）</b>
              <div style={{ marginLeft: 12, marginTop: 4 }}>
                <div>• <code style={{ background: 'var(--color-bg-spotlight)', padding: '1px 4px', borderRadius: 3 }}>iter_preview_ssh_config</code> — 预览 ~/.ssh/config 可导入的 Host</div>
                <div>• <code style={{ background: 'var(--color-bg-spotlight)', padding: '1px 4px', borderRadius: 3 }}>iter_import_ssh_config</code> — 导入 ~/.ssh/config</div>
                <div>• <code style={{ background: 'var(--color-bg-spotlight)', padding: '1px 4px', borderRadius: 3 }}>iter_list_snippets</code> — 列出命令片段</div>
                <div>• <code style={{ background: 'var(--color-bg-spotlight)', padding: '1px 4px', borderRadius: 3 }}>iter_list_session_logs</code> — 列出会话日志</div>
                <div>• <code style={{ background: 'var(--color-bg-spotlight)', padding: '1px 4px', borderRadius: 3 }}>iter_read_session_log</code> — 读取会话日志末尾</div>
              </div>
            </div>
            <div style={{ marginBottom: 12 }}>
              <b style={{ color: 'var(--color-text)' }}>主机密钥（3）</b>
              <div style={{ marginLeft: 12, marginTop: 4 }}>
                <div>• <code style={{ background: 'var(--color-bg-spotlight)', padding: '1px 4px', borderRadius: 3 }}>iter_list_known_hosts</code> — 列出已信任的主机密钥</div>
                <div>• <code style={{ background: 'var(--color-bg-spotlight)', padding: '1px 4px', borderRadius: 3 }}>iter_forget_known_host</code> — 忘记主机密钥</div>
                <div>• <code style={{ background: 'var(--color-bg-spotlight)', padding: '1px 4px', borderRadius: 3 }}>iter_trust_host_key</code> — 直接信任主机密钥</div>
              </div>
            </div>
          </div>
        </div>
      </div>
    )
  }

  // ============ AI 助手设置 ============

  const handleSaveAi = useCallback(async () => {
    if (!aiBaseUrl.trim()) {
      message.error('请填写 Base URL')
      return
    }
    if (!aiModel.trim()) {
      message.error('请填写或选择模型')
      return
    }
    setAiSaving(true)
    try {
      // 输入框为空 → undefined → 后端保持原密钥不变
      const cfg = await saveAiConfig(aiBaseUrl.trim(), aiApiKey.trim() || undefined, aiModel.trim())
      setAiConfig(cfg)
      setAiApiKey('')
      message.success('AI 配置已保存')
    } catch (err) {
      message.error(`保存失败: ${err}`)
    } finally {
      setAiSaving(false)
    }
  }, [aiBaseUrl, aiApiKey, aiModel, message])

  const handleFetchModels = useCallback(async () => {
    if (!aiBaseUrl.trim()) {
      message.error('请先填写 Base URL')
      return
    }
    setAiFetchingModels(true)
    try {
      // 优先用输入框里的密钥，空则后端回退到已存的
      const models = await listAiModels(aiBaseUrl.trim(), aiApiKey.trim() || undefined)
      setAiModels(models)
      if (models.length === 0) {
        message.warning('该服务未返回任何模型')
      } else {
        message.success(`拉取到 ${models.length} 个模型`)
        // 若当前模型不在列表里，自动选第一个
        if (!aiModel || !models.includes(aiModel)) {
          setAiModel(models[0])
        }
      }
    } catch (err) {
      message.error(`拉取模型失败: ${err}`)
    } finally {
      setAiFetchingModels(false)
    }
  }, [aiBaseUrl, aiApiKey, aiModel, message])

  const handleTestAi = useCallback(async () => {
    if (!aiBaseUrl.trim()) {
      message.error('请先填写 Base URL')
      return
    }
    if (!aiModel.trim()) {
      message.error('请先填写或选择模型')
      return
    }
    setAiTesting(true)
    try {
      const result = await testAiConnection(aiBaseUrl.trim(), aiApiKey.trim() || undefined, aiModel.trim())
      message.success(result)
    } catch (err) {
      message.error(`连接失败: ${err}`)
    } finally {
      setAiTesting(false)
    }
  }, [aiBaseUrl, aiApiKey, aiModel, message])

  const renderAiSettings = () => {
    // 未激活 Pro：提示升级
    if (!aiFeatureAvailable) {
      return (
        <div style={{ padding: '0 16px' }}>
          <div style={{
            padding: 24,
            textAlign: 'center',
            border: '1px dashed var(--color-border)',
            borderRadius: 8,
          }}>
            <RobotOutlined style={{ fontSize: 40, color: 'var(--color-text-tertiary)' }} />
            <div style={{ marginTop: 12, marginBottom: 8 }}>
              <Text strong style={{ fontSize: 16 }}>AI 助手是专业版功能</Text>
            </div>
            <Text type="secondary" style={{ display: 'block', marginBottom: 16 }}>
              激活 Pro License 后，可在终端里右键分析报错、自然语言转命令。
              <br />
              兼容 OpenAI / DeepSeek / Ollama / LM Studio 等所有 OpenAI API 格式的服务。
            </Text>
            <Button
              type="primary"
              icon={<CrownOutlined />}
              onClick={() => setActiveCategory('license')}
            >
              去激活
            </Button>
          </div>
        </div>
      )
    }

    return (
      <div style={{ padding: '0 16px' }}>
        <div style={{ marginBottom: 20 }}>
          <Text strong style={{ fontSize: 16, color: 'var(--color-text)' }}>
            <RobotOutlined style={{ marginRight: 8, color: 'var(--color-primary)' }} />
            AI 助手配置
          </Text>
          <Text type="secondary" style={{ display: 'block', marginTop: 6, fontSize: 12, lineHeight: 1.6 }}>
            采用通用 OpenAI 兼容协议，填 Base URL + API Key 即可。
            支持 DeepSeek、OpenAI、Ollama、LM Studio、阿里百炼、智谱等。
          </Text>
        </div>

        {/* 快捷预设 */}
        <div style={{ marginBottom: 16 }}>
          <Text type="secondary" style={{ fontSize: 12 }}>快捷预设</Text>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 6 }}>
            {AI_BASE_URL_PRESETS.map(p => (
              <Tooltip key={p.name} title={p.hint}>
                <Tag
                  style={{ cursor: 'pointer', margin: 0 }}
                  color={aiBaseUrl === p.url ? 'blue' : undefined}
                  onClick={() => setAiBaseUrl(p.url)}
                >
                  {p.name}
                </Tag>
              </Tooltip>
            ))}
          </div>
        </div>

        {/* Base URL */}
        <div style={{ marginBottom: 16 }}>
          <Text style={{ display: 'block', marginBottom: 6 }}>
            Base URL <Text type="secondary" style={{ fontSize: 12 }}>（自动补 /v1）</Text>
          </Text>
          <Input
            value={aiBaseUrl}
            onChange={e => setAiBaseUrl(e.target.value)}
            placeholder="https://api.deepseek.com  或  http://localhost:11434"
            spellCheck={false}
          />
        </div>

        {/* API Key */}
        <div style={{ marginBottom: 16 }}>
          <Text style={{ display: 'block', marginBottom: 6 }}>
            API Key <Text type="secondary" style={{ fontSize: 12 }}>（本地推理可留空）</Text>
          </Text>
          <Input.Password
            value={aiApiKey}
            onChange={e => setAiApiKey(e.target.value)}
            placeholder={aiConfig?.hasApiKey ? '••••已配置，留空表示不修改' : 'sk-...'}
            spellCheck={false}
          />
        </div>

        {/* 模型 */}
        <div style={{ marginBottom: 16 }}>
          <Text style={{ display: 'block', marginBottom: 6 }}>模型</Text>
          <div style={{ display: 'flex', gap: 8 }}>
            <Select
              showSearch
              style={{ flex: 1 }}
              value={aiModel || undefined}
              onChange={v => setAiModel(v)}
              placeholder={aiModels.length ? '选择或搜索模型' : '点"拉取模型"获取列表，或直接手填'}
              options={aiModels.map(m => ({ label: m, value: m }))}
              notFoundContent={null}
              allowClear
            />
            {/* Select 未列出手填项时，用户也能直接输入：用 mode 的 tags 太激进，
                所以提供一个普通 Input 作为后备——但为了紧凑，这里允许在 Select 框搜索不到时回填 */}
            <Button
              icon={<CloudDownloadOutlined />}
              loading={aiFetchingModels}
              onClick={handleFetchModels}
            >
              拉取模型
            </Button>
          </div>
          {aiModels.length === 0 && (
            <Input
              style={{ marginTop: 8 }}
              size="small"
              value={aiModel}
              onChange={e => setAiModel(e.target.value)}
              placeholder="也可在此手填模型名，如 deepseek-chat / llama3"
              spellCheck={false}
            />
          )}
        </div>

        {/* 操作按钮 */}
        <div style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
          <Button type="primary" loading={aiSaving} onClick={handleSaveAi}>
            保存配置
          </Button>
          <Button loading={aiTesting} onClick={handleTestAi}>
            测试连接
          </Button>
        </div>

        <Divider style={{ margin: '8px 0' }} />

        <div style={{ fontSize: 12, color: 'var(--color-text-tertiary)', lineHeight: 1.7 }}>
          <div>💡 用法：终端里选中报错文本 → 右键「AI 分析选中内容」，或在工具栏打开 AI 助手。</div>
          <div>🔒 API Key 经 AES-GCM 加密后存在本地数据库，不会上传。</div>
        </div>
      </div>
    )
  }

  const renderLicenseSettings = () => {
    // 标注为字符串，避免 TS 基于后续 === 'Enterprise' 判断做控制流收窄
    const currentType: string = licenseInfo?.license_type ?? 'Free'
    const isPaid = currentType !== 'Free'
    const isEnterprise = currentType === 'Enterprise'
    
    const licenseTypeLabels: Record<string, string> = {
      Free: '免费版',
      Pro: '专业版',
      Enterprise: '企业版',
    }

    const licenseFeatures = {
      Free: ['SSH 连接管理', 'SFTP 文件传输', '系统监控', 'Docker 管理', '最多 3 个连接'],
      Pro: ['无限连接', 'AI 对话助手', '命令片段库', '端口转发', '配置云同步', '终端主题', '优先支持'],
      Enterprise: ['所有功能', '审计日志', '团队协作', '专属客服', '定制开发'],
    }

    const handleActivate = async () => {
      if (!licenseKey.trim()) {
        message.error('请输入 License Key')
        return
      }
      const success = await verifyLicense(licenseKey.trim())
      if (success) {
        message.success('激活成功！')
        setLicenseKey('')
      }
    }

    return (
      <div style={{ padding: '0 16px' }}>
        <div style={{ marginBottom: 24 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 16 }}>
            <CrownOutlined style={{ fontSize: 24, color: isPaid ? 'var(--color-warning)' : 'var(--color-text-tertiary)' }} />
            <div>
              <Text strong style={{ fontSize: 18, color: 'var(--color-text)' }}>
                {licenseTypeLabels[currentType]}
              </Text>
              {isPaid && licenseInfo?.expires_at && (
                <Text type="secondary" style={{ display: 'block', fontSize: 12 }}>
                  到期时间：{licenseInfo.expires_at}
                </Text>
              )}
            </div>
          </div>
          
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            {licenseFeatures[currentType as 'Free' | 'Pro' | 'Enterprise'].map(feature => (
              <Tag key={feature} style={{ margin: 0 }}>
                <CheckCircleOutlined style={{ color: 'var(--color-success)', marginRight: 4 }} />
                {feature}
              </Tag>
            ))}
          </div>
        </div>

        {!isEnterprise && (
          <>
            <Divider style={{ margin: '16px 0', borderColor: 'var(--color-border)' }} />

            <div style={{ marginBottom: 24 }}>
              <Text strong style={{ color: 'var(--color-text)', display: 'block', marginBottom: 12 }}>
                升级到付费版
              </Text>
              
              <div style={{ display: 'flex', gap: 16, marginBottom: 16 }}>
                <div
                  style={{
                    flex: 1,
                    padding: 16,
                    border: `1px solid ${currentType === 'Pro' ? 'var(--color-primary)' : 'var(--color-border)'}`,
                    borderRadius: 8,
                    background: currentType === 'Pro' ? 'color-mix(in srgb, var(--color-primary) 5%, transparent)' : 'var(--color-bg-container)',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
                    <CrownOutlined style={{ color: 'var(--color-primary)' }} />
                    <Text strong style={{ color: 'var(--color-text)' }}>专业版</Text>
                  </div>
                  <div style={{ fontSize: 13, color: 'var(--color-text-secondary)', marginBottom: 8, lineHeight: 1.6 }}>
                    无限连接 · AI 日志分析 · 命令片段库<br />
                    端口转发 · 配置云同步
                  </div>
                  <div style={{ fontSize: 24, fontWeight: 'bold', color: 'var(--color-text)', marginBottom: 8 }}>
                    ¥99<span style={{ fontSize: 14, color: 'var(--color-text-tertiary)' }}>/年</span>
                  </div>
                  <Button
                    type="primary"
                    block
                    style={{ background: 'var(--color-primary)', borderColor: 'var(--color-primary)' }}
                    onClick={() => open('https://iterminal.app/buy?plan=pro').catch(() => {})}
                  >
                    立即购买
                  </Button>
                </div>

                <div
                  style={{
                    flex: 1,
                    padding: 16,
                    border: `1px solid ${currentType === 'Enterprise' ? 'var(--color-warning)' : 'var(--color-border)'}`,
                    borderRadius: 8,
                    background: currentType === 'Enterprise' ? 'color-mix(in srgb, var(--color-warning) 5%, transparent)' : 'var(--color-bg-container)',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
                    <CrownOutlined style={{ color: 'var(--color-warning)' }} />
                    <Text strong style={{ color: 'var(--color-text)' }}>企业版</Text>
                  </div>
                  <div style={{ fontSize: 13, color: 'var(--color-text-secondary)', marginBottom: 8, lineHeight: 1.6 }}>
                    全部 Pro 功能<br />
                    审计日志 · 团队协作 · 专属支持
                  </div>
                  <div style={{ fontSize: 24, fontWeight: 'bold', color: 'var(--color-text)', marginBottom: 8 }}>
                    定制<span style={{ fontSize: 14, color: 'var(--color-text-tertiary)' }}> / 联系销售</span>
                  </div>
                  <Button
                    block
                    style={{ borderColor: 'var(--color-warning)', color: 'var(--color-warning)' }}
                    onClick={() => open('https://iterminal.app/buy?plan=enterprise').catch(() => {})}
                  >
                    联系销售
                  </Button>
                </div>
              </div>
            </div>

            <Divider style={{ margin: '16px 0', borderColor: 'var(--color-border)' }} />

            <div>
              <Text strong style={{ color: 'var(--color-text)', display: 'block', marginBottom: 12 }}>
                激活 License
              </Text>
              
              <Space.Compact style={{ width: '100%', marginBottom: 8 }}>
                <Input 
                  placeholder="输入 License Key，如: IT-1-PERSONAL-XXXXXXXX-XXXX"
                  value={licenseKey}
                  onChange={e => setLicenseKey(e.target.value)}
                  onPressEnter={handleActivate}
                  allowClear
                />
                <Button 
                  type="primary" 
                  onClick={handleActivate}
                  loading={licenseLoading}
                >
                  激活
                </Button>
              </Space.Compact>
              
              <Text type="secondary" style={{ fontSize: 12 }}>
                购买后 License Key 将发送到您的邮箱
              </Text>
            </div>
          </>
        )}
      </div>
    )
  }

  const renderShortcutsSettings = () => {
    const shortcuts: { key: keyof ShortcutSettings; label: string; description: string }[] = [
      { key: 'clearScreen', label: '清屏', description: '清除终端内容' },
      { key: 'search', label: '搜索', description: '在终端中搜索文本' },
      { key: 'copy', label: '复制', description: '复制选中内容' },
      { key: 'paste', label: '粘贴', description: '粘贴剪贴板内容' },
      { key: 'newSession', label: '新建会话', description: '创建新的终端会话' },
      { key: 'closeSession', label: '关闭会话', description: '关闭当前会话' },
      { key: 'splitHorizontal', label: '水平分屏', description: '水平方向分割终端' },
      { key: 'splitVertical', label: '垂直分屏', description: '垂直方向分割终端' },
      { key: 'fullscreen', label: '全屏', description: '切换全屏模式' },
      { key: 'nextSession', label: '下一会话', description: '切换到下一个会话' },
      { key: 'prevSession', label: '上一会话', description: '切换到上一个会话' },
      { key: 'nextSuggestion', label: '下一条建议', description: '切换到下一条命令建议' },
      { key: 'prevSuggestion', label: '上一条建议', description: '切换到上一条命令建议' },
      { key: 'showHistory', label: '历史命令', description: '显示历史命令列表' },
      { key: 'shortcutHelp', label: '快捷键帮助', description: '显示快捷键列表' },
    ]

    return (
      <div style={{ padding: '0 16px' }}>
        <div style={{ marginBottom: 16 }}>
          <Text strong style={{ color: 'var(--color-text)', display: 'block', marginBottom: 8 }}>
            终端快捷键
          </Text>
          <Text type="secondary" style={{ fontSize: 13 }}>
            点击快捷键输入框，按下组合键后按 Enter 确认。按 Delete 清空，Esc 取消。
          </Text>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {shortcuts.map(({ key, label, description }) => (
            <div key={key} style={{ 
              display: 'flex', 
              alignItems: 'center', 
              justifyContent: 'space-between',
              padding: '8px 12px',
              background: 'var(--color-bg-container)',
              borderRadius: 6,
            }}>
              <div>
                <Text style={{ color: 'var(--color-text)', fontWeight: 500 }}>{label}</Text>
                <Text type="secondary" style={{ display: 'block', fontSize: 12 }}>{description}</Text>
              </div>
              {editingShortcutKey === key ? (
                <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 2, minWidth: 140 }}>
                  <div
                    style={{ 
                      width: '100%',
                      height: 32,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      background: 'var(--color-bg-elevated)',
                      border: '2px solid var(--color-primary)',
                      borderRadius: 6,
                      fontFamily: 'monospace',
                      color: tempShortcutKey ? 'var(--color-text)' : 'var(--color-text-tertiary)',
                      fontSize: 13,
                      padding: '0 8px',
                    }}
                  >
                    {tempShortcutKey ? formatShortcutForDisplay(tempShortcutKey) : '按下组合键...'}
                  </div>
                  <Text type="secondary" style={{ fontSize: 11 }}>
                    {tempShortcutKey ? 'Enter 确认 / Esc 取消' : 'Delete 清空 / Esc 取消'}
                  </Text>
                </div>
              ) : (
                <Tooltip title="点击修改，Delete 清空">
                  <Button
                    style={{ minWidth: 140, fontFamily: 'monospace' }}
                    onClick={() => {
                      setEditingShortcutKey(key)
                      setTempShortcutKey('')
                    }}
                  >
                    {shortcutSettings[key] ? formatShortcutForDisplay(shortcutSettings[key]) : <span style={{ color: 'var(--color-text-tertiary)' }}>未设置</span>}
                  </Button>
                </Tooltip>
              )}
            </div>
          ))}
        </div>

        <Divider style={{ margin: '24px 0', borderColor: 'var(--color-border)' }} />

        <Button 
          onClick={() => {
            resetShortcutSettings()
            message.success('已恢复默认快捷键')
          }}
        >
          恢复默认设置
        </Button>
      </div>
    )
  }

  const renderContent = () => {
    switch (activeCategory) {
      case 'appearance':
        return renderAppearanceSettings()
      case 'terminal':
        return renderTerminalSettings()
      case 'security':
        return <KnownHostsSettings />
      case 'sync':
        return <SyncSettings />
      case 'mcp':
        return renderMcpSettings()
      case 'ai':
        return renderAiSettings()
      case 'license':
        return renderLicenseSettings()
      case 'shortcuts':
        return renderShortcutsSettings()
      case 'about':
        return <AboutSettings appVersion={appVersion} />
      default:
        return (
          <div style={{ padding: '0 16px', textAlign: 'center', color: 'var(--color-text-tertiary)', marginTop: 40 }}>
            该功能正在开发中...
          </div>
        )
    }
  }

  return (
    <Modal
      className="settings-modal"
      title={null}
      open={visible}
      onCancel={onClose}
      footer={null}
      width={760}
      styles={{
        body: { padding: 0 },
      }}
    >
      <div className="settings-modal-shell">
        <div className="settings-modal-sidebar">
          <div className="settings-modal-title">系统设置</div>
          <Menu
            mode="vertical"
            selectedKeys={[activeCategory]}
            onClick={(e) => handleCategoryChange(e.key as SettingCategory)}
            className="settings-menu"
            style={{
              background: 'transparent',
              border: 'none',
              color: 'var(--color-text)',
              paddingInline: 6,
            }}
            items={SETTING_CATEGORIES.map(item => ({
              key: item.key,
              icon: <span style={{ display: 'inline-flex' }}>{item.icon}</span>,
              label: item.key === 'about' && hasUpdate ? (
                <Badge dot offset={[6, 2]} color="var(--color-primary)">
                  <span>{item.label}</span>
                </Badge>
              ) : item.label,
              style: { paddingInline: 12, marginInline: 0, borderRadius: 8 },
            }))}
          />
        </div>
        <div className="settings-modal-card">
          {renderContent()}
        </div>
      </div>
    </Modal>
  )
}