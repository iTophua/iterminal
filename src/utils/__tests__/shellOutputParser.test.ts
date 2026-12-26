import { describe, it, expect } from 'vitest'
import type { Terminal } from '@xterm/xterm'
import {
  stripAnsi,
  extractCwdFromOsc7,
  isPromptLine,
  matchPromptEnd,
  extractLastCommand,
} from '../shellOutputParser'

/** 用字符串造一个只有 buffer 的终端：extractLastCommand 只读 buffer.active 的行与光标位置 */
function fakeTerminal(lines: string[]): Terminal {
  const rows = lines.map(text => {
    const chars = Array.from(text)
    return {
      length: chars.length,
      getCell: (i: number) => (i < chars.length ? { getChars: () => chars[i] } : undefined),
    }
  })
  return {
    buffer: {
      active: {
        cursorY: lines.length - 1,
        baseY: 0,
        getLine: (i: number) => rows[i],
      },
    },
  } as unknown as Terminal
}

describe('shellOutputParser · stripAnsi', () => {
  it('去掉颜色、光标移动与清屏序列，只留文本', () => {
    expect(stripAnsi('\x1b[32mgreen\x1b[0m')).toBe('green')
    expect(stripAnsi('\x1b[1;34muser@host\x1b[0m')).toBe('user@host')
    expect(stripAnsi('abc\x1b[1A\x1b[2K')).toBe('abc')
    expect(stripAnsi('\x1b[?25l\x1b[?25hplain')).toBe('plain')
  })

  it('去掉 OSC 序列（窗口标题、Shell Integration 标记、OSC 7）', () => {
    expect(stripAnsi('\x1b]0;title\x07text')).toBe('text')
    expect(stripAnsi('\x1b]133;A\x07\x1b]133;B\x07ls\x1b]133;C\x07')).toBe('ls')
    expect(stripAnsi('\x1b]7;file://host/home/u\x07')).toBe('')
    // 以 ESC \ 结尾的 OSC 形式
    expect(stripAnsi('\x1b]133;D\x1b\\done')).toBe('done')
  })

  it('普通文本原样返回（仅去掉首尾空白）', () => {
    expect(stripAnsi('  -rw-r--r-- 1 root root 12  a[b].txt  ')).toBe('-rw-r--r-- 1 root root 12  a[b].txt')
  })
})

describe('shellOutputParser · extractCwdFromOsc7', () => {
  it('取 file:// URL 的路径部分，主机名忽略', () => {
    expect(extractCwdFromOsc7('\x1b]7;file://web-01/home/admin\x07')).toBe('/home/admin')
    expect(extractCwdFromOsc7('\x1b]7;file://other-host/root\x07')).toBe('/root')
  })

  it('路径做百分号解码；没有路径时是根目录', () => {
    expect(extractCwdFromOsc7('\x1b]7;file://host/home/me/my%20dir\x07')).toBe('/home/me/my dir')
    expect(extractCwdFromOsc7('\x1b]7;file://host\x07')).toBe('/')
  })

  it('输出里没有 OSC 7 时返回 null', () => {
    expect(extractCwdFromOsc7('[user@host ~]$ ls\r\ntotal 0')).toBeNull()
    expect(extractCwdFromOsc7('\x1b]0;just a title\x07')).toBeNull()
  })
})

describe('shellOutputParser · isPromptLine', () => {
  it('识别常见提示符格式', () => {
    expect(isPromptLine('[user@host ~]$ ')).toBe(true)
    expect(isPromptLine('[root@web-01 /var/log]# ')).toBe(true)
    expect(isPromptLine('user@host:/srv/app$ ')).toBe(true)
    expect(isPromptLine('~/projects/site$ ')).toBe(true)
    expect(isPromptLine('❯ ')).toBe(true)
    expect(isPromptLine('$ ')).toBe(true)
  })

  it('带颜色的提示符同样识别', () => {
    expect(isPromptLine('\x1b[1;32muser@host\x1b[0m:\x1b[34m~\x1b[0m$ ')).toBe(true)
  })

  it('命令输出、注释、含管道 / 条件的输入行、MCP 标记行都不算提示符', () => {
    expect(isPromptLine('total 12')).toBe(false)
    expect(isPromptLine('drwxr-xr-x 2 root root 4096 Jan 1 00:00 dir')).toBe(false)
    expect(isPromptLine('# a comment')).toBe(false)
    expect(isPromptLine('cat access.log | grep 500')).toBe(false)
    expect(isPromptLine('cd /tmp && ls')).toBe(false)
    expect(isPromptLine('[MCP] $ systemctl status nginx')).toBe(false)
    expect(isPromptLine('[MCP] exit code: 0')).toBe(false)
    expect(isPromptLine('')).toBe(false)
  })
})

describe('shellOutputParser · matchPromptEnd', () => {
  it('返回命令输入的起始下标（提示符后的一个空格计入提示符）', () => {
    expect(matchPromptEnd('[user@host ~]$ ls -lah')).toBe('[user@host ~]$ '.length)
    expect(matchPromptEnd('user@host:~/src$ git status')).toBe('user@host:~/src$ '.length)
    expect(matchPromptEnd('❯ npm test')).toBe('❯ '.length)
    expect(matchPromptEnd('/srv/app$ ')).toBe('/srv/app$ '.length)
  })

  it('允许 (venv) 这类前置环境名', () => {
    expect(matchPromptEnd('(venv) user@host:~/proj$ python main.py')).toBe('(venv) user@host:~/proj$ '.length)
  })

  it('不是常见提示符格式时返回 null', () => {
    expect(matchPromptEnd('total 12')).toBeNull()
    expect(matchPromptEnd('Jan 01 00:00:00 host cron[123]: job ran')).toBeNull()
  })
})

describe('shellOutputParser · extractLastCommand', () => {
  it('从光标所在行向上找到提示符，取出后面输入的命令', () => {
    const term = fakeTerminal([
      '[user@host ~]$ cd /var/log',
      '[user@host /var/log]$ tail -f syslog',
      'Jan 01 00:00:01 host systemd[1]: Started',
    ])
    expect(extractLastCommand(term)).toBe('tail -f syslog')
  })

  it('提示符里的方括号属于主机名时也能识别（字符类要允许 ]）', () => {
    expect(extractLastCommand(fakeTerminal(['u[s]er@h:~$ x']))).toBe('x')
  })

  it('❯ 提示符与行尾空白', () => {
    expect(extractLastCommand(fakeTerminal(['❯ git status   ']))).toBe('git status')
  })

  it('只有提示符没有命令时继续向上找；都没有则返回 null', () => {
    expect(extractLastCommand(fakeTerminal(['[user@host ~]$ ']))).toBeNull()
    expect(extractLastCommand(fakeTerminal(['total 0', '[user@host ~]$ ls']))).toBe('ls')
  })

  it('跳过 MCP 活动标记行，不把 MCP 执行的命令当成用户输入', () => {
    const term = fakeTerminal([
      '[user@host ~]$ true',
      '[MCP] $ rm -rf /tmp/x',
      '[MCP] exit code: 0',
    ])
    expect(extractLastCommand(term)).toBe('true')
  })
})
