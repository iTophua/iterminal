import { useRef } from 'react'
import { Empty, Spin, Tree } from 'antd'
import {
  FolderOutlined,
  FileOutlined,
  ArrowUpOutlined,
  ArrowDownOutlined,
  SearchOutlined,
} from '@ant-design/icons'
import { TreeNode, TreeExpandInfo, RightClickInfo } from './types'
import { formatSize } from './utils'

const { DirectoryTree } = Tree

interface FileListProps {
  loading: boolean
  treeData: TreeNode[]
  viewMode: 'tree' | 'list'
  expandedKeys: string[]
  selectedKeys: string[]
  searchResults: TreeNode[]
  searchLoading: boolean
  /** 是否处于"已执行过搜索"的状态：为 true 且结果为空时显示"未找到"空状态，而不是普通目录树 */
  searchActive: boolean
  /** 已执行的搜索词，仅用于空状态文案 */
  searchQuery?: string
  onClearSearch?: () => void
  sortField: 'name' | 'size' | 'modified' | null
  sortOrder: 'asc' | 'desc'
  onSelect: (keys: React.Key[]) => void
  onExpand: (keys: React.Key[], info: TreeExpandInfo) => void
  onRightClick: (info: RightClickInfo) => void
  onSearchSelect: (node: TreeNode) => void
  onSortChange: (field: 'name' | 'size' | 'modified') => void
  onNavigate: (path: string) => void
  dragTargetPath: string | null
  /** 挂到列表容器上的键盘处理（Enter 打开 / Delete 删除 / F2 重命名 / Esc 取消选择） */
  onKeyDown?: (e: React.KeyboardEvent<HTMLDivElement>) => void
}

export function FileList({
  loading,
  treeData,
  viewMode,
  expandedKeys,
  selectedKeys,
  searchResults,
  searchLoading,
  searchActive,
  searchQuery,
  onClearSearch,
  sortField,
  sortOrder,
  onSelect,
  onExpand,
  onRightClick,
  onSearchSelect,
  onSortChange,
  onNavigate,
  dragTargetPath,
  onKeyDown,
}: FileListProps) {
  const containerRef = useRef<HTMLDivElement>(null)

  const renderTreeNode = (node: TreeNode) => (
    <span
      data-dir-path={node.isDirectory ? node.path : undefined}
      style={{
        userSelect: 'none',
        WebkitUserSelect: 'none',
        color: node.isDirectory ? 'var(--color-primary)' : 'var(--color-text)',
      }}
    >
      {node.title}
      {!node.isDirectory && node.size !== undefined && node.size > 0 && (
        <span style={{ fontSize: 12, color: 'var(--color-text-secondary)', marginLeft: 8 }}>
          {formatSize(node.size)}
        </span>
      )}
    </span>
  )

  const sortedData = sortField
    ? [...treeData].sort((a, b) => {
        if (a.isDirectory !== b.isDirectory) {
          return a.isDirectory ? -1 : 1
        }
        let cmp = 0
        if (sortField === 'name') {
          cmp = (a.title || '').localeCompare(b.title || '')
        } else if (sortField === 'size') {
          cmp = (a.size || 0) - (b.size || 0)
        } else if (sortField === 'modified') {
          cmp = (a.modified || '').localeCompare(b.modified || '')
        }
        return sortOrder === 'asc' ? cmp : -cmp
      })
    : treeData

  return (
    <div
      ref={containerRef}
      className="file-list-container"
      role="region"
      tabIndex={onKeyDown ? 0 : undefined}
      aria-label="文件列表"
      onKeyDown={onKeyDown}
      style={{
        height: '100%',
        overflow: 'auto',
        padding: 8,
        background: 'var(--color-bg-container)',
        userSelect: 'none',
        WebkitUserSelect: 'none',
      }}
    >
      {searchActive || searchLoading ? (
        searchLoading ? (
          <div style={{ textAlign: 'center', padding: 40 }}>
            <Spin />
          </div>
        ) : searchResults.length === 0 ? (
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 8,
              padding: '40px 12px',
              textAlign: 'center',
            }}
          >
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={
                <span style={{ color: 'var(--color-text-secondary)', fontSize: 13 }}>
                  未找到匹配的文件
                </span>
              }
              style={{ margin: 0 }}
            />
            {searchQuery && (
              <span style={{ color: 'var(--color-text-quaternary)', fontSize: 12, wordBreak: 'break-all' }}>
                没有名称匹配「{searchQuery}」的文件
              </span>
            )}
            {onClearSearch && (
              <button
                type="button"
                onClick={onClearSearch}
                style={{
                  marginTop: 4,
                  padding: '4px 12px',
                  borderRadius: 4,
                  border: '1px solid var(--color-border)',
                  background: 'transparent',
                  color: 'var(--color-primary)',
                  fontSize: 12,
                  cursor: 'pointer',
                }}
              >
                清除搜索
              </button>
            )}
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <div
              style={{
                fontSize: 12,
                color: 'var(--color-text-secondary)',
                marginBottom: 8,
                padding: '0 4px',
                display: 'flex',
                alignItems: 'center',
                gap: 6,
              }}
            >
              <SearchOutlined />
              找到 {searchResults.length} 个结果
            </div>
            {searchResults.map((item) => (
              <div
                key={item.key}
                onClick={() => onSearchSelect(item)}
                onDoubleClick={() => onSearchSelect(item)}
                style={{
                  padding: '8px 12px',
                  background: 'var(--color-bg-elevated)',
                  borderRadius: 4,
                  cursor: 'pointer',
                  transition: 'background 0.15s',
                  border: '1px solid var(--color-border)',
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.background = 'color-mix(in srgb, var(--color-primary) 10%, transparent)'
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.background = 'var(--color-bg-container)'
                }}
              >
                <div
                  style={{
                    fontSize: 13,
                    marginBottom: 4,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    display: 'flex',
                    alignItems: 'center',
                    gap: 6,
                  }}
                >
                  {item.isDirectory ? (
                    <FolderOutlined style={{ color: 'var(--color-primary)' }} />
                  ) : (
                    <FileOutlined style={{ color: 'var(--color-text-secondary)' }} />
                  )}
                  <span
                    style={{
                      color: item.isDirectory ? 'var(--color-primary)' : 'var(--color-text)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {item.title}
                  </span>
                </div>
                <div
                  style={{
                    color: 'var(--color-text-quaternary)',
                    fontSize: 12,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {item.path}
                </div>
              </div>
            ))}
          </div>
        )
      ) : loading ? (
        <div style={{ textAlign: 'center', padding: 40 }}>
          <Spin />
        </div>
      ) : treeData.length === 0 ? (
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description={<span style={{ color: 'var(--color-text-quaternary)' }}>空目录</span>}
        />
      ) : viewMode === 'tree' ? (
        <DirectoryTree
          treeData={treeData}
          expandedKeys={expandedKeys}
          selectedKeys={selectedKeys}
          onSelect={onSelect}
          onExpand={onExpand}
          expandAction="doubleClick"
          titleRender={renderTreeNode}
          onRightClick={onRightClick}
        />
      ) : (
        <>
          <div
            style={{
              display: 'flex',
              gap: 8,
              padding: '4px 8px',
              borderBottom: '1px solid var(--color-border)',
              marginBottom: 4,
            }}
          >
            <span
              onClick={() => onSortChange('name')}
              style={{
                color: sortField === 'name' ? 'var(--color-primary)' : 'var(--color-text-quaternary)',
                fontSize: 12,
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                gap: 2,
                userSelect: 'none',
                WebkitUserSelect: 'none',
              }}
            >
              名称{' '}
              {sortField === 'name' &&
                (sortOrder === 'asc' ? (
                  <ArrowUpOutlined style={{ fontSize: 10 }} />
                ) : (
                  <ArrowDownOutlined style={{ fontSize: 10 }} />
                ))}
            </span>
            <span
              onClick={() => onSortChange('size')}
              style={{
                color: sortField === 'size' ? 'var(--color-primary)' : 'var(--color-text-quaternary)',
                fontSize: 12,
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                gap: 2,
                userSelect: 'none',
                WebkitUserSelect: 'none',
              }}
            >
              大小{' '}
              {sortField === 'size' &&
                (sortOrder === 'asc' ? (
                  <ArrowUpOutlined style={{ fontSize: 10 }} />
                ) : (
                  <ArrowDownOutlined style={{ fontSize: 10 }} />
                ))}
            </span>
            <span
              onClick={() => onSortChange('modified')}
              style={{
                color: sortField === 'modified' ? 'var(--color-primary)' : 'var(--color-text-quaternary)',
                fontSize: 12,
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                gap: 2,
                userSelect: 'none',
                WebkitUserSelect: 'none',
              }}
            >
              修改时间{' '}
              {sortField === 'modified' &&
                (sortOrder === 'asc' ? (
                  <ArrowUpOutlined style={{ fontSize: 10 }} />
                ) : (
                  <ArrowDownOutlined style={{ fontSize: 10 }} />
                ))}
            </span>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            {sortedData.map((item) => (
              <div
                key={item.key}
                data-dir-path={item.isDirectory ? item.path : undefined}
                className="file-list-item"
                onClick={() => {
                  onSelect([item.key])
                  // 列表项本身不可聚焦：点击后把焦点交给列表容器，Delete / F2 / Enter 才能直接作用在选中项上
                  containerRef.current?.focus({ preventScroll: true })
                }}
                onDoubleClick={() => {
                  if (item.isDirectory) {
                    onNavigate(item.path)
                  }
                }}
                onContextMenu={(e) => {
                  e.preventDefault()
                  onSelect([item.key])
                  onRightClick({ event: e, node: { ...item, key: item.key } })
                }}
                style={{
                  padding: '8px 12px',
                  background: selectedKeys.includes(item.key)
                    ? 'color-mix(in srgb, var(--color-primary) 15%, transparent)'
                    : dragTargetPath === item.path
                      ? 'color-mix(in srgb, var(--color-primary) 25%, transparent)'
                      : 'transparent',
                  borderRadius: 4,
                  cursor: 'pointer',
                  transition: 'background 0.15s',
                  userSelect: 'none',
                  WebkitUserSelect: 'none',
                  border:
                    dragTargetPath === item.path
                      ? '2px dashed var(--color-primary)'
                      : '2px solid transparent',
                }}
              >
                <div
                  style={{
                    fontSize: 13,
                    marginBottom: 2,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    display: 'flex',
                    alignItems: 'center',
                    gap: 6,
                  }}
                >
                  {item.isDirectory ? <FolderOutlined /> : <FileOutlined />}
                  <span
                    style={{
                      color: item.isDirectory ? 'var(--color-primary)' : 'var(--color-text)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {item.title}
                  </span>
                </div>
                <div
                  style={{
                    color: 'var(--color-text-quaternary)',
                    fontSize: 12,
                    display: 'flex',
                    gap: 12,
                  }}
                >
                  <span>{formatSize(item.size || 0)}</span>
                  <span>{item.modified || '-'}</span>
                </div>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  )
}
