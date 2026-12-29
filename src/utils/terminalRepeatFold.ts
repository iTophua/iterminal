/**
 * 重复日志行折叠：把连续完全相同（逐字符一致、非空）的逻辑行归成一组，
 * 只在终端显示层折叠（盖住重复行并标 ×N），不改 xterm 缓冲区，原文仍可展开/复制/搜索。
 */
import type { IBuffer } from '@xterm/xterm'

export interface LogicalLine {
  startRow: number
  endRow: number
  text: string
}

export interface RepeatRun {
  key: string
  text: string
  count: number
  lines: LogicalLine[]
}

export interface FoldSegment {
  run: RepeatRun
  /** 折叠时覆盖的行范围（含两端，已裁到视口内且不盖住光标行） */
  coverStartRow: number
  coverEndRow: number
  /** 展开时右侧 ×N 徽标所在行 */
  badgeRow: number
}

/** 把缓冲区按逻辑行拆分（软换行拼成一行），记录每条逻辑行占用的缓冲行范围 */
export function collectLogicalLines(buffer: IBuffer): LogicalLine[] {
  const lines: LogicalLine[] = []
  for (let i = 0; i < buffer.length; i++) {
    const line = buffer.getLine(i)
    if (!line) continue
    const text = line.translateToString(true)
    if (line.isWrapped && lines.length > 0) {
      const prev = lines[lines.length - 1]
      prev.endRow = i
      prev.text += text
      continue
    }
    lines.push({ startRow: i, endRow: i, text })
  }
  return lines
}

/** 找出连续重复的非空逻辑行；出现至少 2 次才成组 */
export function findRepeatRuns(lines: LogicalLine[]): RepeatRun[] {
  const runs: RepeatRun[] = []
  let i = 0
  while (i < lines.length) {
    const text = lines[i].text
    if (!text.trim()) {
      i++
      continue
    }
    let j = i + 1
    while (j < lines.length && lines[j].text === text) j++
    if (j - i >= 2) {
      const group = lines.slice(i, j)
      runs.push({
        key: `${group[0].startRow}:${text.length}:${text.slice(0, 60)}`,
        text,
        count: group.length,
        lines: group,
      })
    }
    i = j
  }
  return runs
}

/**
 * 计算当前视口里需要画的折叠段：
 * - 保留每条重复组的首行（若首行不在视口内，则从视口顶部整段盖住）；
 * - 覆盖范围不越过视口底部，也不盖住光标所在行（保证输入行始终可见）；
 * - 宽字符/软换行不影响，因为按逻辑行的缓冲行范围来盖。
 */
export function computeFoldSegments(
  runs: RepeatRun[],
  viewportY: number,
  rows: number,
  cursorRow: number,
): FoldSegment[] {
  const viewEnd = viewportY + rows - 1
  const segments: FoldSegment[] = []
  for (const run of runs) {
    const first = run.lines[0]
    const last = run.lines[run.lines.length - 1]
    const coverStartRow = Math.max(first.endRow + 1, viewportY)
    const coverEndRow = Math.min(last.endRow, viewEnd, cursorRow - 1)
    if (coverStartRow > coverEndRow) continue
    const badgeRow = Math.max(first.startRow, viewportY)
    if (badgeRow > viewEnd) continue
    segments.push({ run, coverStartRow, coverEndRow, badgeRow })
  }
  return segments
}
