import { create } from 'zustand'

/** 多行命令编辑器的打开请求（由工具栏按钮 / 右键菜单 / 快捷键触发，Terminal 负责渲染浮层） */
interface MultiLineEditorState {
  targetKey: string | null
  open: (key: string) => void
  close: () => void
}

export const useMultiLineEditorStore = create<MultiLineEditorState>((set) => ({
  targetKey: null,
  open: (key) => set({ targetKey: key }),
  close: () => set({ targetKey: null }),
}))
