import { describe, expect, it } from 'vitest'
import { OSC52_MAX_BYTES, decodeOsc52Payload, shouldAcceptOsc52 } from '../terminalOsc52'

const b64 = (text: string) => {
  const bytes = new TextEncoder().encode(text)
  let binary = ''
  bytes.forEach(b => { binary += String.fromCharCode(b) })
  return btoa(binary)
}

describe('decodeOsc52Payload', () => {
  it('解码 base64（含 UTF-8 中文）', () => {
    expect(decodeOsc52Payload(b64('hello 剪贴板'))).toBe('hello 剪贴板')
  })

  it('读取请求（"?"）、空内容返回 null', () => {
    expect(decodeOsc52Payload('?')).toBeNull()
    expect(decodeOsc52Payload('')).toBeNull()
  })

  it('非法 base64 返回 null', () => {
    expect(decodeOsc52Payload('!!!not-base64!!!')).toBeNull()
  })

  it('超长负载（按字符数提前拦截 / 解码后按字节数拦截）都返回 null', () => {
    // 32 字节 > maxBytes 4
    const payload = b64('a'.repeat(32))
    expect(decodeOsc52Payload(payload, 4)).toBeNull()
    expect(decodeOsc52Payload('A'.repeat(100), 4)).toBeNull()
    expect(decodeOsc52Payload(b64('abcd'), 4)).toBe('abcd')
    expect(OSC52_MAX_BYTES).toBe(128 * 1024)
  })
})

describe('shouldAcceptOsc52', () => {
  const makeTerminal = () => {
    const el = document.createElement('div')
    const textarea = document.createElement('textarea')
    el.appendChild(textarea)
    document.body.appendChild(el)
    return { el, textarea }
  }

  it('窗口在前台、且这个终端正在接收输入时接受', () => {
    const { el, textarea } = makeTerminal()
    const doc = { hasFocus: () => true, activeElement: textarea } as unknown as Document
    expect(shouldAcceptOsc52(el, doc)).toBe(true)
    el.remove()
  })

  it('窗口不在前台时拒绝（后台窗口里的会话不抢剪贴板）', () => {
    const { el, textarea } = makeTerminal()
    const doc = { hasFocus: () => false, activeElement: textarea } as unknown as Document
    expect(shouldAcceptOsc52(el, doc)).toBe(false)
    el.remove()
  })

  it('焦点在别的终端 / 别的元素上时拒绝', () => {
    const { el } = makeTerminal()
    const other = document.createElement('input')
    document.body.appendChild(other)
    const otherDoc = { hasFocus: () => true, activeElement: other } as unknown as Document
    expect(shouldAcceptOsc52(el, otherDoc)).toBe(false)
    // 同一个页面里另一个终端的 textarea 获得焦点
    const second = makeTerminal()
    const secondDoc = { hasFocus: () => true, activeElement: second.textarea } as unknown as Document
    expect(shouldAcceptOsc52(el, secondDoc)).toBe(false)
    other.remove()
    el.remove()
    second.el.remove()
  })

  it('元素不存在或没有焦点元素时拒绝', () => {
    const doc = { hasFocus: () => true, activeElement: null } as unknown as Document
    expect(shouldAcceptOsc52(null, doc)).toBe(false)
    expect(shouldAcceptOsc52(undefined, doc)).toBe(false)
  })
})