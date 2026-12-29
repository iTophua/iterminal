/**
 * 从终端输出里的容器 ID 跳到 Docker 面板看日志：请求先存在这里，
 * DockerPanel 打开或挂载后消费（经典布局右侧浮层与驾驶舱工具抽屉共用同一组件）。
 */
import { create } from 'zustand'

export interface DockerLogFocusRequest {
  connectionId: string
  containerId: string
  nonce: number
}

interface DockerFocusStoreState {
  request: DockerLogFocusRequest | null
  requestContainerLogs: (connectionId: string, containerId: string) => void
  /** 传 nonce 时只清对应请求，避免旧的清理动作把新请求清掉 */
  clearRequest: (nonce?: number) => void
}

let seq = 0

export const useDockerFocusStore = create<DockerFocusStoreState>((set) => ({
  request: null,
  requestContainerLogs: (connectionId, containerId) => {
    seq += 1
    set({ request: { connectionId, containerId, nonce: seq } })
  },
  clearRequest: (nonce) => {
    set(s => {
      if (!s.request) return s
      if (nonce !== undefined && s.request.nonce !== nonce) return s
      return { request: null }
    })
  },
}))
