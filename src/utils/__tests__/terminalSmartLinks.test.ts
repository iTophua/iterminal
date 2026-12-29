import { describe, expect, it } from 'vitest'
import { findSmartLinks, smartLinkKindLabel } from '../terminalSmartLinks'

describe('智能链接识别 · IP:端口', () => {
  it('识别 IPv4:端口', () => {
    expect(findSmartLinks('listening on 10.12.3.4:8080')).toEqual([
      { kind: 'ip-port', text: '10.12.3.4:8080', index: 13, host: '10.12.3.4', port: 8080 },
    ])
  })

  it('识别 localhost:端口，端口越界不识别', () => {
    expect(findSmartLinks('http://localhost:3000/')[0]).toMatchObject({ kind: 'ip-port', host: 'localhost', port: 3000 })
    expect(findSmartLinks('localhost:99999')).toEqual([])
    expect(findSmartLinks('localhost:0')).toEqual([])
  })

  it('非法 IP 段不识别', () => {
    expect(findSmartLinks('version 1.2.3.999:80')).toEqual([])
  })
})

describe('智能链接识别 · user@host', () => {
  it('识别 user@IPv4、user@主机名、带端口', () => {
    expect(findSmartLinks('ssh root@10.0.0.5')[0]).toMatchObject({
      kind: 'user-host', text: 'root@10.0.0.5', user: 'root', host: '10.0.0.5',
    })
    expect(findSmartLinks('deploy@web-01:2222')[0]).toMatchObject({
      kind: 'user-host', user: 'deploy', host: 'web-01', port: 2222,
    })
    expect(findSmartLinks('ubuntu@host.internal')[0]).toMatchObject({
      kind: 'user-host', host: 'host.internal',
    })
  })

  it('普通邮箱不当成 SSH 目标', () => {
    expect(findSmartLinks('contact foo@example.com or git@github.com')).toEqual([])
  })

  it('user@host:port 覆盖里面的 IP:端口，不重复出链接', () => {
    const links = findSmartLinks('ssh root@10.0.0.5:2222')
    expect(links).toHaveLength(1)
    expect(links[0]).toMatchObject({ kind: 'user-host', text: 'root@10.0.0.5:2222', port: 2222 })
  })
})

describe('智能链接识别 · 容器 ID', () => {
  const full = 'a'.repeat(64)

  it('识别完整的 64 位十六进制容器 ID', () => {
    const links = findSmartLinks(`container ${full} stopped`)
    expect(links).toHaveLength(1)
    expect(links[0]).toMatchObject({ kind: 'container-id', id: full })
  })

  it('识别 docker ps 行首的 12 位短 ID', () => {
    const links = findSmartLinks('3f2a1b9c8d7e   nginx   "nginx -g"   2 hours ago   Up 2 hours   80/tcp   web')
    expect(links[0]).toMatchObject({ kind: 'container-id', id: '3f2a1b9c8d7e', index: 0 })
  })

  it('行中间的 12 位十六进制不误判为容器 ID', () => {
    expect(findSmartLinks('commit 3f2a1b9c8d7e pushed')).toEqual([])
  })

  it('63 位或 65 位不完整十六进制不识别', () => {
    expect(findSmartLinks('a'.repeat(63))).toEqual([])
    expect(findSmartLinks('a'.repeat(65))).toEqual([])
  })

  it('类型标签', () => {
    expect(smartLinkKindLabel({ kind: 'container-id', text: '', index: 0, id: '' })).toBe('容器 ID')
    expect(smartLinkKindLabel({ kind: 'ip-port', text: '', index: 0, host: '', port: 1 })).toBe('IP:端口')
    expect(smartLinkKindLabel({ kind: 'user-host', text: '', index: 0, user: '', host: '' })).toBe('SSH 目标')
  })
})
