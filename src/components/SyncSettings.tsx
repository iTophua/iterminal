import { useEffect, useState } from 'react'
import { App, Button, Divider, Input, Typography } from 'antd'
import { CloudDownloadOutlined, CloudSyncOutlined, CloudUploadOutlined } from '@ant-design/icons'
import { invoke } from '@tauri-apps/api/core'

const { Text } = Typography

interface SyncConfigView {
  url: string
  username: string
  has_password: boolean
  has_passphrase: boolean
  last_sync_at: string | null
}

export default function SyncSettings() {
  const { message, modal } = App.useApp()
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
        setUrl(cfg.url || '')
        setUsername(cfg.username || '')
        setHasPassword(cfg.has_password)
        setHasPassphrase(cfg.has_passphrase)
        setLastSyncAt(cfg.last_sync_at)
      })
      .catch(() => {})
  }, [])

  const handleSave = async () => {
    setSaving(true)
    try {
      const cfg = await invoke<SyncConfigView>('save_sync_config', {
        input: {
          url,
          username,
          password: password || null,
          passphrase: passphrase || null,
        },
      })
      setHasPassword(cfg.has_password)
      setHasPassphrase(cfg.has_passphrase)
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
      message.success('已加密上传至 WebDAV')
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
      message.success(`已从云端恢复 ${count} 条连接配置`)
    } catch (err) {
      message.error(String(err))
    } finally {
      setPulling(false)
    }
  }

  // 拉取会用云端数据覆盖本地全部连接，先确认
  const handlePull = () => {
    modal.confirm({
      title: '从云端拉取并覆盖本地连接？',
      content: '本地现有的全部连接配置会被云端备份替换，建议先「立即上传」备份当前数据。',
      okText: '覆盖并拉取',
      cancelText: '取消',
      onOk: runPull,
    })
  }

  return (
    <div style={{ padding: '0 16px' }}>
      <div style={{ marginBottom: 16 }}>
        <Text strong style={{ fontSize: 16, color: 'var(--color-text)' }}>
          <CloudSyncOutlined style={{ marginRight: 8, color: 'var(--color-primary)' }} />
          多设备端到端加密同步（WebDAV）
        </Text>
        <Text type="secondary" style={{ display: 'block', marginTop: 6, fontSize: 12, lineHeight: 1.6 }}>
          使用任意 WebDAV 网盘（坚果云、Nextcloud、群晖等）同步主机配置与设置。
          数据在上传前经 AES-256-GCM 端到端加密，云端仅存储密文。
        </Text>
      </div>

      <div style={{ marginBottom: 14 }}>
        <Text style={{ display: 'block', marginBottom: 6 }}>WebDAV 文件地址</Text>
        <Input
          value={url}
          onChange={e => setUrl(e.target.value)}
          placeholder="https://dav.jianguoyun.com/dav/iTerminal/sync.enc.json"
          spellCheck={false}
        />
      </div>

      <div style={{ marginBottom: 14 }}>
        <Text style={{ display: 'block', marginBottom: 6 }}>WebDAV 用户名</Text>
        <Input
          value={username}
          onChange={e => setUsername(e.target.value)}
          placeholder="账号 / 邮箱"
          spellCheck={false}
        />
      </div>

      <div style={{ marginBottom: 14 }}>
        <Text style={{ display: 'block', marginBottom: 6 }}>WebDAV 应用密码</Text>
        <Input.Password
          value={password}
          onChange={e => setPassword(e.target.value)}
          placeholder={hasPassword ? '••••已保存，留空表示不修改' : '输入 WebDAV 密码或应用专用密码'}
          spellCheck={false}
        />
      </div>

      <div style={{ marginBottom: 16 }}>
        <Text style={{ display: 'block', marginBottom: 6 }}>端到端加密口令</Text>
        <Input.Password
          value={passphrase}
          onChange={e => setPassphrase(e.target.value)}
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
          从云端拉取
        </Button>
      </div>

      {lastSyncAt && (
        <Text type="secondary" style={{ fontSize: 12 }}>
          上次同步：{new Date(lastSyncAt).toLocaleString()}
        </Text>
      )}

      <Divider style={{ margin: '14px 0', borderColor: 'var(--hairline-border)' }} />
      <Text type="secondary" style={{ fontSize: 12 }}>
        🔒 同步密码与加密口令均经本地 AES-GCM 加密存储；拉取云端数据后会覆盖本地连接列表，请先确认配置无误。
      </Text>
    </div>
  )
}
