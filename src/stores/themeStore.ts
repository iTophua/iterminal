import { create } from 'zustand'
import type { AppTheme, AppThemeMode, ThemeName, ThemePersistData } from '../types/theme'
import { themes } from '../styles/themes/app-themes'

const STORAGE_KEY = 'iterminal_theme'
const CURRENT_VERSION = 3

const VALID_THEMES = Object.keys(themes) as ThemeName[]

function isValidTheme(name: string): name is ThemeName {
  return VALID_THEMES.includes(name as ThemeName)
}

export const getSystemTheme = (): AppTheme => {
  if (typeof window !== 'undefined' && window.matchMedia) {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  }
  return 'dark'
}

const loadPersistedTheme = (): ThemePersistData | null => {
  try {
    const saved = localStorage.getItem(STORAGE_KEY)
    if (saved) {
      const parsed = JSON.parse(saved)
      if (parsed.version === CURRENT_VERSION || parsed.version === 2 || parsed.version === 1) {
        if (parsed.version === 1 && parsed.appTheme) {
          return {
            appThemeMode: parsed.appTheme,
            appTheme: parsed.appTheme,
            selectedTheme: 'default',
            version: CURRENT_VERSION,
          }
        }
        if (parsed.version === 2) {
          return {
            ...parsed,
            selectedTheme: (parsed.selectedTheme as ThemeName) || 'default',
            version: CURRENT_VERSION,
          }
        }
        return parsed
      }
    }
  } catch {
    // localStorage 不可用或保存的主题数据损坏时当作没有保存过主题，用默认值
  }
  return null
}

const persistTheme = (data: ThemePersistData) => {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data))
  } catch {
    // 写入失败（被禁用 / 配额已满）只影响下次启动的主题恢复，忽略
  }
}

interface ThemeState {
  appThemeMode: AppThemeMode
  appTheme: AppTheme
  selectedTheme: ThemeName
  hydrated: boolean
  
  setAppThemeMode: (mode: AppThemeMode) => void
  setSelectedTheme: (theme: ThemeName) => void
  hydrate: () => void
  updateSystemTheme: () => void
}

export const useThemeStore = create<ThemeState>((set, get) => ({
  appThemeMode: 'system',
  appTheme: getSystemTheme(),
  selectedTheme: 'default',
  hydrated: false,
  
  setAppThemeMode: (mode) => {
    const resolvedTheme = mode === 'system' ? getSystemTheme() : mode
    set({ appThemeMode: mode, appTheme: resolvedTheme })
    const state = get()
    persistTheme({
      appThemeMode: mode,
      appTheme: resolvedTheme,
      selectedTheme: state.selectedTheme,
      version: CURRENT_VERSION,
    })
  },
  
  setSelectedTheme: (theme) => {
    const validTheme = isValidTheme(theme) ? theme : 'default'
    set({ selectedTheme: validTheme })
    const state = get()
    persistTheme({
      appThemeMode: state.appThemeMode,
      appTheme: state.appTheme,
      selectedTheme: validTheme,
      version: CURRENT_VERSION,
    })
  },
  
  hydrate: () => {
    if (get().hydrated) return
    
    const persisted = loadPersistedTheme()
    if (persisted) {
      const resolvedTheme = persisted.appThemeMode === 'system' 
        ? getSystemTheme() 
        : (persisted.appThemeMode || persisted.appTheme)
      const theme = isValidTheme(persisted.selectedTheme) ? persisted.selectedTheme : 'default'
      set({
        appThemeMode: persisted.appThemeMode || persisted.appTheme,
        appTheme: resolvedTheme,
        selectedTheme: theme,
        hydrated: true,
      })
    } else {
      set({
        appThemeMode: 'system',
        appTheme: getSystemTheme(),
        selectedTheme: 'default',
        hydrated: true,
      })
    }
  },
  
  updateSystemTheme: () => {
    const state = get()
    if (state.appThemeMode === 'system') {
      const newTheme = getSystemTheme()
      if (newTheme !== state.appTheme) {
        set({ appTheme: newTheme })
        persistTheme({
          appThemeMode: state.appThemeMode,
          appTheme: newTheme,
          selectedTheme: state.selectedTheme,
          version: CURRENT_VERSION,
        })
      }
    }
  },
}))
