import { create } from 'zustand'
import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { useTerminalStore } from './terminalStore'
import { getAntdMessage, getAntdModal } from '../utils/antdApp'

const AUTO_DOWNLOAD_STORAGE_KEY = 'iterminal_auto_download_update'
/** 运行期间每隔这么久静默检查一次更新 */
const PERIODIC_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000
/** 窗口重新获得焦点时，距上次检查至少隔这么久才补查，避免频繁切窗口就打接口 */
const FOCUS_CHECK_MIN_INTERVAL_MS = 60 * 60 * 1000

export interface UpdateCheckResult {
  current_version: string
  latest_version: string
  has_update: boolean
  release_name: string
  release_notes: string
  published_at: string
  html_url: string
  /** 后台已经下载好、并且就是最新版本的那个更新包 */
  downloaded_file: string | null
}

/** 后台下载好的更新包 */
export interface CachedUpdate {
  version: string
  file_path: string
  file_size: number
}

export interface ReleaseNote {
  version: string
  tag_name: string
  name: string
  body: string
  published_at: string
  html_url: string
  is_prerelease: boolean
}

export interface ReleaseNotesPage {
  items: ReleaseNote[]
  page: number
  has_more: boolean
}

export interface UpdateDownloadProgress {
  version: string
  downloaded: number
  total: number
  percent: number
}

/**
 * unsupported：开发构建跑的是裸二进制，更新器替换不了，整个更新功能不启用
 */
export type UpdateStatus =
  | 'idle'
  | 'unsupported'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'ready'
  | 'installing'
  | 'up-to-date'
  | 'error'

interface CheckOptions {
  silent?: boolean
  /** 为 false 时只检查不触发后台下载（启动时判断有没有现成的包用） */
  autoDownload?: boolean
}

interface UpdateState {
  status: UpdateStatus
  updateInfo: UpdateCheckResult | null
  downloadedFile: string | null
  progress: UpdateDownloadProgress | null
  autoDownload: boolean
  error: string | null
  initialized: boolean
  /** 上次发起更新检查的时间；窗口聚焦补查按它节流 */
  lastCheckedAt: number

  setAutoDownload: (enabled: boolean) => void
  initOnStartup: () => Promise<void>
  checkUpdates: (options?: CheckOptions) => Promise<UpdateCheckResult | null>
  /** 下载更新包并缓存，返回是否已经有可安装的包 */
  downloadUpdate: (options?: { silent?: boolean }) => Promise<boolean>
  /** 需要的话先下载，然后安装并重启应用 */
  installNow: () => Promise<void>
}

function loadAutoDownload(): boolean {
  try {
    const saved = localStorage.getItem(AUTO_DOWNLOAD_STORAGE_KEY)
    if (saved === null) return true
    return saved === 'true'
  } catch {
    return true
  }
}

/** 重启会断开连接中的会话，有会话时先让用户确认 */
function confirmRestart(sessions: number, version: string): Promise<boolean> {
  return new Promise(resolve => {
    getAntdModal().confirm({
      title: `更新到 v${version} 并重启应用？`,
      content: `重启会断开 ${sessions} 个连接中的会话。更新包会自动安装，应用随后自动重启。`,
      okText: '立即更新',
      cancelText: '稍后',
      onOk: () => resolve(true),
      onCancel: () => resolve(false),
    })
  })
}

let progressUnlisten: UnlistenFn | null = null
/** 启动时挂的定时检查 / 聚焦补查；重新 init 时先摘掉旧的 */
let stopPeriodicChecks: (() => void) | null = null

export const useUpdateStore = create<UpdateState>((set, get) => {
  // 同一时刻只跑一个下载：后台静默下载进行中时用户点了「立即更新」，就等它下完
  let inflightDownload: Promise<boolean> | null = null

  const startDownload = async (silent: boolean): Promise<boolean> => {
    const info = get().updateInfo
    if (!info?.has_update) return false

    set({
      status: 'downloading',
      error: null,
      progress: { version: info.latest_version, downloaded: 0, total: 0, percent: 0 },
    })

    try {
      if (!progressUnlisten) {
        progressUnlisten = await listen<UpdateDownloadProgress>('update-download-progress', (event) => {
          set({ progress: event.payload })
        })
      }

      const cached = await invoke<CachedUpdate>('download_update')
      set({
        status: 'ready',
        downloadedFile: cached.file_path,
        progress: {
          version: cached.version,
          downloaded: cached.file_size,
          total: cached.file_size,
          percent: 100,
        },
        error: null,
      })
      if (!silent) {
        getAntdMessage().success(`v${cached.version} 已下载完成`)
      }
      return true
    } catch (err) {
      const errMsg = String(err)
      set({ status: 'error', error: errMsg, progress: null })
      if (!silent) {
        getAntdMessage().error(errMsg)
      }
      return false
    }
  }

  const installDownloadedOnStartup = async () => {
    const result = await get().checkUpdates({ silent: true, autoDownload: false })
    if (!result?.downloaded_file || get().status !== 'ready') return

    getAntdMessage().info(`正在更新到 v${result.latest_version}，应用马上重启`)
    set({ status: 'installing', error: null })
    try {
      // 装完应用会自己重启，正常走不到下一行
      await invoke('install_update', { automatic: true })
    } catch (err) {
      // 连续失败几次后后端会放弃并清掉缓存，之后只能手动更新
      console.warn('[updater] 启动自动安装失败:', err)
      set({ status: 'available', downloadedFile: null, error: String(err) })
    }
  }

  return {
    status: 'idle',
    updateInfo: null,
    downloadedFile: null,
    progress: null,
    autoDownload: loadAutoDownload(),
    error: null,
    initialized: false,
    lastCheckedAt: 0,

    setAutoDownload: (enabled: boolean) => {
      try {
        localStorage.setItem(AUTO_DOWNLOAD_STORAGE_KEY, String(enabled))
      } catch {
        // ignore storage error
      }
      set({ autoDownload: enabled })
    },

    initOnStartup: async () => {
      if (get().initialized) return
      stopPeriodicChecks?.()
      stopPeriodicChecks = null
      set({ initialized: true, lastCheckedAt: Date.now() })

      if (!(await invoke<boolean>('updates_enabled'))) {
        set({ status: 'unsupported' })
        return
      }

      // 1. 上次后台下载好的更新包：用户没点「立即更新」的话，这次启动自动装。
      //    赶在用户开始干活之前做，装完应用会自己重启
      try {
        await installDownloadedOnStartup()
      } catch (err) {
        console.warn('[updater] 启动自动安装失败:', err)
      }

      // 2. 运行期间定时静默检查；窗口重新获得焦点时按最小间隔补查一次。
      //    应用一直开着也能发现新版本，失败静默、不重复并发（checkUpdates 自己有状态保护）
      const onFocus = () => {
        if (Date.now() - get().lastCheckedAt < FOCUS_CHECK_MIN_INTERVAL_MS) return
        void get().checkUpdates({ silent: true })
      }
      let timer: number | undefined
      if (typeof window !== 'undefined') {
        timer = window.setInterval(() => {
          void get().checkUpdates({ silent: true })
        }, PERIODIC_CHECK_INTERVAL_MS)
        window.addEventListener('focus', onFocus)
        stopPeriodicChecks = () => {
          window.clearInterval(timer)
          window.removeEventListener('focus', onFocus)
        }
      }

      // 3. 延迟静默检查最新版本，避免抢占首屏启动资源
      setTimeout(() => {
        void get().checkUpdates({ silent: true })
      }, 3000)
    },

    checkUpdates: async (options) => {
      const silent = options?.silent ?? false
      if (['checking', 'downloading', 'installing'].includes(get().status)) {
        return get().updateInfo
      }

      set({ status: 'checking', error: null, lastCheckedAt: Date.now() })
      try {
        const result = await invoke<UpdateCheckResult>('check_for_updates')
        if (!result.has_update) {
          set({
            status: 'up-to-date',
            updateInfo: result,
            downloadedFile: null,
            progress: null,
            error: null,
          })
          if (!silent) {
            getAntdMessage().success(`当前已是最新版本 v${result.current_version}`)
          }
          return result
        }

        if (result.downloaded_file) {
          set({
            status: 'ready',
            updateInfo: result,
            downloadedFile: result.downloaded_file,
            progress: { version: result.latest_version, downloaded: 1, total: 1, percent: 100 },
            error: null,
          })
          return result
        }

        set({
          status: 'available',
          updateInfo: result,
          downloadedFile: null,
          progress: null,
          error: null,
        })

        // 开了自动下载就在后台下：下好的包点「立即更新」马上装，不点就下次启动装
        if (options?.autoDownload !== false && get().autoDownload) {
          void get().downloadUpdate({ silent: true })
        }
        return result
      } catch (err) {
        const errMsg = String(err)
        set({ status: 'error', error: errMsg })
        if (!silent) {
          getAntdMessage().error(errMsg)
        }
        return null
      }
    },

    downloadUpdate: (options) => {
      const silent = options?.silent ?? false
      if (get().downloadedFile) return Promise.resolve(true)
      if (!inflightDownload) {
        inflightDownload = startDownload(silent).finally(() => {
          inflightDownload = null
        })
      }
      return inflightDownload
    },

    installNow: async () => {
      const info = get().updateInfo
      if (!info?.has_update || get().status === 'installing') return

      // 还没下载好（或者用户关了自动下载）：先下载
      if (!(await get().downloadUpdate({ silent: false }))) return

      const sessions = useTerminalStore.getState().connectedConnections.length
      if (sessions > 0 && !(await confirmRestart(sessions, info.latest_version))) return

      set({ status: 'installing', error: null })
      try {
        // 装完应用会自己重启，正常走不到下一行
        await invoke('install_update', { automatic: false })
      } catch (err) {
        const errMsg = String(err)
        console.warn('[updater] 安装失败:', err)
        // 缓存可能已被后端清掉，下次点的时候重新下载
        set({ status: 'error', downloadedFile: null, error: errMsg })
        getAntdMessage().error(errMsg)
      }
    },
  }
})
