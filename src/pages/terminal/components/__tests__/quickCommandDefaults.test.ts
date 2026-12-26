import { describe, it, expect } from 'vitest'
import { getDefaultCommands, isWindowsLocalTerminalTarget } from '../QuickCommandBar'

describe('快捷命令默认集', () => {
  it('POSIX 默认命令覆盖 Linux 与 macOS（差异命令带回退）', () => {
    const commands = getDefaultCommands('MacIntel')
    const byLabel = Object.fromEntries(commands.map(c => [c.label, c.command]))
    expect(byLabel['磁盘']).toBe('df -h')
    expect(byLabel['内存']).toContain('free -h 2>/dev/null || vm_stat')
    expect(byLabel['端口']).toContain('ss -tulpn 2>/dev/null || lsof -iTCP -sTCP:LISTEN -nP')
    expect(byLabel['容器']).toBe('docker ps')
    expect(byLabel['ll']).toBe('ls -lah')
  })

  it('Windows 使用 PowerShell 语法的默认命令', () => {
    const commands = getDefaultCommands('Win32')
    const byLabel = Object.fromEntries(commands.map(c => [c.label, c.command]))
    expect(byLabel['目录']).toBe('Get-ChildItem')
    expect(byLabel['端口']).toContain('Get-NetTCPConnection')
    expect(byLabel['内存']).toContain('Win32_OperatingSystem')
    expect(commands.some(c => c.command === 'free -h 2>/dev/null || vm_stat')).toBe(false)
  })

  it('不传目标平台时一律 POSIX：命令发往远端 SSH，与客户端所在平台无关', () => {
    // 这是回归保护：以前按 navigator.platform 选集，Windows 客户端连 Linux 服务器
    // 会把 PowerShell 命令发到远端（command not found）
    const commands = getDefaultCommands()
    expect(commands[0].command).toBe('ls -lah')
    expect(commands.some(c => c.command.includes('Get-'))).toBe(false)
  })

  it('只有「本机 Windows 本地终端」才判定为 PowerShell 目标', () => {
    expect(isWindowsLocalTerminalTarget('local-abc', 'Win32')).toBe(true)
    // 远端 SSH 连接：即使客户端是 Windows 也按 POSIX
    expect(isWindowsLocalTerminalTarget('conn-1', 'Win32')).toBe(false)
    expect(isWindowsLocalTerminalTarget('local-abc', 'MacIntel')).toBe(false)
    expect(isWindowsLocalTerminalTarget(null, 'Win32')).toBe(false)
    expect(isWindowsLocalTerminalTarget(undefined, 'Win32')).toBe(false)
  })

  it('每次返回新数组 / 新对象，调用方修改不会污染默认值', () => {
    const a = getDefaultCommands('Linux x86_64')
    const b = getDefaultCommands('Linux x86_64')
    expect(a).not.toBe(b)
    expect(a[0]).not.toBe(b[0])
    a[0].command = 'changed'
    expect(getDefaultCommands('Linux x86_64')[0].command).toBe('ls -lah')
  })
})
