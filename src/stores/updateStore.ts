import { create } from 'zustand'
import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { open } from '@tauri-apps/plugin-shell'
import { message } from 'antd'

const AUTO_DOWNLOAD_STORAGE_KEY = 'iterminal_auto_download_update'

export interface UpdateAsset {
  name: string
  download_url: string
  size: number
}

export interface UpdateCheckResult {
  current_version: string
  latest_version: string
  has_update: boolean
  release_name: string
  release_notes: string
  published_at: string
  html_url: string
  asset: UpdateAsset | null
  downloaded_file: string | null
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

export interface PendingUpdate {
  version: string
  file_path: string
  file_size: number
  downloaded_at: string
}

export interface UpdateDownloadProgress {
  version: string
  downloaded: number
  total: number
  percent: number
}

export type UpdateStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'ready'
  | 'up-to-date'
  | 'error'

interface UpdateState {
  status: UpdateStatus
  updateInfo: UpdateCheckResult | null
  downloadedFile: string | null
  progress: UpdateDownloadProgress | null
  autoDownload: boolean
  error: string | null
  initialized: boolean

  setAutoDownload: (enabled: boolean) => void
  initOnStartup: () => Promise<void>
  checkUpdates: (options?: { silent?: boolean }) => Promise<UpdateCheckResult | null>
  downloadUpdate: (options?: { installAfterDownload?: boolean; silent?: boolean }) => Promise<void>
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

let progressUnlisten: UnlistenFn | null = null

export const useUpdateStore = create<UpdateState>((set, get) => ({
  status: 'idle',
  updateInfo: null,
  downloadedFile: null,
  progress: null,
  autoDownload: loadAutoDownload(),
  error: null,
  initialized: false,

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
    set({ initialized: true })

    // 1. 若上次已静默下载好新版本，启动时自动打开安装包完成更新
    try {
      const pending = await invoke<PendingUpdate | null>('get_pending_update')
      if (pending) {
        set({ downloadedFile: pending.file_path, status: 'ready' })
        try {
          await invoke('install_downloaded_update', { filePath: pending.file_path })
          message.info(`已自动打开新版本 v${pending.version} 安装包，请按提示完成更新`)
        } catch (err) {
          console.warn('[updater] 启动自动安装失败:', err)
        }
      }
    } catch (err) {
      console.warn('[updater] 检查待更新包失败:', err)
    }

    // 2. 延迟静默检查最新版本，避免抢占首屏启动资源
    setTimeout(() => {
      void get().checkUpdates({ silent: true })
    }, 3000)
  },

  checkUpdates: async (options) => {
    const silent = options?.silent ?? false
    if (get().status === 'checking' || get().status === 'downloading') {
      return get().updateInfo
    }

    set({ status: 'checking', error: null })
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
          message.success(`当前已是最新版本 v${result.current_version}`)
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

      // 开启了自动下载：静默后台下载，下次启动自动更新（用户也可随时手动点立即更新）
      if (get().autoDownload && result.asset) {
        void get().downloadUpdate({ installAfterDownload: false, silent: true })
      }
      return result
    } catch (err) {
      const errMsg = String(err)
      set({ status: 'error', error: errMsg })
      if (!silent) {
        message.error(errMsg)
      }
      return null
    }
  },

  downloadUpdate: async (options) => {
    const installAfterDownload = options?.installAfterDownload ?? false
    const silent = options?.silent ?? false
    const info = get().updateInfo
    if (!info || !info.has_update) return

    // 若已下载完成且要求立即安装，直接安装
    const existing = get().downloadedFile
    if (existing && installAfterDownload) {
      await get().installNow()
      return
    }

    if (!info.asset) {
      if (!silent) {
        message.info('未找到当前平台的直接安装包，已为你打开发布页')
        await open(info.html_url).catch(() => {})
      }
      return
    }

    if (get().status === 'downloading') return

    set({
      status: 'downloading',
      error: null,
      progress: {
        version: info.latest_version,
        downloaded: 0,
        total: info.asset.size,
        percent: 0,
      },
    })

    try {
      if (!progressUnlisten) {
        progressUnlisten = await listen<UpdateDownloadProgress>('update-download-progress', (event) => {
          set({ progress: event.payload })
        })
      }

      const filePath = await invoke<string>('download_update', {
        version: info.latest_version,
        downloadUrl: info.asset.download_url,
        fileName: info.asset.name,
        expectedSize: info.asset.size,
      })

      set({
        status: 'ready',
        downloadedFile: filePath,
        progress: {
          version: info.latest_version,
          downloaded: info.asset.size,
          total: info.asset.size,
          percent: 100,
        },
        error: null,
      })

      if (installAfterDownload) {
        await get().installNow()
      } else if (!silent) {
        message.success(`v${info.latest_version} 已下载完成，下次启动将自动更新，或点击「立即更新」`)
      }
    } catch (err) {
      const errMsg = String(err)
      set({ status: 'error', error: errMsg })
      if (!silent) {
        message.error(errMsg)
      }
    }
  },

  installNow: async () => {
    const filePath = get().downloadedFile
    const info = get().updateInfo
    if (!filePath) {
      // 尚未下载时，触发立即下载并在完成后自动安装
      await get().downloadUpdate({ installAfterDownload: true, silent: false })
      return
    }

    try {
      await invoke('install_downloaded_update', { filePath })
      message.success(
        info?.latest_version
          ? `已打开 v${info.latest_version} 安装包，请按提示完成更新`
          : '已打开安装包，请按提示完成更新'
      )
    } catch (err) {
      message.error(String(err))
    }
  },
}))
