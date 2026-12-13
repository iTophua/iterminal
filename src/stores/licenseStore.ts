import { create } from 'zustand'
import { invoke } from '@tauri-apps/api/core'

export type LicenseType = 'Free' | 'Pro' | 'Enterprise'

export interface LicenseInfo {
  license_type: LicenseType
  expires_at: string | null
  features: string[]
  is_valid: boolean
  max_connections: number
  email: string | null
}

interface LicenseState {
  licenseInfo: LicenseInfo | null
  loading: boolean
  error: string | null

  fetchLicense: () => Promise<void>
  verifyLicense: (key: string) => Promise<boolean>
  clearLicense: () => Promise<void>
  isFeatureAvailable: (feature: string) => boolean
  getMaxConnections: () => number
}

/**
 * 开源全功能默认信息：不再区分 Free / Pro 入口，所有功能默认开放。
 */
const OPEN_SOURCE_ALL: LicenseInfo = {
  license_type: 'Pro',
  expires_at: null,
  features: ['*'],
  is_valid: true,
  max_connections: 999999,
  email: null,
}

export const useLicenseStore = create<LicenseState>((set) => ({
  licenseInfo: OPEN_SOURCE_ALL,
  loading: false,
  error: null,

  fetchLicense: async () => {
    set({ licenseInfo: OPEN_SOURCE_ALL, loading: false, error: null })
  },

  verifyLicense: async (key: string) => {
    set({ loading: true, error: null })
    try {
      await invoke<LicenseInfo>('verify_license', { key })
      set({ licenseInfo: OPEN_SOURCE_ALL, loading: false })
      return true
    } catch (e) {
      set({ loading: false, error: e as string })
      return false
    }
  },

  clearLicense: async () => {
    try {
      await invoke('clear_license')
      set({ licenseInfo: OPEN_SOURCE_ALL, error: null })
    } catch (e) {
      set({ error: e as string })
    }
  },

  isFeatureAvailable: () => true,

  getMaxConnections: () => 999999,
}))
