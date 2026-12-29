/**
 * 终端矩形（块）选择：Option/Alt 拖选按列取字，适合 docker ps / kubectl get 等表格输出。
 * 选区坐标用缓冲区绝对行号（0 基）与列号（end 排他）。
 */
import { create } from 'zustand'
import type { IBuffer } from '@xterm/xterm'

export interface BlockSelection {
  startRow: number
  /** 排他 */
  endRow: number
  startCol: number
  /** 排他 */
  endCol: number
}

interface BlockSelectionState {
  selections: Record<string, BlockSelection | null>
  setSelection: (key: string, sel: BlockSelection) => void
  clear: (key: string) => void
}

export const useTerminalBlockSelectionStore = create<BlockSelectionState>((set) => ({
  selections: {},
  setSelection: (key, sel) => {
    set(s => ({ selections: { ...s.selections, [key]: sel } }))
  },
  clear: (key) => {
    set(s => {
      if (!s.selections[key]) return s
      const next = { ...s.selections }
      delete next[key]
      return { selections: next }
    })
  },
}))

export function getBlockSelection(key: string): BlockSelection | null {
  return useTerminalBlockSelectionStore.getState().selections[key] ?? null
}

export function setBlockSelection(key: string, sel: BlockSelection): void {
  useTerminalBlockSelectionStore.getState().setSelection(key, sel)
}

export function clearBlockSelection(key: string): void {
  useTerminalBlockSelectionStore.getState().clear(key)
}

/** 按列提取矩形选区文本：逐行取 [startCol, endCol)，行尾空白裁掉 */
export function blockSelectionText(buffer: IBuffer, sel: BlockSelection): string {
  if (sel.endRow <= sel.startRow || sel.endCol <= sel.startCol) return ''
  const rows: string[] = []
  for (let y = sel.startRow; y < sel.endRow; y++) {
    const line = buffer.getLine(y)
    if (!line) {
      rows.push('')
      continue
    }
    const to = Math.min(sel.endCol, line.length)
    let text = ''
    for (let x = sel.startCol; x < to; x++) {
      const cell = line.getCell(x)
      if (!cell) continue
      if (cell.getWidth() === 0) continue
      text += cell.getChars() || ' '
      if (cell.getWidth() === 2) x++
    }
    rows.push(text.replace(/[ \t]+$/, ''))
  }
  return rows.join('\n')
}

// ===== 供 useTerminalInit 登记终端相关的清理回调（滚动/订阅清理随会话销毁） =====
const cleanupMap = new Map<string, () => void>()

export function registerBlockSelectionCleanup(key: string, cleanup: () => void): void {
  cleanupMap.get(key)?.()
  cleanupMap.set(key, cleanup)
}

export function disposeBlockSelection(key: string): void {
  cleanupMap.get(key)?.()
  cleanupMap.delete(key)
  clearBlockSelection(key)
}
