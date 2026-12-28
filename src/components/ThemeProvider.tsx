import { useEffect, useLayoutEffect, useMemo, type ReactNode } from 'react'
import { ConfigProvider, theme as antdTheme, App as AntdApp } from 'antd'
import type { AliasToken, SeedToken } from 'antd/es/theme/interface'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { setTheme as setAppTheme } from '@tauri-apps/api/app'
import { invoke } from '@tauri-apps/api/core'
import { useThemeStore, getSystemTheme } from '../stores/themeStore'
import { useTerminalStore } from '../stores/terminalStore'
import { readableOn, tintColor, themes } from '../styles/themes/app-themes'
import { COCKPIT_THEMES, buildCockpitThemeDefinition } from '../styles/themes/cockpit-themes'
import type { AppTheme, ThemeName, ThemeVariableSet } from '../types/theme'
import { setAntdAppInstances } from '../utils/antdApp'

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect

interface ThemeProviderProps {
  children: ReactNode
}

async function applyTauriTheme(theme: AppTheme | null) {
  try {
    await setAppTheme(theme)
  } catch (error) {
    console.warn('Failed to set app theme:', error)
  }
}

async function applyWindowBackground(color: string) {
  try {
    await invoke('set_window_background_color', { color })
  } catch (error) {
    console.warn('Failed to set window background:', error)
  }
}

/**
 * 应用主题到 DOM：
 * 1. 设置 data-theme / data-color-theme / data-material 属性
 * 2. 注入完整 CSS 变量集到 document.documentElement.style
 * 3. 清理上一主题遗留的变量
 */
function applyThemeToDOM(mode: AppTheme, colorTheme: ThemeName, variables: ThemeVariableSet) {
  const root = document.documentElement

  // 设置主题属性
  root.setAttribute('data-theme', mode)
  root.setAttribute('data-color-theme', colorTheme)

  // 注入材质属性
  const themeDef = themes[colorTheme]
  root.setAttribute('data-material', themeDef.material.name)

  // 注入所有 CSS 变量
  Object.entries(variables).forEach(([key, value]) => {
    root.style.setProperty(key, value)
  })
}

function disableTransitions() {
  document.documentElement.classList.add('theme-transitioning')
}

function enableTransitions() {
  document.documentElement.classList.remove('theme-transitioning')
}

function AntdStaticBridge() {
  const { modal, message } = AntdApp.useApp()
  useEffect(() => {
    setAntdAppInstances({ modal, message })
  }, [modal, message])
  return null
}

export function ThemeProvider({ children }: ThemeProviderProps) {
  const appTheme = useThemeStore(s => s.appTheme)
  const appThemeMode = useThemeStore(s => s.appThemeMode)
  const selectedTheme = useThemeStore(s => s.selectedTheme)
  const hydrate = useThemeStore(s => s.hydrate)
  const hydrated = useThemeStore(s => s.hydrated)
  const layoutMode = useTerminalStore(s => s.layoutMode)
  const cockpitThemeName = useTerminalStore(s => s.cockpitTheme)

  // 驾驶舱布局：默认「跟随应用主题」，整条主题管线（CSS 变量 / antd tokens / 窗口底色）直接走应用主题，
  // 明暗也跟随应用；选了专属预设主题（原力绿/极光/余烬）时由预设接管，沿用原来的暗色换肤。
  // 独立终端窗口（#/terminal-window）跟随布局设置：驾驶舱模式下同样由驾驶舱主题接管
  const cockpitActive = layoutMode === 'cockpit'
  const cockpitPresetActive = cockpitActive && cockpitThemeName !== 'follow'
  // 基础配色：模块级常量表按 selectedTheme 查表，同一个 selectedTheme 下引用稳定
  const baseThemeDef = themes[selectedTheme] ?? themes.default
  // memo：合成对象保持稳定引用，避免主题 effect 每次渲染重跑。
  // baseThemeDef 随 selectedTheme 查表得到，两者同进同退，依赖里写 baseThemeDef 即可
  const currentThemeDef = useMemo(
    () => cockpitPresetActive
      ? buildCockpitThemeDefinition(COCKPIT_THEMES[cockpitThemeName], baseThemeDef)
      : baseThemeDef,
    [cockpitPresetActive, cockpitThemeName, baseThemeDef]
  )
  const colorMode: AppTheme = cockpitPresetActive ? 'dark' : appTheme
  
  useIsomorphicLayoutEffect(() => {
    hydrate()
  }, [hydrate])
  
  useEffect(() => {
    if (!hydrated) return

    disableTransitions()
    applyThemeToDOM(colorMode, selectedTheme, currentThemeDef.colors[colorMode])
    void applyTauriTheme(appThemeMode === 'system' ? null : appTheme)

    const bgColor = currentThemeDef.colors[colorMode]['--color-bg-base']
    if (bgColor && bgColor.startsWith('#')) {
      void applyWindowBackground(bgColor)
    }

    const timer = requestAnimationFrame(() => {
      enableTransitions()
    })

    return () => {
      cancelAnimationFrame(timer)
      enableTransitions()
    }
  }, [appTheme, colorMode, appThemeMode, selectedTheme, hydrated, currentThemeDef, cockpitActive, cockpitThemeName])
  
  useEffect(() => {
    if (appThemeMode !== 'system') return
    
    let unlisten: (() => void) | null = null
    
    const handleThemeChange = (newTheme: AppTheme) => {
      disableTransitions()
      const themeDef = themes[selectedTheme] ?? themes.default
      applyThemeToDOM(newTheme, selectedTheme, themeDef.colors[newTheme])
      useThemeStore.setState({ appTheme: newTheme })

      const bgColor = themeDef.colors[newTheme]['--color-bg-base']
      if (bgColor && bgColor.startsWith('#')) {
        void applyWindowBackground(bgColor)
      }

      const state = useThemeStore.getState()
      localStorage.setItem('iterminal_theme', JSON.stringify({
        appThemeMode: state.appThemeMode,
        appTheme: newTheme,
        selectedTheme: state.selectedTheme,
        version: 3,
      }))
      requestAnimationFrame(enableTransitions)
    }

    const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)')
    const handleMediaQueryChange = (e: MediaQueryListEvent | MediaQueryList) => {
      const newTheme: AppTheme = e.matches ? 'dark' : 'light'
      const storeTheme = useThemeStore.getState().appTheme
      if (newTheme !== storeTheme) {
        handleThemeChange(newTheme)
      }
    }
    
    mediaQuery.addEventListener('change', handleMediaQueryChange)
    
    const setupListener = async () => {
      try {
        const mainWindow = getCurrentWindow()
        unlisten = await mainWindow.onThemeChanged(({ payload: theme }) => {
          const newTheme = theme
          const storeTheme = useThemeStore.getState().appTheme
          if (newTheme !== storeTheme) {
            handleThemeChange(newTheme)
          }
        })
      } catch {
        // 订阅不到系统主题变化（非 Tauri 环境或旧版本没有这个事件）时忽略，matchMedia 仍在兜底
      }
    }
    
    void setupListener()
    
    return () => {
      mediaQuery.removeEventListener('change', handleMediaQueryChange)
      if (unlisten) {
        unlisten()
      }
    }
  }, [appThemeMode, selectedTheme])

  // 跨窗口同步：主窗口切换主题后，新窗口通过 storage 事件更新 store
  useEffect(() => {
    const handleStorageChange = (e: StorageEvent) => {
      if (e.key !== 'iterminal_theme' || !e.newValue) return
      try {
        const data = JSON.parse(e.newValue)
        if (data.version !== 3) return
        const resolvedTheme = data.appThemeMode === 'system' ? getSystemTheme() : data.appThemeMode
        useThemeStore.setState({
          appThemeMode: data.appThemeMode,
          appTheme: resolvedTheme,
          selectedTheme: data.selectedTheme,
        })
      } catch {
        // 另一个窗口写入的主题数据损坏时忽略，保持当前主题
      }
    }
    window.addEventListener('storage', handleStorageChange)
    return () => window.removeEventListener('storage', handleStorageChange)
  }, [])
  
  const themeColors = currentThemeDef.colors[colorMode]
  const bgBase = themeColors['--color-bg-base']
  const bgContainer = themeColors['--color-bg-container']
  const bgElevated = themeColors['--color-bg-elevated']
  const colorText = themeColors['--color-text']
  const colorTextSecondary = themeColors['--color-text-secondary']
  const colorTextQuaternary = themeColors['--color-text-quaternary'] || (colorMode === 'dark' ? 'rgba(255,255,255,0.25)' : 'rgba(0,0,0,0.25)')
  const colorBorder = themeColors['--color-border']
  const colorBorderSecondary = themeColors['--color-border-secondary']
  // antd 与用 CSS 变量画的自定义元素共用同一组值，界面上不会同时出现两种主色
  const primary = currentThemeDef.antdPrimary[colorMode]
  const primaryHover = themeColors['--color-primary-hover']
  const primaryActive = themeColors['--color-primary-active']
  const success = themeColors['--color-success']
  const error = themeColors['--color-error']
  const warning = themeColors['--color-warning']
  const info = themeColors['--color-info']
  // 主色底上的文字色。同一模式下状态色和主色的明暗方向一致，实心的状态标签、角标也用它
  const inverse = themeColors['--color-text-inverse']

  // antd 的算法会按调色板给主色、状态色另取一档（文字档取得更浅）。这里在算法算完之后
  // 把这些值钉回主题给的，按钮、开关和自定义元素才是同一个颜色，链接也跟随主题
  const antdAlgorithm = useMemo(() => {
    const base = colorMode === 'dark' ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm
    return (seed: SeedToken): AliasToken => {
      // antd 的类型把算法返回值标成 MapToken，运行时其实带全部别名 token
      const token = base(seed) as AliasToken
      for (const [name, color] of Object.entries({ Success: success, Warning: warning, Error: error, Info: info })) {
        // 状态色的填充档和文字档都用主题给的值；浅底、描边取它自身的半透明
        Object.assign(token, {
          [`color${name}`]: color,
          [`color${name}Hover`]: color,
          [`color${name}Active`]: color,
          [`color${name}Text`]: color,
          [`color${name}TextHover`]: color,
          [`color${name}TextActive`]: color,
          [`color${name}Bg`]: tintColor(color, 0.1),
          [`color${name}BgHover`]: tintColor(color, 0.16),
          [`color${name}Border`]: tintColor(color, 0.3),
          [`color${name}BorderHover`]: tintColor(color, 0.45),
        })
      }
      // 只有 error 有的两个填充态
      Object.assign(token, {
        colorErrorBgFilledHover: tintColor(error, 0.1),
        colorErrorBgActive: tintColor(error, 0.16),
      })
      return {
        ...token,
        colorPrimary: primary,
        colorPrimaryHover: primaryHover,
        colorPrimaryActive: primaryActive,
        colorLink: primary,
        colorLinkHover: primaryHover,
        colorLinkActive: primaryActive,
        colorTextLightSolid: inverse,
      }
    }
  }, [colorMode, primary, primaryHover, primaryActive, success, warning, error, info, inverse])

  // 读取持久化的主题之前不渲染。必须放在所有 hook 之后，否则两次渲染的 hook 数量不一致
  if (!hydrated) {
    return null
  }

  return (
    <ConfigProvider
      theme={{
        algorithm: antdAlgorithm,
        token: {
          // 种子色：antd 内部按色板派生的零散颜色（预设色板等）从这里取色相。
          // 主色、状态色的填充/文字/浅底已在上面的算法里钉成主题给的值
          colorPrimary: primary,
          colorSuccess: success,
          colorWarning: warning,
          colorError: error,
          colorInfo: info,
          colorBgBase: bgBase,
          colorBgContainer: bgContainer,
          colorBgElevated: bgElevated,
          colorText: colorText,
          colorTextSecondary: colorTextSecondary,
          colorBorder: colorBorder,
          colorBorderSecondary: colorBorderSecondary,
          borderRadius: 6,
          borderRadiusSM: 4,
          borderRadiusLG: 10,
          fontSize: 13,
          fontSizeSM: 12,
          fontSizeLG: 14,
          motionDurationFast: '0.2s',
          motionDurationMid: '0.3s',
          motionDurationSlow: '0.4s',
        },
        components: {
          Tree: {
            nodeSelectedBg: `${primary}26`,
            nodeSelectedColor: colorMode === 'dark' ? '#fff' : 'rgba(0, 0, 0, 0.88)',
            directoryNodeSelectedBg: `${primary}26`,
            directoryNodeSelectedColor: colorMode === 'dark' ? '#fff' : 'rgba(0, 0, 0, 0.88)',
          },
          Tabs: {
            itemSelectedColor: primary,
            itemHoverColor: primaryHover,
            itemActiveColor: primary,
            inkBarColor: primary,
          },
          Card: {
            colorBgContainer: bgElevated,
            colorBorderSecondary: colorBorderSecondary,
            borderRadiusLG: 10,
            boxShadow: colorMode === 'dark'
              ? '0 4px 12px rgba(0, 0, 0, 0.3)'
              : '0 4px 12px rgba(0, 0, 0, 0.08)',
            boxShadowSecondary: colorMode === 'dark'
              ? '0 8px 24px rgba(0, 0, 0, 0.4)'
              : '0 8px 24px rgba(0, 0, 0, 0.12)',
          },
          Button: {
            borderRadius: 6,
            borderRadiusSM: 4,
            defaultBg: bgElevated,
            defaultColor: colorText,
            defaultBorderColor: colorBorder,
            defaultHoverBg: bgContainer,
            defaultHoverBorderColor: primary,
            defaultHoverColor: primaryHover,
            defaultActiveBg: bgBase,
            defaultActiveBorderColor: primaryActive,
            primaryShadow: `0 2px 8px ${primary}40`,
            // 实心按钮上的文字：按底色亮度选黑或白
            primaryColor: inverse,
            dangerColor: readableOn(error),
          },
          Input: {
            colorBgContainer: bgContainer,
            colorBorder: colorBorder,
            colorText: colorText,
            activeBorderColor: primary,
            hoverBorderColor: primaryHover,
            activeShadow: `0 0 0 2px ${primary}20`,
            borderRadius: 6,
          },
          Modal: {
            contentBg: bgContainer,
            headerBg: bgContainer,
            footerBg: bgContainer,
            titleColor: colorText,
            titleFontSize: 15,
            borderRadiusLG: 12,
            boxShadow: colorMode === 'dark'
              ? '0 20px 48px rgba(0, 0, 0, 0.5)'
              : '0 20px 48px rgba(0, 0, 0, 0.15)',
          },
          Menu: {
            itemBg: 'transparent',
            itemColor: colorTextSecondary,
            itemHoverBg: `${primary}10`,
            itemHoverColor: primary,
            itemSelectedBg: `${primary}15`,
            itemSelectedColor: primary,
            itemActiveBg: `${primary}08`,
            subMenuItemBg: 'transparent',
            itemBorderRadius: 6,
            itemMarginInline: 8,
            itemMarginBlock: 4,
          },
          Select: {
            colorBgContainer: bgContainer,
            colorBorder: colorBorder,
            colorText: colorText,
            activeBorderColor: primary,
            hoverBorderColor: primaryHover,
            activeOutlineColor: `${primary}20`,
            borderRadius: 6,
            optionSelectedBg: `${primary}18`,
            optionSelectedColor: colorText,
            optionActiveBg: `${primary}0D`,
            selectorBg: bgContainer,
          },
          Tag: {
            borderRadiusSM: 4,
            defaultBg: bgElevated,
            defaultColor: colorTextSecondary,
            borderRadius: 4,
          },
          Badge: {
            colorError: error,
            colorSuccess: success,
            colorWarning: warning,
            colorInfo: info,
          },
          Slider: {
            trackBg: primary,
            trackHoverBg: primaryHover,
            handleColor: primary,
            handleActiveColor: primaryActive,
            dotActiveBorderColor: primary,
            railBg: colorBorderSecondary,
            railHoverBg: colorBorder,
          },
          Switch: {
            colorPrimary: primary,
            colorPrimaryHover: primaryHover,
          },
          Tooltip: {
            colorBgSpotlight: colorMode === 'dark' ? '#2a2a2a' : '#333',
            colorTextLightSolid: '#fff',
            borderRadius: 6,
          },
          Divider: {
            colorSplit: colorBorderSecondary,
          },
          Drawer: {
            colorBgElevated: bgContainer,
            colorIcon: colorTextSecondary,
            colorIconHover: primary,
          },
          Dropdown: {
            colorBgElevated: bgElevated,
            controlItemBgHover: `${primary}10`,
            controlItemBgActive: `${primary}18`,
          },
          Spin: {
            colorPrimary: primary,
          },
          Progress: {
            colorInfo: primary,
            remainingColor: colorBorderSecondary,
          },
          Table: {
            colorBgContainer: bgContainer,
            colorFillAlter: bgElevated,
            colorFillContent: bgElevated,
            borderColor: colorBorder,
            headerBg: bgElevated,
            headerColor: colorText,
            headerSplitColor: colorBorder,
            rowHoverBg: `${primary}08`,
            rowSelectedBg: `${primary}12`,
            rowSelectedHoverBg: `${primary}18`,
            colorText: colorText,
            colorTextSecondary: colorTextSecondary,
            cellPaddingBlockSM: 4,
            cellPaddingInlineSM: 8,
          },
          Radio: {
            colorPrimary: primary,
            colorPrimaryHover: primaryHover,
            buttonCheckedBg: `${primary}20`,
            buttonSolidCheckedBg: primary,
            buttonSolidCheckedHoverBg: primaryHover,
            buttonSolidCheckedColor: inverse,
          },
          Checkbox: {
            colorPrimary: primary,
            colorPrimaryHover: primaryHover,
            colorPrimaryBorder: primary,
          },
          Upload: {
            colorPrimary: primary,
            colorPrimaryHover: primaryHover,
          },
          Skeleton: {
            color: colorBorderSecondary,
            colorGradientEnd: colorBorder,
          },
          Empty: {
            colorText: colorTextSecondary,
            colorTextDisabled: colorTextQuaternary,
          },
          App: {
            colorText: colorText,
            colorTextSecondary: colorTextSecondary,
          },
        },
      }}
    >
      <AntdApp>
        <AntdStaticBridge />
        {children}
      </AntdApp>
    </ConfigProvider>
  )
}
