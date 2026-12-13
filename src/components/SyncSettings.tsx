import { useEffect, useState } from 'react'
import { App, Button, Divider, Input, Segmented, Typography } from 'antd'
import {
  CloudDownloadOutlined,
  CloudSyncOutlined,
  CloudUploadOutlined,
  FolderOpenOutlined,
  GithubOutlined,
  LinkOutlined,
} from '@ant-design/icons'
import { invoke } from '@tauri-apps/api/core'
import { open as openDialog } from '@tauri-apps/plugin-dialog'
import { open as openUrl } from '@tauri-apps/plugin-shell'

const { Text } = Typography

type SyncProvider = 'folder' | 'gist' | 'webdav'

interface SyncConfigView {
  provider: SyncProvider
  folder_path: string
  gist_id: string
  has_gist_token: boolean
  url: string
  username: string
  has_password: boolean
  has_passphrase: boolean
  last_sync_at: string | null
}

export default function SyncSettings() {
  const { message, modal } = App.useApp()
  const [provider, setProvider] = useState<SyncProvider>('folder')
  const [folderPath, setFolderPath] = useState('')
  const [gistToken, setGistToken] = useState('')
  const [gistId, setGistId] = useState('')
  const [hasGistToken, setHasGistToken] = useState(false)

  const [url, setUrl] = useState('')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [passphrase, setPassphrase] = useState('')
  const [hasPassword, setHasPassword] = useState(false)
  const [hasPassphrase, setHasPassphrase] = useState(false)
  const [lastSyncAt, setLastSyncAt] = useState<string | null>(null)

  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [pushing, setPushing] = useState(false)
  const [pulling, setPulling] = useState(false)

  useEffect(() => {
    invoke<SyncConfigView>('get_sync_config')
      .then((cfg) => {
        setProvider(cfg.provider || 'folder')
        setFolderPath(cfg.folder_path || '')
        setGistId(cfg.gist_id || '')
        setHasGistToken(cfg.has_gist_token)
        setUrl(cfg.url || '')
        setUsername(cfg.username || '')
        setHasPassword(cfg.has_password)
        setHasPassphrase(cfg.has_passphrase)
        setLastSyncAt(cfg.last_sync_at)
      })
      .catch(() => {})
  }, [])

  const handleChooseFolder = async () => {
    try {
      const selected = await openDialog({
        directory: true,
        multiple: false,
        title: '选择同步文件夹（如 iCloud Drive / OneDrive 目录）',
      })
      if (typeof selected === 'string' && selected) {
        setFolderPath(selected)
      }
    } catch (err) {
      message.error(`选择目录失败: ${err}`)
    }
  }

  const handleSave = async () => {
    setSaving(true)
    try {
      const cfg = await invoke<SyncConfigView>('save_sync_config', {
        input: {
          provider,
          folder_path: folderPath,
          gist_token: gistToken || null,
          gist_id: gistId,
          url,
          username,
          password: password || null,
          passphrase: passphrase || null,
        },
      })
      setHasGistToken(cfg.has_gist_token)
      setHasPassword(cfg.has_password)
      setHasPassphrase(cfg.has_passphrase)
      setGistId(cfg.gist_id || '')
      setGistToken('')
      setPassword('')
      setPassphrase('')
      message.success('同步配置已加密保存')
    } catch (err) {
      message.error(String(err))
    } finally {
      setSaving(false)
    }
  }

  const handleTest = async () => {
    setTesting(true)
    try {
      const msg = await invoke<string>('test_webdav_sync')
      message.success(msg)
    } catch (err) {
      message.error(String(err))
    } finally {
      setTesting(false)
    }
  }

  const handlePush = async () => {
    setPushing(true)
    try {
      const ts = await invoke<string>('push_webdav_sync')
      setLastSyncAt(ts)
      const cfg = await invoke<SyncConfigView>('get_sync_config').catch(() => null)
      if (cfg?.gist_id) setGistId(cfg.gist_id)
      const label = provider === 'folder' ? '同步文件夹' : provider === 'gist' ? 'GitHub 私有 Gist' : 'WebDAV'
      message.success(`已加密上传至${label}`)
    } catch (err) {
      message.error(String(err))
    } finally {
      setPushing(false)
    }
  }

  const runPull = async () => {
    setPulling(true)
    try {
      const count = await invoke<number>('pull_webdav_sync')
      setLastSyncAt(new Date().toISOString())
      const cfg = await invoke<SyncConfigView>('get_sync_config').catch(() => null)
      if (cfg?.gist_id) setGistId(cfg.gist_id)
      message.success(`已恢复 ${count} 条连接配置`)
    } catch (err) {
      message.error(String(err))
    } finally {
      setPulling(false)
    }
  }

  const handlePull = () => {
    modal.confirm({
      title: '拉取备份并覆盖本地连接？',
      content: '本地现有的全部连接配置会被加密备份替换，建议先「立即上传」备份当前数据。',
      okText: '覆盖并拉取',
      cancelText: '取消',
      onOk: runPull,
    })
  }

  return (
    <div style={{ padding: '0 16px' }}>
      <div style={{ marginBottom: 14 }}>
        <Text strong style={{ fontSize: 16, color: 'var(--color-text)' }}>
          <CloudSyncOutlined style={{ marginRight: 8, color: 'var(--color-primary)' }} />
          多设备端到端加密同步
        </Text>
        <Text type="secondary" style={{ display: 'block', marginTop: 6, fontSize: 12, lineHeight: 1.6 }}>
          所有方式均在本地经 AES-256-GCM 端到端加密后再写入，云端/网盘仅保存密文。
        </Text>
      </div>

      <div style={{ marginBottom: 16 }}>
        <Segmented
          block
          value={provider}
          onChange={(v) => setProvider(v as SyncProvider)}
          options={[
            { label: '同步文件夹', value: 'folder' },
            { label: 'GitHub 私有 Gist', value: 'gist' },
            { label: 'WebDAV', value: 'webdav' },
          ]}
        />
      </div>

      {provider === 'folder' && (
        <div style={{ marginBottom: 14 }}>
          <Text style={{ display: 'block', marginBottom: 6 }}>同步文件夹路径</Text>
          <div style={{ display: 'flex', gap: 8 }}>
            <Input
              value={folderPath}
              onChange={(e) => setFolderPath(e.target.value)}
              placeholder="例如 ~/Library/Mobile Documents/com~apple~CloudDocs/iTerminal"
              spellCheck={false}
              style={{ flex: 1 }}
            />
            <Button icon={<FolderOpenOutlined />} onClick={() => void handleChooseFolder()}>
              选择目录
            </Button>
          </div>
          <Text type="secondary" style={{ display: 'block', marginTop: 6, fontSize: 12 }}>
            推荐选择 iCloud Drive、OneDrive、Dropbox 或坚果云的本地同步目录，应用将在其中写入密文文件 <code>iterminal-sync.enc.json</code>。
          </Text>
        </div>
      )}

      {provider === 'gist' && (
        <>
          <div style={{ marginBottom: 14 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
              <Text>GitHub Personal Access Token（需勾选 gist 权限）</Text>
              <Button
                type="link"
                size="small"
                icon={<LinkOutlined />}
                style={{ padding: 0, height: 'auto', fontSize: 12 }}
                onClick={() => void openUrl('https://github.com/settings/tokens/new?scopes=gist&description=iTerminal+Sync')}
              >
                去 GitHub 生成
              </Button>
            </div>
            <Input.Password
              value={gistToken}
              onChange={(e) => setGistToken(e.target.value)}
              placeholder={hasGistToken ? '••••已保存，留空表示不修改' : 'ghp_...'}
              prefix={<GithubOutlined style={{ color: 'var(--color-text-tertiary)' }} />}
              spellCheck={false}
            />
          </div>

          <div style={{ marginBottom: 14 }}>
            <Text style={{ display: 'block', marginBottom: 6 }}>Gist ID（选填）</Text>
            <Input
              value={gistId}
              onChange={(e) => setGistId(e.target.value)}
              placeholder="留空则自动查找已有备份或新建私有 Gist"
              spellCheck={false}
            />
          </div>
        </>
      )}

      {provider === 'webdav' && (
        <>
          <div style={{ marginBottom: 14 }}>
            <Text style={{ display: 'block', marginBottom: 6 }}>WebDAV 文件地址</Text>
            <Input
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://dav.jianguoyun.com/dav/iTerminal/sync.enc.json"
              spellCheck={false}
            />
          </div>

          <div style={{ marginBottom: 14 }}>
            <Text style={{ display: 'block', marginBottom: 6 }}>WebDAV 用户名</Text>
            <Input
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="账号 / 邮箱"
              spellCheck={false}
            />
          </div>

          <div style={{ marginBottom: 14 }}>
            <Text style={{ display: 'block', marginBottom: 6 }}>WebDAV 应用密码</Text>
            <Input.Password
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={hasPassword ? '••••已保存，留空表示不修改' : '输入 WebDAV 密码或应用专用密码'}
              spellCheck={false}
            />
          </div>
        </>
      )}

      <div style={{ marginBottom: 16 }}>
        <Text style={{ display: 'block', marginBottom: 6 }}>端到端加密口令</Text>
        <Input.Password
          value={passphrase}
          onChange={(e) => setPassphrase(e.target.value)}
          placeholder={hasPassphrase ? '••••已保存，留空表示不修改' : '多台设备需填写相同口令以加解密数据'}
          spellCheck={false}
        />
      </div>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 12 }}>
        <Button type="primary" loading={saving} onClick={() => void handleSave()}>
          保存配置
        </Button>
        <Button loading={testing} onClick={() => void handleTest()}>
          测试连接
        </Button>
        <Button icon={<CloudUploadOutlined />} loading={pushing} onClick={() => void handlePush()}>
          立即上传
        </Button>
        <Button icon={<CloudDownloadOutlined />} loading={pulling} onClick={handlePull}>
          拉取恢复
        </Button>
      </div>

      {lastSyncAt && (
        <Text type="secondary" style={{ fontSize: 12 }}>
          上次同步：{new Date(lastSyncAt).toLocaleString()}
        </Text>
      )}

      <Divider style={{ margin: '14px 0', borderColor: 'var(--hairline-border)' }} />
      <Text type="secondary" style={{ fontSize: 12 }}>
        🔒 凭据与加密口令均经本地 AES-GCM 加密存储；拉取后会覆盖本地连接列表，请先确认配置无误。
      </Text>
    </div>
  )
}
