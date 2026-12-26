import { useCallback, useEffect, useState } from 'react'
import { Button, Divider, Popconfirm, Switch, Tag, Typography, message } from 'antd'
import { DeleteOutlined, ReloadOutlined, SafetyCertificateOutlined } from '@ant-design/icons'
import { getSetting, saveSetting } from '../services/database'
import { forgetHostKey, getKnownHosts, type KnownHost } from '../services/hostKey'

const { Text } = Typography

/** 后端 settings 表里「连接新主机前先确认主机密钥」这一项的 key，与 src-tauri 的 host_key.rs 一致 */
export const CONFIRM_NEW_HOSTS_SETTING = 'confirm_new_hosts'

/**
 * first_seen_at 来自 SQLite 的 CURRENT_TIMESTAMP（UTC，格式 `YYYY-MM-DD HH:MM:SS`，不带时区）。
 * 直接 new Date(ts) 会被 JS 当成本地时间：东八区下显示会倒退 8 小时。
 * 无时区的串按 UTC 解析，再按本地时区格式化；带时区的 ISO 串原样解析。
 */
function formatFirstSeen(ts: string): string {
  const hasZone = /(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(ts)
  const normalized = ts.includes('T') ? ts : ts.replace(' ', 'T')
  const d = new Date(hasZone ? normalized : `${normalized}Z`)
  return Number.isNaN(d.getTime()) ? ts : d.toLocaleString()
}

/** 设置 → 安全：主机密钥校验的方式与已信任的主机 */
export default function KnownHostsSettings() {
  const [hosts, setHosts] = useState<KnownHost[] | null>(null)
  const [error, setError] = useState('')
  const [confirmNewHosts, setConfirmNewHosts] = useState(false)

  const load = useCallback(async () => {
    try {
      setHosts(await getKnownHosts())
      setError('')
    } catch (e) {
      setHosts([])
      setError(String(e))
    }
  }, [])

  useEffect(() => {
    void load()
    // 读不到（老库、出错）按默认处理：不询问，首次连接直接信任
    getSetting(CONFIRM_NEW_HOSTS_SETTING)
      .then((value) => setConfirmNewHosts(value === 'true'))
      .catch(() => setConfirmNewHosts(false))
  }, [load])

  const handleConfirmNewHostsChange = async (checked: boolean) => {
    setConfirmNewHosts(checked)
    try {
      await saveSetting(CONFIRM_NEW_HOSTS_SETTING, checked ? 'true' : 'false')
    } catch (e) {
      setConfirmNewHosts(!checked)
      message.error(`保存失败: ${e}`)
    }
  }

  const handleForget = async (host: KnownHost) => {
    try {
      await forgetHostKey(host.host, host.port, host.key_type)
      message.success(`已忘记 ${host.host}:${host.port} 的密钥，下次连接会重新信任并记录`)
      await load()
    } catch (e) {
      message.error(`操作失败: ${e}`)
    }
  }

  return (
    <div style={{ padding: '0 16px' }}>
      <div style={{ marginBottom: 16 }}>
        <Text style={{ color: 'var(--color-text)', fontWeight: 500 }}>
          <SafetyCertificateOutlined style={{ marginRight: 8 }} />主机密钥校验
        </Text>
        <Text type="secondary" style={{ fontSize: 12, display: 'block', marginTop: 4 }}>
          每台服务器都有一把主机密钥。第一次连接时自动信任并记住；之后这把密钥一旦变化会阻止连接并警告，
          防止密码被发到冒充的机器上。服务器重装或更换密钥后，在下面删掉旧记录再连接。
        </Text>
      </div>

      <div style={{ marginBottom: 20 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <Text style={{ color: 'var(--color-text-secondary)' }}>连接新主机前先确认</Text>
          <Switch checked={confirmNewHosts} onChange={(checked) => void handleConfirmNewHostsChange(checked)} />
        </div>
        <Text type="secondary" style={{ fontSize: 12, display: 'block', marginTop: 4 }}>
          打开后，第一次连接某台主机时会弹出密钥指纹让你核对（同 OpenSSH 的默认行为）。默认关闭，直接信任
        </Text>
      </div>

      <Divider style={{ margin: '16px 0', borderColor: 'var(--color-border)' }} />

      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
        <Text style={{ color: 'var(--color-text)', fontWeight: 500 }}>
          已信任的主机{hosts ? `（${hosts.length}）` : ''}
        </Text>
        <Button size="small" icon={<ReloadOutlined />} onClick={() => void load()} loading={hosts === null}>
          刷新
        </Button>
      </div>

      {error && <Text type="danger">{error}</Text>}

      {hosts && hosts.length === 0 && (
        <Text type="secondary" style={{ fontSize: 12 }}>
          还没有记录过任何主机。用户自己的 ~/.ssh/known_hosts 里已有的信任会被直接沿用，不会列在这里。
        </Text>
      )}

      {hosts?.map(host => (
        <div
          key={`${host.host}:${host.port}:${host.key_type}`}
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            padding: '8px 0',
            borderBottom: '1px solid var(--color-border)',
          }}
        >
          <div style={{ minWidth: 0 }}>
            <Text code style={{ fontSize: 13 }}>{host.host}:{host.port}</Text>
            <Tag style={{ marginLeft: 8 }}>{host.key_type}</Tag>
            <Text code copyable={{ text: host.fingerprint }} style={{ display: 'block', marginTop: 4, fontSize: 12 }}>
              {host.fingerprint}
            </Text>
            {host.first_seen_at && (
              <Text type="secondary" style={{ fontSize: 12 }}>
                信任于 {formatFirstSeen(host.first_seen_at)}
              </Text>
            )}
          </div>
          <Popconfirm
            title="忘记这台主机的密钥？"
            description="下次连接会重新信任并记录这台主机的密钥"
            okText="忘记"
            cancelText="取消"
            onConfirm={() => void handleForget(host)}
          >
            <Button size="small" danger icon={<DeleteOutlined />} aria-label={`忘记 ${host.host} 的主机密钥`} title="忘记主机密钥" />
          </Popconfirm>
        </div>
      ))}
    </div>
  )
}
