import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import type { Connection } from '../../../../types/shared'
import { EmptyTerminalView } from '../EmptyTerminalView'

const conn = (id: string, name: string, host: string, username: string, group = ''): Connection => ({
  id,
  name,
  host,
  port: 22,
  username,
  group,
  tags: [],
  status: 'offline',
})

describe('EmptyTerminalView', () => {
  it('没有最近连接时只有「连接管理」，点击触发 onOpenConnections', () => {
    const onQuickConnect = vi.fn()
    const onOpenConnections = vi.fn()
    render(<EmptyTerminalView recentConnections={[]} onQuickConnect={onQuickConnect} onOpenConnections={onOpenConnections} />)

    expect(screen.getByText('没有活动的会话')).toBeInTheDocument()
    expect(screen.queryByText('最近连接')).toBeNull()
    expect(screen.getAllByRole('button')).toHaveLength(1)

    fireEvent.click(screen.getByRole('button', { name: /连接管理/ }))
    expect(onOpenConnections).toHaveBeenCalledTimes(1)
    expect(onQuickConnect).not.toHaveBeenCalled()
  })

  it('有最近连接时列出名称与 user@host，点击条目以那条连接对象调用 onQuickConnect', () => {
    const web = conn('web', 'Web 服务器', '10.0.0.1', 'deploy', '生产环境')
    const db = conn('db', '数据库', 'db.internal', 'dba')
    const onQuickConnect = vi.fn()
    const onOpenConnections = vi.fn()
    render(<EmptyTerminalView recentConnections={[web, db]} onQuickConnect={onQuickConnect} onOpenConnections={onOpenConnections} />)

    expect(screen.getByText('最近连接')).toBeInTheDocument()
    expect(screen.getByText('Web 服务器')).toBeInTheDocument()
    expect(screen.getByText('deploy@10.0.0.1')).toBeInTheDocument()
    expect(screen.getByText('数据库')).toBeInTheDocument()
    expect(screen.getByText('dba@db.internal')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Web 服务器/ }))
    expect(onQuickConnect).toHaveBeenCalledTimes(1)
    expect(onQuickConnect.mock.calls[0][0]).toBe(web)
    fireEvent.click(screen.getByRole('button', { name: /数据库/ }))
    expect(onQuickConnect).toHaveBeenCalledTimes(2)
    expect(onQuickConnect.mock.calls[1][0]).toBe(db)
    expect(onOpenConnections).not.toHaveBeenCalled()

    // 「连接管理」仍在，点它不会触发快速连接
    fireEvent.click(screen.getByRole('button', { name: /连接管理/ }))
    expect(onOpenConnections).toHaveBeenCalledTimes(1)
    expect(onQuickConnect).toHaveBeenCalledTimes(2)
  })

  it('连接名按分组带上主题类名，其它分组用默认类', () => {
    render(
      <EmptyTerminalView
        recentConnections={[conn('web', 'Web 服务器', '10.0.0.1', 'deploy', '生产环境'), conn('db', '数据库', 'db.internal', 'dba')]}
        onQuickConnect={vi.fn()}
        onOpenConnections={vi.fn()}
      />,
    )
    expect(screen.getByText('Web 服务器')).toHaveClass('group-accent-production')
    expect(screen.getByText('数据库')).toHaveClass('group-accent-default')
  })
})
