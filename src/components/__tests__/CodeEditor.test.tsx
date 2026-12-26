import { beforeAll, describe, expect, it, vi } from 'vitest'
import { render, waitFor, act } from '@testing-library/react'
import { EditorView } from '@codemirror/view'
import { undo } from '@codemirror/commands'
import CodeEditor from '../CodeEditor'
import { useThemeStore } from '../../stores/themeStore'

beforeAll(() => {
  // jsdom 未实现 Range 的布局测量方法，CodeMirror 测量光标/选区时会调用；补空实现避免测试日志报错
  if (typeof Range !== 'undefined') {
    if (!Range.prototype.getClientRects) {
      Range.prototype.getClientRects = function () {
        return [] as unknown as DOMRectList
      }
    }
    if (!Range.prototype.getBoundingClientRect) {
      Range.prototype.getBoundingClientRect = function () {
        return { x: 0, y: 0, width: 0, height: 0, top: 0, right: 0, bottom: 0, left: 0, toJSON: () => ({}) } as DOMRect
      }
    }
  }
})

describe('CodeEditor：异步语言扩展不销毁重建编辑器', () => {
  it('语言包异步加载完成后 EditorView 保留、内容不丢、无 destroy', async () => {
    const destroySpy = vi.spyOn(EditorView.prototype, 'destroy')
    const { container } = render(
      <CodeEditor value="const x = 1" language="js" onChange={() => {}} />,
    )

    const editorEl = container.querySelector('.cm-editor')
    expect(editorEl).not.toBeNull()
    expect(container.querySelector('.cm-content')?.textContent).toContain('const x = 1')

    // 等动态 import 的语言包到达并应用（内容出现语法高亮 span）
    await waitFor(() => {
      expect(container.querySelector('.cm-content span')).not.toBeNull()
    }, { timeout: 5000 })

    // 语言包到达后编辑器实例与 DOM 未被销毁重建
    expect(destroySpy).not.toHaveBeenCalled()
    expect(container.querySelector('.cm-editor')).toBe(editorEl)
    expect(container.querySelector('.cm-content')?.textContent).toContain('const x = 1')

    destroySpy.mockRestore()
  })

  it('明暗主题与字体设置变化时只重新配置，不重建编辑器', async () => {
    const destroySpy = vi.spyOn(EditorView.prototype, 'destroy')
    const { container } = render(<CodeEditor value={'print("hi")'} language="py" />)
    const editorEl = container.querySelector('.cm-editor')
    expect(editorEl).not.toBeNull()

    const previousTheme = useThemeStore.getState().appTheme
    act(() => {
      useThemeStore.setState({ appTheme: previousTheme === 'dark' ? 'light' : 'dark' })
    })
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 30))
    })

    expect(container.querySelector('.cm-editor')).toBe(editorEl)
    expect(destroySpy).not.toHaveBeenCalled()

    act(() => {
      useThemeStore.setState({ appTheme: previousTheme })
    })
    destroySpy.mockRestore()
  })

  it('value 从文件 A 整篇换成文件 B 后，撤销不会把 A 的内容恢复进 B', async () => {
    const { container, rerender } = render(<CodeEditor value="const a = 1" language="txt" />)
    const editorEl = container.querySelector('.cm-editor') as HTMLElement
    const view = EditorView.findFromDOM(editorEl)
    expect(view).not.toBeNull()

    // 模拟用户在文件 A 里输入，产生可撤销历史
    view!.dispatch({ changes: { from: view!.state.doc.length, insert: '\nconst a2 = 2' } })
    expect(view!.state.doc.toString()).toBe('const a = 1\nconst a2 = 2')

    // 切换到文件 B：组件复用同一实例，value 整篇替换
    rerender(<CodeEditor value="print('b')" language="txt" />)
    expect(container.querySelector('.cm-editor')).toBe(editorEl)
    expect(view!.state.doc.toString()).toBe("print('b')")

    // 撤销：不能把 A 的内容恢复回来（否则保存会把 A 写进 B 的路径）
    undo(view!)
    expect(view!.state.doc.toString()).toBe("print('b')")
  })
})
