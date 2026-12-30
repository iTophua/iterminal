import { readFileSync } from 'node:fs'
import { describe, it, expect } from 'vitest'

// vitest 不加载样式表（连 ?raw 也会被替换成空模块），直接读文件文本
const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), 'utf8')
const globalCss = read('../global.css')
const cockpitCss = read('../../pages/terminal/layouts/cockpit/cockpit.css')

/**
 * 终端留白的规则本身。jsdom 不加载 CSS，LeafPane.test 只能保证容器这一侧；这两条规则被删掉或改坏时
 * （比如把上下留白又挪回容器、或去掉驾驶舱的底部留白），只有这里能拦住。机制说明见 global.css 的 .term-inner .xterm
 */

/** 去掉注释后，取「选择器单独成一条规则」的声明块；没有则 null */
function declarationsOf(css: string, selector: string): string | null {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = text.match(new RegExp(`(?:^|[}\\s,])${escaped}\\s*\\{([^}]*)\\}`))
  return match ? match[1] : null
}

/** 四值 padding 简写（上 右 下 左）拆成四个方向 */
function paddingOf(declarations: string): { top: number; right: number; bottom: number; left: number } {
  const side = '(?:\\d+px|0)'
  const match = declarations.match(new RegExp(`padding:\\s*(${side})\\s+(${side})\\s+(${side})\\s+(${side})\\s*!important`))
  if (!match) throw new Error(`不是四值 padding 简写: ${declarations.trim()}`)
  const px = (token: string) => token === '0' ? 0 : Number(token.replace('px', ''))
  return { top: px(match[1]), right: px(match[2]), bottom: px(match[3]), left: px(match[4]) }
}

/** 整数行余量从顶部裁掉需要的高度/位移规则 */
function expectTopClipRules(declarations: string): void {
  expect(declarations).toMatch(/height:\s*calc\(100% \+ var\(--xterm-top-clip, 0px\)\)\s*!important/)
  expect(declarations).toMatch(/transform:\s*translateY\(calc\(-1 \* var\(--xterm-top-clip, 0px\)\)\)/)
}

describe('终端留白规则', () => {
  it('经典布局：留白（左 8px、底 4px）都在 .xterm 上、顶部不留白，余量靠 --xterm-top-clip 从顶部裁掉；容器自己的规则不带 padding', () => {
    const onXterm = declarationsOf(globalCss, '.term-inner .xterm')
    if (onXterm === null) throw new Error('global.css 里找不到 .term-inner .xterm 规则')
    const { top, right, bottom, left } = paddingOf(onXterm)
    expect(top).toBe(0)
    expect(bottom).toBe(4)
    // 左 8px 与 overviewRuler 滚动条预留对称；右侧 padding 留 0，滚动条槽自己占 8px
    expect(left).toBe(8)
    expect(right).toBe(0)
    expectTopClipRules(onXterm)

    // 样式表里若有 .term-inner 自己的规则，不得再声明 padding；LeafPane 内联样式也不再带 padding
    const onContainer = declarationsOf(globalCss, '.term-inner')
    if (onContainer !== null) expect(onContainer).not.toMatch(/padding/)
  })

  it('驾驶舱：留白（左 8px、底 > 0）都在 .xterm 上、顶部不留白，容器不带 padding', () => {
    const onXterm = declarationsOf(cockpitCss, '.ck-term-inner .xterm')
    if (onXterm === null) throw new Error('cockpit.css 里找不到 .ck-term-inner .xterm 规则')
    const { top, right, bottom, left } = paddingOf(onXterm)
    expect(top).toBe(0)
    expect(bottom).toBeGreaterThan(0)
    expect(left).toBe(8)
    expect(right).toBe(0)
    expectTopClipRules(onXterm)

    const onContainer = declarationsOf(cockpitCss, '.ck-term-inner')
    if (onContainer !== null) expect(onContainer).not.toMatch(/padding/)
  })
})
