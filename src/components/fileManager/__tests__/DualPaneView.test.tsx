import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { App } from 'antd'
import { DualPaneView } from '../DualPaneView'

const SPLIT_STORAGE_KEY = 'iterminal_dual_pane_split_percent'
const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect

beforeAll(() => {
  if (typeof globalThis.ResizeObserver === 'undefined') {
    class ResizeObserverStub {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    ;(globalThis as unknown as { ResizeObserver: typeof ResizeObserverStub }).ResizeObserver = ResizeObserverStub
  }
})

beforeEach(() => {
  localStorage.removeItem(SPLIT_STORAGE_KEY)
})

afterEach(() => {
  HTMLElement.prototype.getBoundingClientRect = originalGetBoundingClientRect
})

function renderView() {
  return render(
    <App>
      <DualPaneView
        remotePath="/root"
        remoteNodes={[]}
        remoteLoading={false}
        showHidden={false}
        onRemoteNavigate={vi.fn()}
        onRemoteHome={vi.fn()}
        onRemoteRefresh={vi.fn()}
        onUploadFile={vi.fn()}
        onUploadFolder={vi.fn()}
        onDownloadFile={vi.fn()}
        onDownloadFolder={vi.fn()}
      />
    </App>,
  )
}

describe('DualPaneView 分隔线键盘操作', () => {
  it('分隔线可聚焦，带 separator 语义与当前百分比', () => {
    renderView()
    const separator = screen.getByRole('separator')
    expect(separator).toHaveAttribute('tabindex', '0')
    expect(separator).toHaveAttribute('aria-orientation', 'vertical')
    expect(separator).toHaveAttribute('aria-valuenow', '50')
    expect(separator).toHaveAttribute('aria-valuemin', '0')
    expect(separator).toHaveAttribute('aria-valuemax', '100')
  })

  it('左右方向键调整比例（Shift 每次 1%），Enter 恢复均分并持久化到 localStorage', () => {
    renderView()
    const separator = screen.getByRole('separator')

    fireEvent.keyDown(separator, { key: 'ArrowRight' })
    expect(separator).toHaveAttribute('aria-valuenow', '55')
    expect(localStorage.getItem(SPLIT_STORAGE_KEY)).toBe('55')

    fireEvent.keyDown(separator, { key: 'ArrowLeft' })
    expect(separator).toHaveAttribute('aria-valuenow', '50')

    fireEvent.keyDown(separator, { key: 'ArrowRight', shiftKey: true })
    expect(separator).toHaveAttribute('aria-valuenow', '51')

    fireEvent.keyDown(separator, { key: 'Enter' })
    expect(separator).toHaveAttribute('aria-valuenow', '50')
    expect(localStorage.getItem(SPLIT_STORAGE_KEY)).toBe('50')
  })

  it('恢复上次保存的比例，双击复位为均分', () => {
    localStorage.setItem(SPLIT_STORAGE_KEY, '70')
    renderView()
    const separator = screen.getByRole('separator')
    expect(separator).toHaveAttribute('aria-valuenow', '70')

    fireEvent.doubleClick(separator)
    expect(separator).toHaveAttribute('aria-valuenow', '50')
    expect(localStorage.getItem(SPLIT_STORAGE_KEY)).toBe('50')
  })

  it('非法保存值回落到均分', () => {
    localStorage.setItem(SPLIT_STORAGE_KEY, 'abc')
    renderView()
    expect(screen.getByRole('separator')).toHaveAttribute('aria-valuenow', '50')
  })

  it('宽容器下 >=90% 的保存值不会被当作非法值丢弃（按 1–99 恢复，再由容器宽度夹紧）', () => {
    localStorage.setItem(SPLIT_STORAGE_KEY, '95')
    renderView()
    // jsdom 容器宽度为 0，暂时没有宽度夹紧；重点是 95 没有被回退成 50
    expect(screen.getByRole('separator')).toHaveAttribute('aria-valuenow', '95')
  })

  it('容器 2000px 宽时把比例夹在每栏至少 140px 的范围内（7%–93%）', () => {
    HTMLElement.prototype.getBoundingClientRect = function () {
      if (this instanceof HTMLElement && this.classList.contains('dual-pane-root')) {
        return {
          x: 0, y: 0, width: 2000, height: 600, top: 0, left: 0, right: 2000, bottom: 600,
          toJSON: () => ({}),
        } as DOMRect
      }
      return originalGetBoundingClientRect.call(this)
    }
    localStorage.setItem(SPLIT_STORAGE_KEY, '95')
    renderView()
    const separator = screen.getByRole('separator')
    expect(separator).toHaveAttribute('aria-valuemin', '7')
    expect(separator).toHaveAttribute('aria-valuemax', '93')
    expect(separator).toHaveAttribute('aria-valuenow', '93')

    // 继续按右键不会越界，也不会把越界值写进存储
    fireEvent.keyDown(separator, { key: 'ArrowRight' })
    expect(separator).toHaveAttribute('aria-valuenow', '93')
    expect(localStorage.getItem(SPLIT_STORAGE_KEY)).toBe('93')

    fireEvent.keyDown(separator, { key: 'Home' })
    expect(separator).toHaveAttribute('aria-valuenow', '7')
    expect(localStorage.getItem(SPLIT_STORAGE_KEY)).toBe('7')

    fireEvent.keyDown(separator, { key: 'ArrowLeft' })
    expect(separator).toHaveAttribute('aria-valuenow', '7')
  })
})
