/**
 * 从终端输出里的 IP:端口 点「创建端口转发」时的预填请求：
 * 打开端口转发面板后由 PortForwardPanel 消费，直接弹出新建窗口并把远程主机/端口填好。
 */
import { create } from 'zustand'

export interface PortForwardDraftRequest {
  connectionId: string
  host: string
  port: number
  nonce: number
}

interface PortForwardDraftStoreState {
  draft: PortForwardDraftRequest | null
  requestDraft: (connectionId: string, host: string, port: number) => void
  clearDraft: (nonce?: number) => void
}

let seq = 0

export const usePortForwardDraftStore = create<PortForwardDraftStoreState>((set) => ({
  draft: null,
  requestDraft: (connectionId, host, port) => {
    seq += 1
    set({ draft: { connectionId, host, port, nonce: seq } })
  },
  clearDraft: (nonce) => {
    set(s => {
      if (!s.draft) return s
      if (nonce !== undefined && s.draft.nonce !== nonce) return s
      return { draft: null }
    })
  },
}))
