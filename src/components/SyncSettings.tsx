import { useEffect, useState } from 'react'
import { App, Button, Divider, Input, Segmented, Typography } from 'antd'
import {
  CloudDownloadOutlined,
  CloudSyncOutlined,
  CloudUploadOutlined,
  FolderOpenOutlined,
  GithubOutlined,
  LinkOutlined,
  LockOutlined,
} from '@ant-design/icons'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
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

/** 已保存配置的快照：用来判断表单是否有未保存改动，避免「测试/上传/拉取」偷偷用旧配置 */
interface SyncFormSnapshot {
  provider: SyncProvider
  folderPath: string
  gistId: string
  url: string
  username: string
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
  const [savedSnapshot, setSavedSnapshot] = useState<SyncFormSnapshot | null>(null)

  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [pushing, setPushing] = useState(false)
  const [pulling, setPulling] = useState(false)

  // 把后端返回的配置（已归一化 / 去掉首尾空白）同时写回表单与「已保存」快照。
  // 上传/拉取可能补全 gist_id：只更新表单不更新快照的话，formDirty 会误判为有未保存改动而锁死按钮。
  const applySavedConfig = (cfg: SyncConfigView) => {
    const nextProvider = cfg.provider || 'folder'
    const nextFolderPath = cfg.folder_path || ''
    const nextGistId = cfg.gist_id || ''
    setProvider(nextProvider)
    setFolderPath(nextFolderPath)
    setGistId(nextGistId)
    setHasGistToken(cfg.has_gist_token)
    setUrl(cfg.url || '')
    setUsername(cfg.username || '')
    setHasPassword(cfg.has_password)
    setHasPassphrase(cfg.has_passphrase)
    setLastSyncAt(cfg.last_sync_at)
    setSavedSnapshot({
      provider: nextProvider,
      folderPath: nextFolderPath,
      gistId: nextGistId,
      url: cfg.url || '',
      username: cfg.username || '',
    })
  }

  useEffect(() => {
    invoke<SyncConfigView>('get_sync_config')
      .then(applySavedConfig)
      .catch(() => {
        // 读配置失败时不要永久禁用按钮：以当前空表单为基线，让用户仍能重新填写并保存
        setSavedSnapshot({ provider: 'folder', folderPath: '', gistId: '', url: '', username: '' })
      })
  }, [])

  // 拉取覆盖了「上次同步后本地改过的连接」时，后端会带上备份路径告警；这里把它显示出来
  useEffect(() => {
    const unlisten = listen<{ message?: string }>('sync-conflict-warning', event => {
      if (event.payload?.message) {
        message.warning(event.payload.message, 8)
      }
    })
    return () => {
      unlisten.then(fn => fn()).catch(() => {})
    }
  }, [message])

  const formDirty = !savedSnapshot
    || provider !== savedSnapshot.provider
    || folderPath !== savedSnapshot.folderPath
    || gistId !== savedSnapshot.gistId
    || url !== savedSnapshot.url
    || username !== savedSnapshot.username
    || gistToken.trim() !== ''
    || password.trim() !== ''
    || passphrase.trim() !== ''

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
          // 只敲了空格的口令/令牌视为「未填写」：传 null 表示沿用已保存的值，
          // 否则一串空格会覆盖掉已存凭据，界面仍显示「已保存」但同步时报未配置。
          // 只排除全空白，不裁剪原值（口令允许含空格），与后端判定一致
          gist_token: gistToken.trim() ? gistToken : null,
          gist_id: gistId,
          url,
          username,
          password: password.trim() ? password : null,
          passphrase: passphrase.trim() ? passphrase : null,
        },
      })
      applySavedConfig(cfg)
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
      const cfg = await invoke<SyncConfigView>('get_sync_config').catch(() => null)
      if (cfg) applySavedConfig(cfg)
      setLastSyncAt(ts)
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
      const cfg = await invoke<SyncConfigView>('get_sync_config').catch(() => null)
      if (cfg) applySavedConfig(cfg)
      setLastSyncAt(new Date().toISOString())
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
      content: '本地现有的全部连接配置会被云端备份替换。拉取前应用会自动在本地备份当前数据；若本地有尚未上传的改动，建议先「立即上传」再拉取。',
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
          <br />
          同步范围：连接配置与 8 项基础偏好（主题 / 终端字体与光标等）；片段、命令历史、已信任主机与端口转发规则不同步。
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
        <Button loading={testing} disabled={formDirty} onClick={() => void handleTest()}>
          测试连接
        </Button>
        <Button icon={<CloudUploadOutlined />} loading={pushing} disabled={formDirty} onClick={() => void handlePush()}>
          立即上传
        </Button>
        <Button icon={<CloudDownloadOutlined />} loading={pulling} disabled={formDirty} onClick={handlePull}>
          拉取恢复
        </Button>
      </div>
      {formDirty && (
        <Text type="warning" style={{ display: 'block', fontSize: 12, marginBottom: 8 }}>
          配置有未保存的改动，请先保存配置再测试或同步。
        </Text>
      )}

      {lastSyncAt && (
        <Text type="secondary" style={{ fontSize: 12 }}>
          上次同步：{new Date(lastSyncAt).toLocaleString()}
        </Text>
      )}

      <Divider style={{ margin: '14px 0', borderColor: 'var(--hairline-border)' }} />
      <Text type="secondary" style={{ fontSize: 12 }}>
        <LockOutlined style={{ marginRight: 4, color: 'var(--color-text-tertiary)' }} />
        凭据与加密口令均经本地 AES-GCM 加密存储；拉取后会覆盖本地连接列表，请先确认配置无误。
      </Text>
    </div>
  )
}
