import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { App, Button, Divider, Progress, Spin, Switch, Tag, Typography } from 'antd'
import {
  BugOutlined,
  CheckCircleOutlined,
  CloudDownloadOutlined,
  CopyOutlined,
  ExportOutlined,
  GithubOutlined,
  ReloadOutlined,
  RocketOutlined,
} from '@ant-design/icons'
import { invoke } from '@tauri-apps/api/core'
import { open } from '@tauri-apps/plugin-shell'
import { writeText } from '@tauri-apps/plugin-clipboard-manager'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { useUpdateStore, type ReleaseNote, type ReleaseNotesPage } from '../stores/updateStore'
import appIcon from '../../src-tauri/icons/128x128@2x.png'
import bundledFontLicense from '../assets/fonts/OFL.txt?raw'

const { Text } = Typography

interface AboutSettingsProps {
  appVersion: string
}

// 更新记录里的链接交给系统浏览器打开，不让 webview 自己跳走
function MarkdownLink({ href, children }: { href?: string; children?: ReactNode }) {
  return (
    <a
      href={href}
      onClick={e => {
        e.preventDefault()
        if (href && /^https?:\/\//i.test(href)) void open(href)
      }}
    >
      {children}
    </a>
  )
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function formatDate(iso: string): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10)
  return d.toISOString().slice(0, 10)
}

export default function AboutSettings({ appVersion }: AboutSettingsProps) {
  const { message } = App.useApp()
  const status = useUpdateStore(s => s.status)
  const updateInfo = useUpdateStore(s => s.updateInfo)
  const progress = useUpdateStore(s => s.progress)
  const autoDownload = useUpdateStore(s => s.autoDownload)
  const error = useUpdateStore(s => s.error)
  const setAutoDownload = useUpdateStore(s => s.setAutoDownload)
  const checkUpdates = useUpdateStore(s => s.checkUpdates)
  const installNow = useUpdateStore(s => s.installNow)

  const [releases, setReleases] = useState<ReleaseNote[]>([])
  const [page, setPage] = useState(0)
  const [hasMore, setHasMore] = useState(false)
  const [loadingNotes, setLoadingNotes] = useState(false)
  const [notesError, setNotesError] = useState<string | null>(null)
  const [expandedTags, setExpandedTags] = useState<Record<string, boolean>>({})
  const [diagCopying, setDiagCopying] = useState(false)

  const handleCopyDiagnostics = async () => {
    setDiagCopying(true)
    try {
      const raw = await invoke<string>('collect_diagnostics')
      // 后端在数据库未初始化等情况下会返回 {"error": "..."}：不能当成功复制给用户
      let parsed: { error?: string } | null = null
      try { parsed = JSON.parse(raw) as { error?: string } } catch { /* 非 JSON 时原样复制 */ }
      if (parsed && typeof parsed.error === 'string' && parsed.error) {
        throw new Error(parsed.error)
      }
      await writeText(raw)
      message.success('诊断信息已复制到剪贴板（不含密码与令牌）')
    } catch (err) {
      message.error(`复制诊断信息失败: ${err}`)
    } finally {
      setDiagCopying(false)
    }
  }

  const loadReleaseNotes = useCallback(async (nextPage: number, append: boolean) => {
    setLoadingNotes(true)
    setNotesError(null)
    try {
      const res = await invoke<ReleaseNotesPage>('get_release_notes', {
        page: nextPage,
        perPage: 5,
      })
      setReleases(prev => (append ? [...prev, ...res.items] : res.items))
      setPage(res.page)
      setHasMore(res.has_more)
    } catch (err) {
      setNotesError(String(err))
    } finally {
      setLoadingNotes(false)
    }
  }, [])

  useEffect(() => {
    void loadReleaseNotes(1, false)
  }, [loadReleaseNotes])

  const hasUpdate = Boolean(updateInfo?.has_update)
  const isChecking = status === 'checking'
  const isDownloading = status === 'downloading'
  const isReady = status === 'ready'
  const isInstalling = status === 'installing'

  const toggleExpand = (tag: string) => {
    setExpandedTags(prev => ({ ...prev, [tag]: !prev[tag] }))
  }

  return (
    <div style={{ padding: '0 16px' }}>
      {/* 头部版本信息 */}
      <div style={{ textAlign: 'center', marginBottom: 20 }}>
        <img
          src={appIcon}
          alt="iTerminal"
          width={64}
          height={64}
          draggable={false}
          style={{
            display: 'block',
            margin: '0 auto 10px',
            borderRadius: 14,
            boxShadow: '0 4px 14px rgba(0, 0, 0, 0.14)',
          }}
        />
        <Text strong style={{ fontSize: 20, color: 'var(--color-text)' }}>iTerminal</Text>
        <div style={{ marginTop: 6, display: 'flex', justifyContent: 'center', alignItems: 'center', gap: 8 }}>
          <Text type="secondary">v{appVersion || '...'}</Text>
          {hasUpdate && updateInfo && (
            <Tag color={isReady || isInstalling ? 'success' : 'processing'} style={{ margin: 0 }}>
              {isInstalling
                ? `正在更新到 v${updateInfo.latest_version}`
                : isReady
                  ? `v${updateInfo.latest_version} 已下载`
                  : `新版本 v${updateInfo.latest_version}`}
            </Tag>
          )}
          {status === 'up-to-date' && (
            <Tag icon={<CheckCircleOutlined />} color="success" style={{ margin: 0 }}>
              已是最新
            </Tag>
          )}
        </div>
      </div>

      {/* 在线更新卡片 */}
      <div
        style={{
          padding: 14,
          borderRadius: 8,
          background: 'var(--color-bg-container)',
          border: '1px solid var(--color-border)',
          marginBottom: 16,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
          <div>
            <Text strong style={{ color: 'var(--color-text)' }}>软件更新</Text>
            <Text type="secondary" style={{ display: 'block', fontSize: 12, marginTop: 2 }}>
              {isInstalling && updateInfo
                ? `正在安装 v${updateInfo.latest_version}，应用马上重启`
                : isReady && updateInfo
                  ? `v${updateInfo.latest_version} 已下载完成。点「立即更新」马上安装并重启，不点的话下次启动自动更新`
                  : hasUpdate && updateInfo
                    ? `发现新版本 v${updateInfo.latest_version}（发布于 ${formatDate(updateInfo.published_at)}）`
                    : status === 'up-to-date'
                      ? '当前已是最新版本'
                      : status === 'unsupported'
                        ? '开发构建不支持在线更新'
                        : '从 GitHub Releases 检查新版本'}
            </Text>
          </div>

          <div style={{ display: 'flex', gap: 8 }}>
            <Button
              size="small"
              icon={<ReloadOutlined />}
              loading={isChecking}
              disabled={isDownloading || isInstalling}
              onClick={() => void checkUpdates({ silent: false })}
            >
              检查更新
            </Button>

            {/* 一个按钮走完：还没下载就先下载，然后安装并重启 */}
            {hasUpdate && (
              <Button
                size="small"
                type="primary"
                icon={isInstalling ? <RocketOutlined /> : <CloudDownloadOutlined />}
                loading={isDownloading || isInstalling}
                disabled={isChecking}
                onClick={() => void installNow()}
              >
                {isInstalling ? '正在安装...' : isDownloading ? `下载中 ${progress?.percent ?? 0}%` : '立即更新'}
              </Button>
            )}
          </div>
        </div>

        {/* 下载进度条 */}
        {isDownloading && progress && (
          <div style={{ marginTop: 12 }}>
            <Progress percent={progress.percent} size="small" status="active" />
            <Text type="secondary" style={{ fontSize: 12 }}>
              正在下载 v{progress.version}：{formatBytes(progress.downloaded)}
              {progress.total > 0 ? ` / ${formatBytes(progress.total)}` : ''}
            </Text>
          </div>
        )}

        {/* 错误提示 */}
        {status === 'error' && error && (
          <div style={{ marginTop: 8 }}>
            <Text type="danger" style={{ fontSize: 12 }}>{error}</Text>
          </div>
        )}

        {/* 自动下载开关（即时生效） */}
        <Divider style={{ margin: '12px 0', borderColor: 'var(--color-border)' }} />
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
          <div>
            <Text style={{ fontSize: 13, color: 'var(--color-text)' }}>自动下载更新</Text>
            <Text type="secondary" style={{ display: 'block', fontSize: 12 }}>
              发现新版本时后台静默下载，下次启动自动安装（也可随时点「立即更新」马上装）
            </Text>
          </div>
          <Switch checked={autoDownload} onChange={setAutoDownload} />
        </div>
      </div>

      {/* 版本更新记录 */}
      <div style={{ marginBottom: 16 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
          <Text strong style={{ color: 'var(--color-text)' }}>版本更新记录</Text>
          <Button
            type="link"
            size="small"
            icon={<ExportOutlined />}
            style={{ padding: 0, height: 'auto', fontSize: 12 }}
            onClick={() => void open('https://github.com/iTophua/iterminal/releases')}
          >
            在 GitHub 查看全部
          </Button>
        </div>

        {notesError && releases.length === 0 && (
          <div style={{ padding: 12, borderRadius: 6, background: 'var(--color-bg-container)' }}>
            <Text type="secondary" style={{ fontSize: 12 }}>
              加载更新记录失败：{notesError}
            </Text>
            <div>
              <Button
                type="link"
                size="small"
                style={{ padding: 0, marginTop: 4 }}
                onClick={() => void loadReleaseNotes(1, false)}
              >
                重试
              </Button>
            </div>
          </div>
        )}

        {loadingNotes && releases.length === 0 ? (
          <div style={{ textAlign: 'center', padding: '16px 0' }}>
            <Spin size="small" />
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {releases.map(item => {
              const isCurrent = item.version === appVersion
              const body = item.body.trim()
              const isLong = body.length > 180 || body.split('\n').length > 4
              const expanded = Boolean(expandedTags[item.tag_name])
              const collapsed = isLong && !expanded

              return (
                <div
                  key={item.tag_name}
                  style={{
                    padding: '10px 12px',
                    borderRadius: 6,
                    background: 'var(--color-bg-container)',
                    border: '1px solid var(--color-border)',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <Text strong style={{ fontSize: 13, color: 'var(--color-text)' }}>
                        {item.tag_name}
                      </Text>
                      {isCurrent && <Tag color="blue" style={{ margin: 0, fontSize: 11 }}>当前版本</Tag>}
                      {item.is_prerelease && <Tag color="orange" style={{ margin: 0, fontSize: 11 }}>预发布</Tag>}
                    </div>
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      {formatDate(item.published_at)}
                    </Text>
                  </div>
                  {/* 正文是 Release 的 Markdown。收起时限高渐隐，不去截断文本：截断会把 Markdown 语法切坏 */}
                  <div className="release-notes" style={collapsed ? { maxHeight: 124 } : undefined}>
                    {body ? (
                      <ReactMarkdown remarkPlugins={[remarkGfm]} components={{ a: MarkdownLink }}>
                        {body}
                      </ReactMarkdown>
                    ) : (
                      '暂无更新说明'
                    )}
                    {collapsed && <div className="release-notes-fade" />}
                  </div>
                  {isLong && (
                    <Button
                      type="link"
                      size="small"
                      style={{ padding: 0, height: 'auto', fontSize: 12, marginTop: 4 }}
                      onClick={() => toggleExpand(item.tag_name)}
                    >
                      {expanded ? '收起' : '展开全部'}
                    </Button>
                  )}
                </div>
              )
            })}

            {hasMore && (
              <div style={{ textAlign: 'center', marginTop: 4 }}>
                <Button
                  size="small"
                  loading={loadingNotes}
                  onClick={() => void loadReleaseNotes(page + 1, true)}
                >
                  查看更多
                </Button>
              </div>
            )}
          </div>
        )}
      </div>

      <Divider style={{ margin: '16px 0', borderColor: 'var(--color-border)' }} />

      <div style={{ marginBottom: 12 }}>
        <Text style={{ color: 'var(--color-text-secondary)', display: 'block', fontSize: 13 }}>
          一款现代化的 SSH 连接管理工具，支持多会话终端、文件管理、系统监控。
        </Text>
        <Text type="secondary" style={{ fontSize: 12, display: 'block', marginTop: 6 }}>
          技术栈：Tauri 2 + React 19 + TypeScript + Rust + russh · MIT License
        </Text>
        {/* 自带字体随安装包分发，OFL 要求许可证全文跟着一起发，所以全文放在这里 */}
        <details className="about-license">
          <summary>内置字体 Maple Mono · SIL Open Font License 1.1</summary>
          <pre>{bundledFontLicense}</pre>
        </details>
      </div>

      <div style={{ display: 'flex', gap: 16, alignItems: 'center', flexWrap: 'wrap' }}>
        <a
          href="https://github.com/iTophua/iterminal"
          target="_blank"
          rel="noopener noreferrer"
          onClick={e => { e.preventDefault(); void open('https://github.com/iTophua/iterminal') }}
          style={{ color: 'var(--color-primary)', fontSize: 13, display: 'inline-flex', alignItems: 'center', gap: 4 }}
        >
          <GithubOutlined /> GitHub 仓库
        </a>
        <a
          href="https://github.com/iTophua/iterminal/issues"
          target="_blank"
          rel="noopener noreferrer"
          onClick={e => { e.preventDefault(); void open('https://github.com/iTophua/iterminal/issues') }}
          style={{ color: 'var(--color-primary)', fontSize: 13, display: 'inline-flex', alignItems: 'center', gap: 4 }}
        >
          <BugOutlined /> 问题反馈
        </a>
        <Button
          size="small"
          icon={<CopyOutlined />}
          loading={diagCopying}
          onClick={() => void handleCopyDiagnostics()}
          title="复制运行环境、版本与数据统计（不含任何密码、密钥、令牌）"
        >
          复制诊断信息
        </Button>
      </div>
    </div>
  )
}
