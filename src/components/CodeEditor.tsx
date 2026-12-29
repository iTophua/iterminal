import { useEffect, useRef, useState, useMemo, useCallback } from 'react'
import { EditorState, Compartment, type Extension } from '@codemirror/state'
import { EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, indentWithTab, insertNewlineAndIndent } from '@codemirror/commands'
import { indentOnInput, bracketMatching, foldGutter, indentUnit } from '@codemirror/language'
import { searchKeymap, highlightSelectionMatches } from '@codemirror/search'
import {
  autocompletion,
  completionKeymap,
  closeBrackets,
  closeBracketsKeymap,
} from '@codemirror/autocomplete'
import {
  highlightSpecialChars,
  drawSelection,
  rectangularSelection,
  crosshairCursor,
  dropCursor,
} from '@codemirror/view'
import { lintGutter } from '@codemirror/lint'
import { syntaxHighlighting, defaultHighlightStyle } from '@codemirror/language'
import { oneDark } from '@codemirror/theme-one-dark'
import { useThemeStore } from '../stores/themeStore'
import { useTerminalStore } from '../stores/terminalStore'
import { terminalFontStack } from '../utils/terminalFont'

// 语言包按需加载：启动时不 import 任何语言包，打开文件时按扩展名动态 import。
// 这样 vite 会把每个语言包拆成独立 chunk，降低 WebContent 空闲内存。
type LangLoader = () => Promise<Extension[]>
const langCache = new Map<string, Extension[]>()

// legacy 模式（StreamLanguage 封装）：每个模式显式 import，便于 vite 拆分 chunk
async function legacyLoad(mode: string): Promise<Extension[]> {
  const [{ StreamLanguage }, mod] = await Promise.all([
    import('@codemirror/language'),
    (async () => {
      switch (mode) {
        case 'shell': return (await import('@codemirror/legacy-modes/mode/shell')).shell
        case 'dockerFile': return (await import('@codemirror/legacy-modes/mode/dockerfile')).dockerFile
        case 'properties': return (await import('@codemirror/legacy-modes/mode/properties')).properties
        case 'nginx': return (await import('@codemirror/legacy-modes/mode/nginx')).nginx
        case 'diff': return (await import('@codemirror/legacy-modes/mode/diff')).diff
        case 'toml': return (await import('@codemirror/legacy-modes/mode/toml')).toml
        default: return null
      }
    })(),
  ])
  if (!mod) return []
  return [StreamLanguage.define(mod)]
}

// 扩展名 → 动态加载函数 的映射表
const LANG_LOADERS: Record<string, LangLoader> = {
  // 原生语言包
  json: async () => [await import('@codemirror/lang-json').then(m => m.json())],
  yaml: async () => [await import('@codemirror/lang-yaml').then(m => m.yaml())],
  yml: async () => [await import('@codemirror/lang-yaml').then(m => m.yaml())],
  html: async () => [await import('@codemirror/lang-html').then(m => m.html())],
  htm: async () => [await import('@codemirror/lang-html').then(m => m.html())],
  css: async () => [await import('@codemirror/lang-css').then(m => m.css())],
  scss: async () => [await import('@codemirror/lang-css').then(m => m.css())],
  less: async () => [await import('@codemirror/lang-css').then(m => m.css())],
  js: async () => [await import('@codemirror/lang-javascript').then(m => m.javascript({ jsx: true }))],
  jsx: async () => [await import('@codemirror/lang-javascript').then(m => m.javascript({ jsx: true }))],
  mjs: async () => [await import('@codemirror/lang-javascript').then(m => m.javascript({ jsx: true }))],
  cjs: async () => [await import('@codemirror/lang-javascript').then(m => m.javascript({ jsx: true }))],
  ts: async () => [await import('@codemirror/lang-javascript').then(m => m.javascript({ jsx: true, typescript: true }))],
  tsx: async () => [await import('@codemirror/lang-javascript').then(m => m.javascript({ jsx: true, typescript: true }))],
  py: async () => [await import('@codemirror/lang-python').then(m => m.python())],
  sql: async () => [await import('@codemirror/lang-sql').then(m => m.sql())],
  md: async () => [await import('@codemirror/lang-markdown').then(m => m.markdown())],
  markdown: async () => [await import('@codemirror/lang-markdown').then(m => m.markdown())],
  php: async () => [await import('@codemirror/lang-php').then(m => m.php())],
  java: async () => [await import('@codemirror/lang-java').then(m => m.java())],
  rs: async () => [await import('@codemirror/lang-rust').then(m => m.rust())],
  go: async () => [await import('@codemirror/lang-go').then(m => m.go())],
  xml: async () => [await import('@codemirror/lang-xml').then(m => m.xml())],
  svg: async () => [await import('@codemirror/lang-xml').then(m => m.xml())],
  // legacy 模式（StreamLanguage 封装）
  sh: async () => legacyLoad('shell'),
  bash: async () => legacyLoad('shell'),
  zsh: async () => legacyLoad('shell'),
  dockerfile: async () => legacyLoad('dockerFile'),
  ini: async () => legacyLoad('properties'),
  conf: async () => legacyLoad('properties'),
  cfg: async () => legacyLoad('properties'),
  properties: async () => legacyLoad('properties'),
  env: async () => legacyLoad('properties'),
  nginx: async () => legacyLoad('nginx'),
  diff: async () => legacyLoad('diff'),
  patch: async () => legacyLoad('diff'),
  toml: async () => legacyLoad('toml'),
}

/** 根据文件名异步加载对应的 CodeMirror 语言扩展（带缓存） */
async function loadLanguageExtension(filename?: string): Promise<Extension[]> {
  if (!filename) return []
  const ext = filename.includes('.')
    ? filename.split('.').pop()!.toLowerCase()
    : filename.toLowerCase()
  if (langCache.has(ext)) return langCache.get(ext)!
  const loader = LANG_LOADERS[ext]
  if (!loader) return []
  const result = await loader()
  langCache.set(ext, result)
  return result
}

export interface CodeEditorHandle {
  view: EditorView | null
}

interface CodeEditorProps {
  value: string
  onChange?: (value: string) => void
  /** 文件名或扩展名，用于自动选择语法高亮 */
  language?: string
  readOnly?: boolean
  /** Cmd/Ctrl+S 回调 */
  onSave?: () => void
  /** 打开后定位到指定行/列（终端路径链接 file:line:col） */
  revealLine?: number
  revealColumn?: number
  /** 多行命令编辑器：Enter 触发发送，Shift+Enter 仍换行（普通文件编辑不传，Enter 默认换行） */
  onSubmit?: () => void
  style?: React.CSSProperties
}

/** 亮色主题：用项目 CSS 变量（字体由字体 Compartment 统一提供，跟随终端设置） */
const lightTheme = EditorView.theme({
  '&': {
    backgroundColor: 'var(--color-bg-container)',
    color: 'var(--color-text)',
    height: '100%',
  },
  '.cm-content': {
    caretColor: 'var(--color-primary)',
  },
  '.cm-gutters': {
    backgroundColor: 'var(--color-bg-container)',
    color: 'var(--color-text-quaternary)',
    border: 'none',
    borderRight: '1px solid var(--color-border)',
  },
  '.cm-activeLine': {
    backgroundColor: 'var(--color-fill)',
  },
  '.cm-activeLineGutter': {
    backgroundColor: 'var(--color-fill)',
    color: 'var(--color-text-secondary)',
  },
  '.cm-selectionBackground, ::selection': {
    backgroundColor: 'var(--color-primary)',
    opacity: '0.15',
  },
  '&.cm-focused .cm-selectionBackground': {
    backgroundColor: 'var(--color-primary)',
    opacity: '0.2',
  },
  '.cm-cursor': {
    borderLeftColor: 'var(--color-primary)',
  },
  '.cm-matchingBracket, .cm-nonmatchingBracket': {
    backgroundColor: 'var(--color-fill)',
    outline: '1px solid var(--color-border)',
  },
  '.cm-searchMatch': {
    backgroundColor: 'color-mix(in srgb, var(--color-warning) 32%, transparent)',
  },
  '.cm-searchMatch-selected': {
    backgroundColor: 'color-mix(in srgb, var(--color-warning) 55%, transparent)',
  },
  '.cm-foldPlaceholder': {
    backgroundColor: 'var(--color-fill)',
    border: 'none',
    color: 'var(--color-text-tertiary)',
  },
})

export default function CodeEditor({
  value,
  onChange,
  language,
  readOnly = false,
  onSave,
  revealLine,
  revealColumn,
  onSubmit,
  style,
}: CodeEditorProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<EditorView | null>(null)
  // 用 ref 存最新的 onChange/onSave，避免重建 editor。
  // 提交后同步即可：这两个 ref 只在用户输入 / 按快捷键触发的事件回调里读，那时已是最新值
  const onChangeRef = useRef(onChange)
  const onSaveRef = useRef(onSave)
  const onSubmitRef = useRef(onSubmit)
  useEffect(() => {
    onChangeRef.current = onChange
    onSaveRef.current = onSave
    onSubmitRef.current = onSubmit
  }, [onChange, onSave, onSubmit])

  const appTheme = useThemeStore(s => s.appTheme)
  const isDark = appTheme === 'dark'
  const terminalFontFamily = useTerminalStore(s => s.terminalSettings.fontFamily)

  // 语言扩展异步加载：打开文件时按扩展名动态 import 对应语言包（首次 <50ms，带缓存）
  const [langExtensions, setLangExtensions] = useState<Extension[]>([])
  useEffect(() => {
    let cancelled = false
    setLangExtensions([])
    void loadLanguageExtension(language).then(exts => {
      if (!cancelled) setLangExtensions(exts)
    })
    return () => { cancelled = true }
  }, [language])

  // 动态扩展各用一个 Compartment：语言包异步到达 / 主题 / 字体 / 只读变化时只 reconfigure，
  // 不销毁重建 EditorView —— 否则异步语言包一到就会把刚输入的内容、光标和撤销历史一起重置
  const compartments = useMemo(() => ({
    language: new Compartment(),
    theme: new Compartment(),
    font: new Compartment(),
    readOnly: new Compartment(),
  }), [])

  const themeExtension = useMemo<Extension>(() => (isDark ? oneDark : lightTheme), [isDark])

  // 编辑器字体跟随终端字体设置（内置 Maple Mono + 所选字体），字号统一 13px
  const fontExtension = useMemo<Extension>(() => {
    const fontFamily = terminalFontStack(terminalFontFamily)
    return EditorView.theme({
      '&': { fontSize: '13px' },
      '.cm-scroller': { fontFamily },
      '.cm-content': { fontFamily },
    })
  }, [terminalFontFamily])

  // 动态配置的最新值：外部整篇替换 value 时要用当前语言/主题/字体/只读重建 state
  // （提交后同步：本 effect 声明在下面各 effect 之前，同一轮提交里先执行，
  //   它们调用 buildExtensions 时读到的就是本轮渲染的值）
  const langExtensionsRef = useRef(langExtensions)
  const themeExtensionRef = useRef(themeExtension)
  const fontExtensionRef = useRef(fontExtension)
  const readOnlyRef = useRef(readOnly)
  useEffect(() => {
    langExtensionsRef.current = langExtensions
    themeExtensionRef.current = themeExtension
    fontExtensionRef.current = fontExtension
    readOnlyRef.current = readOnly
  }, [langExtensions, themeExtension, fontExtension, readOnly])

  const buildExtensions = useCallback((): Extension[] => [
    lineNumbers(),
    highlightActiveLineGutter(),
    foldGutter(),
    drawSelection(),
    dropCursor(),
    EditorState.allowMultipleSelections.of(true),
    indentOnInput(),
    indentUnit.of('  '),
    bracketMatching(),
    closeBrackets(),
    autocompletion(),
    rectangularSelection(),
    crosshairCursor(),
    highlightActiveLine(),
    highlightSelectionMatches(),
    highlightSpecialChars(),
    syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
    compartments.language.of(langExtensionsRef.current),
    EditorView.lineWrapping,
    compartments.readOnly.of(EditorState.readOnly.of(readOnlyRef.current)),
    // 更新监听：内容变化时回调
    EditorView.updateListener.of((update) => {
      if (update.docChanged && onChangeRef.current) {
        onChangeRef.current(update.state.doc.toString())
      }
    }),
    // 快捷键
    keymap.of([
      // 多行命令编辑器：Enter 发送、Shift+Enter 换行（普通文件编辑不传 onSubmit，保持默认换行）
      ...(onSubmitRef.current ? [
        {
          key: 'Enter',
          run: () => {
            onSubmitRef.current?.()
            return true
          },
        },
        {
          key: 'Shift-Enter',
          run: (view: EditorView) => {
            insertNewlineAndIndent(view)
            return true
          },
        },
      ] : []),
      indentWithTab,
      ...closeBracketsKeymap,
      ...defaultKeymap,
      ...searchKeymap,
      ...historyKeymap,
      ...completionKeymap,
    ]),
    // 自定义快捷键：Cmd/Ctrl+S 保存（经 ref 读最新 onSave）
    keymap.of([
      {
        key: 'Mod-s',
        preventDefault: true,
        run: () => {
          onSaveRef.current?.()
          return true
        },
      },
    ]),
    history(),
    lintGutter(),
    compartments.theme.of(themeExtensionRef.current),
    compartments.font.of(fontExtensionRef.current),
  ], [compartments])

  // 创建 editor：只在挂载时执行一次；后续变化全部走 Compartment.reconfigure
  useEffect(() => {
    if (!containerRef.current) return

    const state = EditorState.create({
      doc: value,
      extensions: buildExtensions(),
    })

    const view = new EditorView({
      state,
      parent: containerRef.current,
    })
    viewRef.current = view

    return () => {
      view.destroy()
      viewRef.current = null
    }
    // 只在挂载时创建：初始值取首次渲染的 value，之后通过下面各 effect 同步
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 原因：编辑器只在挂载时创建一次；初始 doc 取首次渲染的 value，之后 value / 语言 / 主题 / 字体 / 只读的变化全部由下方各 effect 经 Compartment.reconfigure 或 setState 同步，把 value 补进依赖会在每次输入回流时销毁重建编辑器（丢光标与撤销历史）
  }, [buildExtensions])

  // 语言包加载完成 / 切换文件语言：只替换语言扩展，保留文档、光标与撤销历史
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({
      effects: compartments.language.reconfigure(langExtensions),
    })
  }, [langExtensions, compartments])

  // 明暗主题切换
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({
      effects: compartments.theme.reconfigure(themeExtension),
    })
  }, [themeExtension, compartments])

  // 终端字体设置变化
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({
      effects: compartments.font.reconfigure(fontExtension),
    })
  }, [fontExtension, compartments])

  // 只读切换
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({
      effects: compartments.readOnly.reconfigure(EditorState.readOnly.of(readOnly)),
    })
  }, [readOnly, compartments])

  // 外部 value 变化时同步到 editor（自己输入触发的 onChange 回流不会走到这里，因为两者已相等）
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    const currentValue = view.state.doc.toString()
    if (currentValue === value) return
    // 外部整篇替换（切换编辑文件 / 外部刷新）：重建 EditorState，连同 history() 一起清空。
    // 不能只用 dispatch 替换文档：那个事务会进入撤销历史，切到文件 B 后按撤销
    // 会把文件 A 的内容恢复进 B 的编辑器，再保存就写坏 B。EditorView 实例保留，不销毁 DOM。
    view.setState(EditorState.create({ doc: value, extensions: buildExtensions() }))
  }, [value, buildExtensions])

  // 终端路径链接打开文件：光标定位到目标行列并滚到视口中间
  useEffect(() => {
    const view = viewRef.current
    if (!view || !revealLine || revealLine < 1) return
    const lineNo = Math.min(Math.floor(revealLine), view.state.doc.lines)
    if (lineNo < 1) return
    const lineInfo = view.state.doc.line(lineNo)
    const col = Math.max(1, Math.min(Math.floor(revealColumn || 1), lineInfo.length + 1))
    const pos = lineInfo.from + col - 1
    view.dispatch({
      selection: { anchor: pos },
      effects: EditorView.scrollIntoView(pos, { y: 'center' }),
    })
    view.focus()
  }, [value, revealLine, revealColumn])

  return (
    <div
      ref={containerRef}
      style={{
        height: '100%',
        overflow: 'hidden',
        border: '1px solid var(--color-border)',
        borderRadius: 4,
        ...style,
      }}
    />
  )
}
