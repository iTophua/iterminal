import { describe, expect, it } from 'vitest'
import { layoutCommandLine, tokenizeCommandLine, type CommandToken } from '../commandLineHighlight'

const kindOf = (tokens: CommandToken[], text: string): string[] => tokens.filter((t) => t.text === text).map((t) => t.kind)

describe('tokenizeCommandLine', () => {
  it('命令名、flag、路径各归各类，拼回去与原文一致', () => {
    const text = 'git status --short src/app.ts'
    const tokens = tokenizeCommandLine(text, () => true)
    expect(tokens.map((t) => t.text).join('')).toBe(text)
    expect(kindOf(tokens, 'git')).toEqual(['command'])
    expect(kindOf(tokens, '--short')).toEqual(['flag'])
    expect(kindOf(tokens, 'src/app.ts')).toEqual(['path'])
  })

  it('管道后面的词也算命令；引号字符串整体黄色', () => {
    const tokens = tokenizeCommandLine('ls | grep "foo bar"', () => true)
    expect(kindOf(tokens, 'ls')).toEqual(['command'])
    expect(kindOf(tokens, '|')).toEqual(['operator'])
    expect(kindOf(tokens, 'grep')).toEqual(['command'])
    expect(kindOf(tokens, '"foo bar"')).toEqual(['string'])
  })

  it('不认识裸命令名标成 unknown；路径形式命令不标', () => {
    const unknown = tokenizeCommandLine('k9s', () => false)
    expect(kindOf(unknown, 'k9s')).toEqual(['unknown'])
    const pathCmd = tokenizeCommandLine('./deploy.sh --prod', () => false)
    expect(kindOf(pathCmd, './deploy.sh')).toEqual(['command'])
    expect(kindOf(pathCmd, '--prod')).toEqual(['flag'])
  })

  it('环境变量前缀与 sudo 这类前缀命令后面的仍是命令位', () => {
    const env = tokenizeCommandLine('FOO=1 BAR=2 npm run build', () => true)
    expect(kindOf(env, 'FOO=1')).toEqual(['plain'])
    expect(kindOf(env, 'npm')).toEqual(['command'])
    const sudo = tokenizeCommandLine('sudo systemctl restart nginx', () => true)
    expect(kindOf(sudo, 'sudo')).toEqual(['command'])
    expect(kindOf(sudo, 'systemctl')).toEqual(['command'])
  })

  it('URL 不当路径、-- 不当 flag、注释块里的 # 不算操作符', () => {
    const tokens = tokenizeCommandLine('curl https://example.com/a/b -- -', () => true)
    expect(kindOf(tokens, 'https://example.com/a/b')).toEqual(['plain'])
    expect(kindOf(tokens, '--')).toEqual(['plain'])
  })
})

describe('layoutCommandLine', () => {
  it('首行从起始列排，超出列数后折到下一行第 0 列', () => {
    const tokens = tokenizeCommandLine('echo hello', () => true)
    const lines = layoutCommandLine(tokens, 8, 12) // 首行只剩 4 列
    expect(lines.length).toBe(2)
    expect(lines[0].map((c) => c.ch).join('')).toBe('echo')
    expect(lines[1].map((c) => c.ch).join('')).toBe(' hello')
  })
})
