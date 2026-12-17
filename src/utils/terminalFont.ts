/**
 * 应用自带的等宽字体 Maple Mono（src/assets/fonts，SIL Open Font License 1.1）。
 * 随安装包一起下发，不依赖本机有没有装，所以它既是默认字体，也是所选字体缺失时的第一个回落。
 */
export const BUNDLED_FONT_FAMILY = 'Maple Mono'

/** 终端用的字体栈：所选字体在前，之后依次回落；自带字体（拉丁版 Maple Mono）缺中文，明确排上各平台的黑体，避免回退到衬线字体 */
export function terminalFontStack(family: string): string {
  return `"${family}", "${BUNDLED_FONT_FAMILY}", Menlo, Monaco, "Courier New", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", monospace`
}

/** 把自带字体并进系统字体列表：排在最前；本机装了同名字体时只留一个 */
export function withBundledFont(fonts: string[]): string[] {
  const bundled = BUNDLED_FONT_FAMILY.toLowerCase()
  return [BUNDLED_FONT_FAMILY, ...fonts.filter(f => f.trim().toLowerCase() !== bundled)]
}

const FONT_LOAD_TIMEOUT_MS = 2000
let bundledFontReady: Promise<void> | null = null

/**
 * 等自带字体加载完再创建终端。
 *
 * xterm 在创建时按字体量字符格子的宽高；字体还没加载完就去量，量到的是回落字体的尺寸，
 * 等字体加载完、已经画出来的内容就对不齐了。字体是本地资源，正常几毫秒就完成。
 * 加载不了（或特别慢）也不能把终端卡死：最多等一小会儿就放行，之后按回落字体显示。
 */
export function ensureBundledFontLoaded(): Promise<void> {
  if (!bundledFontReady) {
    bundledFontReady = loadBundledFont()
  }
  return bundledFontReady
}

function loadBundledFont(): Promise<void> {
  // 测试环境（jsdom）没有 FontFaceSet，没有就直接放行
  const fonts = typeof document !== 'undefined' ? document.fonts : undefined
  if (!fonts || typeof fonts.load !== 'function') return Promise.resolve()

  const family = `"${BUNDLED_FONT_FAMILY}"`
  return new Promise(resolve => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const done = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve()
    }
    timer = setTimeout(done, FONT_LOAD_TIMEOUT_MS)
    // 可变字重字体是一个文件，按常规和粗体各请求一次，等它解码完再用
    Promise.all([fonts.load(`14px ${family}`), fonts.load(`bold 14px ${family}`)])
      .catch(err => console.warn('[terminalFont] 内置字体加载失败，按回落字体显示:', err))
      .then(done)
  })
}
