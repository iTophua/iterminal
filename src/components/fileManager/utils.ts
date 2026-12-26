/**
 * 文件管理工具函数
 */

/**
 * 格式化文件大小
 */
export function formatSize(bytes: number): string {
  if (bytes === 0) return '-'
  const k = 1024
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = Math.floor(Math.log(bytes) / Math.log(k))
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i]
}

/**
 * 判断是否为压缩文件
 */
export function isCompressedFile(fileName: string): boolean {
  const lowerName = fileName.toLowerCase()
  return (
    lowerName.endsWith('.tar.gz') ||
    lowerName.endsWith('.tgz') ||
    lowerName.endsWith('.tar.bz2') ||
    lowerName.endsWith('.tbz2') ||
    lowerName.endsWith('.tar.xz') ||
    lowerName.endsWith('.txz') ||
    lowerName.endsWith('.tar') ||
    lowerName.endsWith('.zip') ||
    lowerName.endsWith('.gz') ||
    lowerName.endsWith('.bz2') ||
    lowerName.endsWith('.xz')
  )
}

/**
 * 获取文件扩展名
 */
export function getFileExtension(fileName: string): string {
  const lastDot = fileName.lastIndexOf('.')
  if (lastDot === -1 || lastDot === 0) return ''
  return fileName.substring(lastDot + 1).toLowerCase()
}

/**
 * 获取父目录路径
 */
export function getParentPath(path: string): string {
  const lastSlash = path.lastIndexOf('/')
  if (lastSlash <= 0) return '/'
  return path.substring(0, lastSlash)
}

/**
 * 获取文件名
 */
export function getFileName(path: string): string {
  const lastSlash = path.lastIndexOf('/')
  return path.substring(lastSlash + 1)
}

/**
 * 拼接路径
 */
export function joinPath(...parts: string[]): string {
  return parts
    .map((part, index) => {
      if (index === 0) {
        return part.replace(/\/+$/, '')
      }
      return part.replace(/^\/+|\/+$/g, '')
    })
    .filter(Boolean)
    .join('/')
}

/**
 * 生成唯一任务 ID
 */
export function generateTaskId(): string {
  return Date.now().toString() + Math.random().toString(36).substring(2, 11)
}

/** 压缩对话框固定的输出后缀（Input 上以 suffix 装饰展示，不再写进输入框文本） */
export const COMPRESS_SUFFIX = '.tar.gz'

/**
 * 去掉末尾的 .tar.gz（大小写不敏感），用于压缩对话框回填基础名。
 * 输入框右侧已经用 suffix 展示了 .tar.gz，回填里再带一个就会看到两次后缀。
 */
export function stripCompressSuffix(name: string, suffix: string = COMPRESS_SUFFIX): string {
  const trimmed = name.trim()
  if (!trimmed) return ''
  if (trimmed.toLowerCase().endsWith(suffix)) {
    return trimmed.slice(0, trimmed.length - suffix.length).trim()
  }
  return trimmed
}

/**
 * 把用户在压缩对话框里输入的名字拼成最终输出文件名：
 * 不管用户有没有自己写 .tar.gz（大小写都可能），都只保留一个后缀。
 * 只输入了后缀、没有基础名时返回空串，由调用方提示用户补名称。
 */
export function buildCompressFileName(input: string, suffix: string = COMPRESS_SUFFIX): string {
  const base = stripCompressSuffix(input, suffix)
  if (!base) return ''
  return base + suffix
}

/**
 * 事件目标是否是可编辑控件（输入框 / 文本域 / 下拉 / contentEditable）。
 * 文件列表的键盘快捷键挂在整个容器上，焦点在输入框里时不能再抢 Enter / Backspace / F2。
 */
export function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false
  const el = target as { tagName?: string; isContentEditable?: boolean }
  const tag = (el.tagName || '').toUpperCase()
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable === true
}

/** 是否 macOS（mac 键盘上主删除键发的是 Backspace，也要能触发删除确认） */
export function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '')
}

export type FileListShortcut = 'open' | 'delete' | 'rename' | 'clear-selection' | null

/**
 * 文件列表快捷键映射（与右键菜单动作一致）：
 * Enter 打开 / Delete（mac 上 Backspace 也算）删除 / F2 重命名 / Escape 取消选择。
 * 焦点在输入框里或带了修饰键时不处理，避免影响输入与系统快捷键。
 */
export function resolveFileListShortcut(
  key: string,
  opts: { isMac?: boolean; editable?: boolean; hasModifier?: boolean } = {},
): FileListShortcut {
  if (opts.editable || opts.hasModifier) return null
  switch (key) {
    case 'Enter':
      return 'open'
    case 'Delete':
      return 'delete'
    case 'Backspace':
      return (opts.isMac ?? isMacPlatform()) ? 'delete' : null
    case 'F2':
      return 'rename'
    case 'Escape':
      return 'clear-selection'
    default:
      return null
  }
}
