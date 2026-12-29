import { describe, expect, it } from 'vitest'
import { findPathLinks, looksLikeFile, remoteDirname, resolveRemotePath } from '../terminalPathLinks'

describe('findPathLinks', () => {
  it('识别绝对路径与 file:line:col', () => {
    const m = findPathLinks('at /srv/app/main.js:42:5 (boom)')
    expect(m).toHaveLength(1)
    expect(m[0]).toMatchObject({ text: '/srv/app/main.js:42:5', path: '/srv/app/main.js', line: 42, column: 5, kind: 'absolute', index: 3 })
  })

  it('识别 ~/ 家目录路径', () => {
    const m = findPathLinks('cd ~/project/app.py:10')
    expect(m[0]).toMatchObject({ text: '~/project/app.py:10', path: '~/project/app.py', line: 10, kind: 'home' })
  })

  it('识别 ./ 与 ../ 相对路径（可带行号）', () => {
    const m = findPathLinks('open ./config.yaml and ../lib/a.js:7:2')
    expect(m.map(x => x.text)).toEqual(['./config.yaml', '../lib/a.js:7:2'])
    expect(m[1]).toMatchObject({ path: '../lib/a.js', line: 7, column: 2, kind: 'relative' })
  })

  it('识别 grep / 编译器输出的 相对路径:行:列', () => {
    const m = findPathLinks('src/app.ts:42:5: error TS2304')
    expect(m).toHaveLength(1)
    expect(m[0]).toMatchObject({ text: 'src/app.ts:42:5', path: 'src/app.ts', line: 42, column: 5, kind: 'relative' })
  })

  it('URL、普通文本与不带行号的 a/b 不误伤', () => {
    expect(findPathLinks('https://example.com/foo/bar.js')).toEqual([])
    expect(findPathLinks('done 3/4 in 1.2s')).toEqual([])
    expect(findPathLinks('ratio a/b and date 12/31/2026')).toEqual([])
  })
})

describe('resolveRemotePath', () => {
  it('绝对路径原样规范化，并折叠 . 与 ..', () => {
    expect(resolveRemotePath('/srv/app/./src/../main.ts')).toBe('/srv/app/main.ts')
  })

  it('相对路径基于当前目录解析', () => {
    expect(resolveRemotePath('src/app.ts', '/home/admin/project')).toBe('/home/admin/project/src/app.ts')
    expect(resolveRemotePath('../lib/a.js', '/home/admin/project/src')).toBe('/home/admin/project/lib/a.js')
  })

  it('~/ 基于远端 home 解析', () => {
    expect(resolveRemotePath('~/work/app.py', '/tmp', '/home/admin')).toBe('/home/admin/work/app.py')
  })

  it('没有 cwd/home 时退回根目录', () => {
    expect(resolveRemotePath('x/y.txt')).toBe('/x/y.txt')
  })
})

describe('路径辅助', () => {
  it('looksLikeFile 与 remoteDirname', () => {
    expect(looksLikeFile('/srv/app.ts')).toBe(true)
    expect(looksLikeFile('/srv/dir')).toBe(false)
    expect(looksLikeFile('/srv/.env')).toBe(true)
    expect(remoteDirname('/srv/app.ts')).toBe('/srv')
    expect(remoteDirname('/rootfile')).toBe('/')
  })
})
