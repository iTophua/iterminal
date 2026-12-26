import { Input, Button, Tooltip, Space } from 'antd'
import {
  HomeOutlined, ReloadOutlined, UploadOutlined, CloudUploadOutlined,
  FolderAddOutlined, FileAddOutlined, EyeOutlined, EyeInvisibleOutlined,
  ArrowLeftOutlined, ArrowRightOutlined, UnorderedListOutlined, PartitionOutlined,
} from '@ant-design/icons'
import type { ToolbarProps } from './types'

export function FileToolbar({
  currentPath,
  onPathChange,
  onNavigate,
  showHidden,
  onToggleHidden,
  viewMode,
  onViewModeChange,
  onRefresh,
  onNewFile,
  onNewFolder,
  onUpload,
  onUploadFolder,
  loading,
  onGoBack,
  canGoBack,
  onGoForward,
  canGoForward,
}: ToolbarProps) {
  return (
    <div style={{
      display: 'flex',
      alignItems: 'center',
      gap: 8,
      padding: '8px 12px',
      borderBottom: '1px solid var(--color-border)',
      background: 'var(--color-bg-elevated)',
    }}>
      {/* 导航按钮 */}
      <Space size={2}>
        <Tooltip title="后退">
          <Button
            size="small"
            type="text"
            icon={<ArrowLeftOutlined />}
            aria-label="后退"
            title={canGoBack ? '后退' : '没有可后退的历史记录'}
            onClick={onGoBack}
            disabled={!canGoBack}
            style={{ color: canGoBack ? 'var(--color-text-secondary)' : 'var(--color-text-quaternary)' }}
          />
        </Tooltip>
        <Tooltip title="前进">
          <Button
            size="small"
            type="text"
            icon={<ArrowRightOutlined />}
            aria-label="前进"
            title={canGoForward ? '前进' : '没有可前进的历史记录'}
            onClick={onGoForward}
            disabled={!canGoForward}
            style={{ color: canGoForward ? 'var(--color-text-secondary)' : 'var(--color-text-quaternary)' }}
          />
        </Tooltip>
        <Tooltip title="主目录">
          <Button
            size="small"
            type="text"
            icon={<HomeOutlined />}
            aria-label="主目录"
            title="主目录"
            onClick={() => onNavigate('/home')}
            style={{ color: 'var(--color-text-secondary)' }}
          />
        </Tooltip>
      </Space>

      {/* 路径输入 */}
      <Input
        size="small"
        value={currentPath}
        onChange={e => onPathChange(e.target.value)}
        onPressEnter={() => onNavigate(currentPath)}
        aria-label="当前目录路径"
        style={{ flex: 1, fontFamily: 'monospace', fontSize: 12 }}
        allowClear
        autoCorrect="off"
      />

      {/* 刷新和视图切换 */}
      <Space size={2}>
        <Tooltip title="刷新">
          <Button
            size="small"
            type="text"
            icon={<ReloadOutlined spin={loading} />}
            aria-label="刷新"
            title="刷新"
            onClick={onRefresh}
            style={{ color: 'var(--color-text-secondary)' }}
          />
        </Tooltip>
        <Tooltip title={viewMode === 'tree' ? '列表视图' : '树形视图'}>
          <Button
            size="small"
            type="text"
            icon={viewMode === 'tree' ? <UnorderedListOutlined /> : <PartitionOutlined />}
            aria-label={viewMode === 'tree' ? '列表视图' : '树形视图'}
            title={viewMode === 'tree' ? '列表视图' : '树形视图'}
            onClick={() => onViewModeChange(viewMode === 'tree' ? 'list' : 'tree')}
            style={{ color: 'var(--color-text-secondary)' }}
          />
        </Tooltip>
        <Tooltip title={showHidden ? '隐藏隐藏文件' : '显示隐藏文件'}>
          <Button
            size="small"
            type="text"
            icon={showHidden ? <EyeInvisibleOutlined /> : <EyeOutlined />}
            aria-label={showHidden ? '隐藏隐藏文件' : '显示隐藏文件'}
            title={showHidden ? '隐藏隐藏文件' : '显示隐藏文件'}
            aria-pressed={showHidden}
            onClick={onToggleHidden}
            style={{ color: showHidden ? 'var(--color-primary)' : 'var(--color-text-secondary)' }}
          />
        </Tooltip>
      </Space>

      {/* 分隔线 */}
      <div style={{ width: 1, height: 20, background: 'var(--color-border)' }} />

      {/* 操作按钮 */}
      <Space size={2}>
        <Tooltip title="新建文件">
          <Button
            size="small"
            type="text"
            icon={<FileAddOutlined />}
            aria-label="新建文件"
            title="新建文件"
            onClick={onNewFile}
            style={{ color: 'var(--color-text-secondary)' }}
          />
        </Tooltip>
        <Tooltip title="新建文件夹">
          <Button
            size="small"
            type="text"
            icon={<FolderAddOutlined />}
            aria-label="新建文件夹"
            title="新建文件夹"
            onClick={onNewFolder}
            style={{ color: 'var(--color-text-secondary)' }}
          />
        </Tooltip>
        <Tooltip title="上传文件">
          <Button
            size="small"
            type="text"
            icon={<UploadOutlined />}
            aria-label="上传文件"
            title="上传文件"
            onClick={onUpload}
            style={{ color: 'var(--color-text-secondary)' }}
          />
        </Tooltip>
        <Tooltip title="上传文件夹">
          <Button
            size="small"
            type="text"
            icon={<CloudUploadOutlined />}
            aria-label="上传文件夹"
            title="上传文件夹"
            onClick={onUploadFolder}
            style={{ color: 'var(--color-text-secondary)' }}
          />
        </Tooltip>
      </Space>
    </div>
  )
}
