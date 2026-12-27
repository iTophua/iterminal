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

/** 四值 padding 简写（上 右 下 左）里的上、下 */
function verticalPaddingOf(declarations: string): { top: number; bottom: number } {
  // 右、左可以是 0（不带单位）
  const side = '(?:\\d+px|0)'
  const match = declarations.match(new RegExp(`padding:\\s*(\\d+)px\\s+${side}\\s+(\\d+)px\\s+${side}\\s*!important`))
  if (!match) throw new Error(`不是四值 padding 简写: ${declarations.trim()}`)
  return { top: Number(match[1]), bottom: Number(match[2]) }
}

describe('终端留白规则', () => {
  it('经典布局：上下留白在 .xterm 上，容器自己的规则不带 padding', () => {
    const onXterm = declarationsOf(globalCss, '.term-inner .xterm')
    expect(onXterm).toMatch(/padding:\s*4px 0\s*!important/)

    // 经典容器的左右留白写在 LeafPane 的内联样式里；样式表里若有 .term-inner 自己的规则，不得再声明 padding
    const onContainer = declarationsOf(globalCss, '.term-inner')
    if (onContainer !== null) expect(onContainer).not.toMatch(/padding/)
  })

  it('驾驶舱：.xterm 上下都留白（底部不留时最后一行会贴着窗口边框和圆角），容器不带 padding', () => {
    const onXterm = declarationsOf(cockpitCss, '.ck-term-inner .xterm')
    if (onXterm === null) throw new Error('cockpit.css 里找不到 .ck-term-inner .xterm 规则')
    const { top, bottom } = verticalPaddingOf(onXterm)
    expect(top).toBeGreaterThan(0)
    expect(bottom).toBeGreaterThan(0)

    const onContainer = declarationsOf(cockpitCss, '.ck-term-inner')
    if (onContainer !== null) expect(onContainer).not.toMatch(/padding/)
  })
})
