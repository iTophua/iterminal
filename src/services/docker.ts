import { invoke } from '@tauri-apps/api/core'

export interface ContainerInfo {
  id: string
  name: string
  image: string
  status: string
  /** running / exited / paused / ... */
  state: string
  /** 端口映射，可能为空 */
  ports: string | null
  createdAt: string | null
  // 资源占用（仅运行中容器有值）
  cpuPercent: string | null
  memUsage: string | null
  memPercent: string | null
  netIo: string | null
  blockIo: string | null
}

export interface ImageInfo {
  id: string
  repository: string
  tag: string
  size: string
  createdAt: string | null
}

export type ContainerAction = 'start' | 'stop' | 'restart' | 'kill' | 'remove'

/**
 * Docker 管理服务（复用 SSH 会话执行 docker 命令）。
 * 免费版功能。前提：远程服务器已装 docker 且当前用户有权限。
 */

/** 列出容器（不含资源占用，轻量快速）。
 *  同一连接的并发请求合并；成功后写缓存，供面板打开 / 悬停预取时先显示旧列表再后台刷新 */
export async function listContainers(connectionId: string, all = false): Promise<ContainerInfo[]> {
  const key = containerCacheKey(connectionId, all)
  const inflight = containersInflight.get(key)
  if (inflight) return inflight
  const request = invoke<ContainerInfo[]>('list_containers', { connectionId, all })
    .then(list => {
      containersCache.set(key, { list, at: Date.now() })
      return list
    })
    .finally(() => containersInflight.delete(key))
  containersInflight.set(key, request)
  return request
}

/** 悬停 Docker 图标时预取：已有 30 秒内的缓存就不重复跑 docker ps */
export function prefetchContainers(connectionId: string, all = false): Promise<ContainerInfo[]> {
  const key = containerCacheKey(connectionId, all)
  const cached = containersCache.get(key)
  if (cached && Date.now() - cached.at < CONTAINER_CACHE_TTL_MS) return Promise.resolve(cached.list)
  return listContainers(connectionId, all)
}

/** 面板首次挂载时先用缓存顶上，避免空列表等 docker ps */
export function getCachedContainers(connectionId: string, all = false): ContainerInfo[] | null {
  return containersCache.get(containerCacheKey(connectionId, all))?.list ?? null
}

const CONTAINER_CACHE_TTL_MS = 30_000
const containersCache = new Map<string, { list: ContainerInfo[]; at: number }>()
const containersInflight = new Map<string, Promise<ContainerInfo[]>>()

function containerCacheKey(connectionId: string, all: boolean): string {
  return `${connectionId}:${all ? 'all' : 'running'}`
}

/** 容器资源占用 map（容器名 → 指标）。独立拉取，避免每次列表轮询都跑昂贵的 stats */
export type ContainerStatsMap = Record<string, Partial<Pick<ContainerInfo, 'cpuPercent' | 'memUsage' | 'memPercent' | 'netIo' | 'blockIo'>>>

export async function listContainerStats(connectionId: string): Promise<ContainerStatsMap> {
  const json = await invoke<string>('list_container_stats', { connectionId })
  return JSON.parse(json) as ContainerStatsMap
}

/** 容器操作 */
export async function containerAction(
  connectionId: string,
  containerId: string,
  action: ContainerAction
): Promise<boolean> {
  return invoke<boolean>('container_action', { connectionId, containerId, action })
}

/** 容器日志（一次性，非流式） */
export async function containerLogs(
  connectionId: string,
  containerId: string,
  tail = 500
): Promise<string> {
  return invoke<string>('container_logs', { connectionId, containerId, tail })
}

/** 列出镜像 */
export async function listImages(connectionId: string): Promise<ImageInfo[]> {
  return invoke<ImageInfo[]>('list_images', { connectionId })
}

/** 删除镜像 */
export async function removeImage(connectionId: string, imageId: string): Promise<boolean> {
  return invoke<boolean>('remove_image', { connectionId, imageId })
}

/** 打开容器交互终端（docker exec -it），返回 shellId */
export async function getDockerShell(connectionId: string, containerId: string): Promise<string> {
  return invoke<string>('get_docker_shell', { connectionId, containerId })
}
