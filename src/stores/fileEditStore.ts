import { create } from 'zustand'

/** 终端路径链接请求 FileManagerPanel 打开远程编辑器并定位到行列 */
export interface FileEditRequest {
  connectionId: string
  path: string
  line?: number
  column?: number
  nonce: number
}

interface FileEditState {
  request: FileEditRequest | null
  requestOpen: (connectionId: string, path: string, line?: number, column?: number) => void
  clear: (nonce: number) => void
}

let nonceSeed = 0

export const useFileEditStore = create<FileEditState>((set) => ({
  request: null,
  requestOpen: (connectionId, path, line, column) => {
    nonceSeed += 1
    set({ request: { connectionId, path, line, column, nonce: nonceSeed } })
  },
  clear: (nonce) => {
    set(s => (s.request?.nonce === nonce ? { request: null } : s))
  },
}))
