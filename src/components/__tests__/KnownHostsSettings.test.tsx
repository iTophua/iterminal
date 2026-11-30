import { describe, it, expect, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { mockInvoke } from '../../test/setup'
import KnownHostsSettings, { CONFIRM_NEW_HOSTS_SETTING } from '../KnownHostsSettings'

/** 后端能收到的命令：其余一律报错，免得悄悄多出一次调用 */
function answer(cmd: string, args: Record<string, unknown> = {}): unknown {
  switch (cmd) {
    case 'init_database':
      return true
    case 'get_known_hosts':
      return []
    case 'get_setting':
      // 后端没存过这项设置时返回 null，界面按默认（关）处理
      return args.key === CONFIRM_NEW_HOSTS_SETTING ? stored : null
    case 'save_setting':
      saved = args
      return true
    default:
      throw new Error(`unexpected invoke: ${cmd}`)
  }
}

let stored: string | null = null
let saved: Record<string, unknown> | null = null

describe('KnownHostsSettings', () => {
  beforeEach(() => {
    mockInvoke.mockReset()
    mockInvoke.mockImplementation(answer)
    stored = null
    saved = null
  })

  it('默认不询问：首次连接直接信任；打开开关立刻写入后端设置', async () => {
    render(<KnownHostsSettings />)
    const toggle = screen.getByRole('switch')
    await waitFor(() => expect(mockInvoke).toHaveBeenCalledWith('get_setting', { key: CONFIRM_NEW_HOSTS_SETTING }))
    await waitFor(() => expect(toggle).not.toBeChecked())

    fireEvent.click(toggle)
    await waitFor(() => expect(toggle).toBeChecked())
    expect(saved).toEqual({ key: CONFIRM_NEW_HOSTS_SETTING, value: 'true' })
  })

  it('设置里已打开时，开关显示为开；关掉后写回 false', async () => {
    stored = 'true'
    render(<KnownHostsSettings />)
    const toggle = screen.getByRole('switch')
    await waitFor(() => expect(toggle).toBeChecked())

    fireEvent.click(toggle)
    await waitFor(() => expect(toggle).not.toBeChecked())
    expect(saved).toEqual({ key: CONFIRM_NEW_HOSTS_SETTING, value: 'false' })
  })

  it('后端设置项的 key 与 src-tauri 的 host_key.rs 一致', () => {
    expect(CONFIRM_NEW_HOSTS_SETTING).toBe('confirm_new_hosts')
  })
})
