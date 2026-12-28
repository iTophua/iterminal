# iTerminal - SSH Connection Manager

**Generated:** 2026-03-26
**Branch:** main

**技术栈:** Tauri 2.10 + React 19.2 + TypeScript 5.9 + Vite 7.3 + Ant Design 6.3 + xterm.js 6.0 + Rust (russh 0.50 + russh-sftp 2.1)

## 架构概览

```
┌─────────────────────────────────────────────────────────────┐
│                        前端 (React)                          │
├─────────────────────────────────────────────────────────────┤
│  main.tsx (入口)                                             │
│  ├─ 静态预加载器 (index.html) ─────────► 避免 React 加载白屏  │
│  ├─ SplashScreen ─────────────────────► 启动动画 + 初始化     │
│  └─ useAppInitialization ─────────────► 数据库/字体/连接加载  │
├─────────────────────────────────────────────────────────────┤
│  Terminal.tsx (主窗口)                                       │
│  ├─ listen("shell-output-{id}") ──────► 监听 shell 输出事件   │
│  └─ invoke('write_shell') ────────────► 发送用户输入          │
├─────────────────────────────────────────────────────────────┤
│  TerminalWindow.tsx (新窗口)                                 │
│  ├─ listen("terminal-window-init") ───► 监听初始化事件        │
│  ├─ restoreConnection() ──────────────► 恢复连接到 store      │
│  └─ 渲染 <Terminal /> ───────────────── 复用主窗口组件         │
├─────────────────────────────────────────────────────────────┤
│  Connections.tsx                                             │
│  └─ 从 terminalStore.allConnections 读取 ─► 全局共享状态      │
├─────────────────────────────────────────────────────────────┤
│  Sidebar.tsx                                                 │
│  └─ 从 terminalStore.allConnections 读取 ─► 响应式更新分组    │
├─────────────────────────────────────────────────────────────┤
│  FileManagerPanel.tsx                                       │
│  ├─ listen("transfer-progress-{id}") ──► 监听传输进度         │
│  └─ listen("transfer-complete-{id}") ──► 监听传输完成         │
├─────────────────────────────────────────────────────────────┤
│  terminalStore (Zustand)                                    │
│  ├─ connectedConnections: ConnectedConnection[]             │
│  │   └─ rootPane: SplitPane (支持嵌套分屏)                   │
│  ├─ allConnections: Connection[] ──────► 所有连接（启动预加载）│
│  ├─ availableFonts: string[] ──────────► 字体列表（缓存）     │
│  ├─ restoreConnection() ──────────────► 恢复连接（新窗口）    │
│  └─ activeConnectionId: string                              │
└─────────────────────────────────────────────────────────────┘
                              │
                              │ Tauri IPC / Events
                              ▼
┌─────────────────────────────────────────────────────────────┐
│                     后端 (Rust + russh)                      │
├─────────────────────────────────────────────────────────────┤
│  init_database (启动时调用)                                   │
│  ├─ 初始化 SQLite 数据库                                      │
│  ├─ 清理过期命令历史 (90天)                                   │
│  ├─ 清理孤立命令历史 (连接已删除)                              │
│  └─ 清理无效命令历史 (含 tab 字符)                            │
├─────────────────────────────────────────────────────────────┤
│  get_shell(id, AppHandle)                                   │
│  ├─ 创建 SSH channel (async)                                │
│  └─ tokio::spawn reader task                                │
│       └─ tokio::select! { resize, write, wait() }           │
│       └─ emit("shell-output-{id}", data) ──► 推送到前端      │
├─────────────────────────────────────────────────────────────┤
│  create_terminal_window                                      │
│  ├─ 创建新 WebviewWindow                                     │
│  └─ emit("terminal-window-init", data) ──► 发送初始化数据    │
├─────────────────────────────────────────────────────────────┤
│  upload_file / download_file                                │
│  ├─ 创建独立 SSH 连接 (不阻塞 Shell)                         │
│  └─ tokio::spawn 后台传输任务                                │
│       └─ 每 200ms emit("transfer-progress-{id}")            │
│       └─ emit("transfer-complete-{id}") 完成通知             │
├─────────────────────────────────────────────────────────────┤
│  全局状态 (once_cell::Lazy + tokio::RwLock)                  │
│  ├─ SESSIONS: HashMap<id, SshSession>                       │
│  ├─ SHELLS: HashMap<id, ShellSession>                       │
│  └─ SFTP_SESSIONS: HashMap<id, SftpSessionState>            │
└─────────────────────────────────────────────────────────────┘
```

## SSH 连接架构

```
┌─────────────────────────────────────────────────────────────┐
│                     SSH Connection 1 (Shell)                 │
├─────────────────────────────────────────────────────────────┤
│  用于终端会话、命令执行、系统监控                              │
└─────────────────────────────────────────────────────────────┘

┌─────────────────────────────────────────────────────────────┐
│                     SSH Connection 2 (SFTP)                  │
├─────────────────────────────────────────────────────────────┤
│  用于文件传输，独立连接，不阻塞 Shell                         │
└─────────────────────────────────────────────────────────────┘
```

**设计决策**: SFTP 使用独立 SSH 连接，确保文件传输时终端保持响应。

## 结构

```
.
├── src/                        # React 前端
│   ├── main.tsx                # 入口，SplashScreen 集成
│   ├── App.tsx                 # 路由 + 布局（含 /terminal-window 路由）
│   ├── components/             # 公共组件
│   │   ├── SplashScreen.tsx    # 启动动画组件
│   │   ├── SplashScreen.css    # 启动动画样式
│   │   ├── Sidebar.tsx         # 侧边栏 (分组导航 + 终端入口)
│   │   ├── SettingsPanel.tsx   # 设置面板 (含字体刷新按钮)
│   │   ├── FileManagerPanel.tsx # 文件管理面板 (主组件)
│   │   └── fileManager/        # 文件管理子模块
│   │       ├── types.ts        # 类型定义
│   │       ├── utils.ts        # 工具函数
│   │       ├── Modals.tsx      # Modal 组件
│   │       ├── ContextMenu.tsx # 右键菜单
│   │       ├── FileList.tsx    # 文件列表
│   │       └── hooks/          # 自定义 hooks
│   │           ├── useFileManager.ts     # 核心状态
│   │           ├── useFileOperations.ts  # 文件操作
│   │           ├── useTransfer.ts        # 上传下载
│   │           └── useDragDrop.ts        # 拖拽处理
│   ├── hooks/                  # 自定义 hooks
│   │   └── useAppInitialization.ts  # 应用初始化 hook
│   ├── pages/                  # 页面组件
│   │   ├── Terminal.tsx        # 终端页面 (主窗口 + 新窗口共用)
│   │   ├── TerminalWindow.tsx  # 新窗口入口（监听 event + 复用 Terminal）
│   │   ├── terminal/           # 终端相关子模块
│   │   │   ├── components/     # 终端组件（PaneToolbar, ContextMenu 等）
│   │   │   └── hooks/          # 终端 hooks（useConnectionDrag 等）
│   │   ├── Connections.tsx     # 连接管理 (从 store 读取连接)
│   │   └── Transfers.tsx       # 传输管理
│   ├── stores/                 # Zustand 状态管理
│   │   ├── terminalStore.ts    # 连接/会话/字体状态
│   │   └── transferStore.ts    # 传输记录/进度状态
│   ├── utils/                  # 工具函数
│   │   ├── paneUtils.ts        # SplitPane 辅助函数
│   │   └── shellOutputParser.ts # Shell 输出解析器（命令历史追踪）
│   └── styles/                 # 全局 CSS
│       └── global.css          # xterm.js 样式覆盖
├── index.html                  # 入口 HTML（含静态预加载器）
├── src-tauri/                  # Rust 后端
│   ├── src/
│   │   ├── main.rs             # Tauri 入口，注册命令
│   │   ├── lib.rs              # 模块声明
│   │   └── commands/           # Tauri 命令
│   │       ├── ssh.rs          # SSH 操作 (async + Events)
│   │       ├── sftp.rs         # SFTP 文件传输 (russh-sftp)
│   │       ├── window.rs       # 新窗口创建命令
│   │       ├── license.rs      # License 验证 (存根/Pro)
│   │       ├── api.rs          # HTTP API 服务器 (axum)
│   │       ├── system.rs       # 系统信息 (字体等)
│   │       ├── db.rs           # 数据库操作 + 命令历史清理
│   │       └── diagnostics.rs  # 诊断信息导出（只读快照，不含敏感值）
│   │   └── db/                 # 数据库 (SQLite + 加密存储)
│   │       ├── crypto.rs       # 凭据加密（AES-256-GCM，密文带版本前缀）
│   │       └── keychain.rs     # 凭据主密钥存系统钥匙串
│   ├── mcp/                    # 原生 MCP server（`iterminal --mcp`；tools.json / prompts.json 编译期嵌入）
│   ├── Cargo.toml              # Rust 依赖
│   ├── tauri.conf.json         # Tauri 配置
│   └── icons/                  # 应用图标
├── scripts/mcp-contract.mjs    # MCP 契约测试（起假 API，驱动 iterminal --mcp / --mcp-sse）
├── eslint.config.js            # ESLint 配置（flat config；关闭的规则及原因都写在里面）
├── package.json                # npm 依赖
├── vite.config.ts              # Vite 配置 (端口 1430)
└── tsconfig.json               # TypeScript 配置 (strict 模式)
```

## 查找指南

| 任务 | 位置 | 说明 |
|------|------|------|
| 添加新 SSH 功能 | `src-tauri/src/commands/ssh.rs` | 核心 SSH 逻辑 (russh async API) |
| 添加新 SFTP 功能 | `src-tauri/src/commands/sftp.rs` | 文件传输逻辑 |
| 新窗口功能 | `src-tauri/src/commands/window.rs` | 创建新窗口 Tauri 命令 |
| 数据库操作 | `src-tauri/src/commands/db.rs` | 连接 CRUD、加密存储、命令历史清理 |
| 凭据加密 / 钥匙串 | `src-tauri/src/db/crypto.rs`、`src-tauri/src/db/keychain.rs` | v3 钥匙串主密钥、v2 / 旧版解密回退、启动时自动换成当前版本 |
| 诊断信息 | `src-tauri/src/commands/diagnostics.rs` | 只读快照：版本、行数、开关、凭据保护方式与各版本密文条数（不含敏感值） |
| 数据库服务层 | `src/services/database.ts` | 前端数据库服务封装 |
| License 验证 | `src-tauri/src/commands/license.rs` | 存根版本，Pro 版在私有仓库 |
| HTTP API 服务器 | `src-tauri/src/commands/api.rs` | MCP 桥接 API (axum, 端口 27149) |
| 启动动画 | `src/components/SplashScreen.tsx` | Logo 动画 + 进度条 + 步骤状态 |
| 应用初始化 | `src/hooks/useAppInitialization.ts` | 数据库/字体/连接加载逻辑 |
| 静态预加载器 | `index.html` | 避免 React 加载白屏 |
| 修改终端事件监听 | `src/pages/Terminal.tsx` | Events 订阅/取消订阅 |
| 修改新窗口逻辑 | `src/pages/TerminalWindow.tsx` | Event 监听 + restoreConnection |
| 拖拽到新窗口检测 | `src/pages/terminal/hooks/useConnectionDrag.ts` | 边缘检测 hook |
| 新窗口视觉提示 | `src/pages/terminal/components/DragToNewWindowOverlay.tsx` | 拖拽提示组件 |
| 修改文件管理 UI | `src/components/FileManagerPanel.tsx` | 文件树、上传下载，使用 hooks 拆分逻辑 |
| 修改传输状态 | `src/stores/transferStore.ts` | 传输记录、进度 |
| 修改状态管理 | `src/stores/terminalStore.ts` | 连接/会话/字体状态 |
| 字体刷新按钮 | `src/components/SettingsPanel.tsx` | 手动重新加载字体列表 |
| License 状态 | `src/stores/licenseStore.ts` | License 验证状态 (Zustand) |
| 添加新页面 | `src/pages/` | 创建组件 + 在 App.tsx 添加路由 |
| 修改终端样式 | `src/styles/global.css` | xterm.js CSS 覆盖 |
| 添加 Tauri 命令 | `src-tauri/src/commands/` + `main.rs` | 创建命令 + 注册 |
| MCP 工具定义 | `src-tauri/src/mcp/tools.json` + `mcp/server.rs` | iter_* 工具：定义在 tools.json，调用逻辑在 server.rs 的 dispatch（两处要同步改） |
| 命令历史追踪 | `src/utils/shellOutputParser.ts` | Shell 输出解析、命令提取、提示符检测 |
| 历史命令存储 | `src/stores/historyStore.ts` | 命令历史状态管理 (Zustand) |
| 历史算法权重 | `src/services/historyService.ts` | 70% 最近使用 + 30% 频率 |

## 代码映射

| 符号 | 类型 | 文件 | 角色 |
|------|------|------|------|
| `SshClientHandler` | struct | `ssh.rs` | russh Handler 实现 |
| `SshSession` | struct | `ssh.rs` | SSH 连接 (Handle + Connection 凭据) |
| `ShellSession` | struct | `ssh.rs` | Shell 会话 (cancel_tx, resize_tx, write_tx) |
| `SESSIONS` | static | `ssh.rs` | Global SSH session storage |
| `SHELLS` | static | `ssh.rs` | Shell session storage |
| `connect_ssh` | async fn | `ssh.rs` | SSH 连接 (10s 超时) + License 检查，支持密码/密钥认证 |
| `test_connection` | async fn | `ssh.rs` | 测试连接，支持密码/密钥认证 |
| `get_shell` | async fn | `ssh.rs` | 创建 PTY + tokio::spawn 任务 |
| `write_shell` | async fn | `ssh.rs` | 通过 mpsc channel 写入 |
| `resize_shell` | async fn | `ssh.rs` | 通过 mpsc channel resize |
| `disconnect_ssh` | async fn | `ssh.rs` | 断开连接 |
| `execute_command` | async fn | `ssh.rs` | 执行远程命令 |
| `get_system_monitor` | async fn | `ssh.rs` | 获取系统监控数据 |
| `get_network_stats` | async fn | `ssh.rs` | 获取网络接口统计 |
| `list_processes` | async fn | `ssh.rs` | 列出进程列表 |
| `kill_process` | async fn | `ssh.rs` | 终止进程 |
| `SftpSessionState` | struct | `sftp.rs` | SFTP 会话 (Arc<SftpSession>) |
| `create_sftp_connection` | async fn | `sftp.rs` | 创建独立 SFTP 连接 |
| `upload_file` | async fn | `sftp.rs` | 后台上传 (tokio::spawn) |
| `download_file` | async fn | `sftp.rs` | 后台下载 (tokio::spawn) |
| `compress_file` | async fn | `sftp.rs` | 远程压缩 (tar -czf) |
| `extract_file` | async fn | `sftp.rs` | 远程解压 (tar/unzip) |
| `search_files` | async fn | `sftp.rs` | 文件搜索 (find 命令) |
| `read_file_content` | async fn | `sftp.rs` | 文件预览 |
| `write_file_content` | async fn | `sftp.rs` | 文件编辑 |
| `pause_transfer` | async fn | `sftp.rs` | 暂停传输 |
| `resume_transfer` | async fn | `sftp.rs` | 恢复传输 |
| `list_directory` | async fn | `sftp.rs` | 列出目录内容 |
| `create_terminal_window` | async fn | `window.rs` | 创建新窗口 + 发送初始化事件 |
| `close_terminal_window` | async fn | `window.rs` | 关闭新窗口 |
| `LicenseType` | enum | `license.rs` | Free/Personal/Professional/Enterprise |
| `LicenseInfo` | struct | `license.rs` | License 信息 (类型、功能、连接数限制) |
| `verify_license` | async fn | `license.rs` | 验证 License Key |
| `get_max_connections` | async fn | `license.rs` | 获取最大连接数 (免费版 3) |
| `start_api_server_command` | async fn | `api.rs` | 启动 HTTP API 服务器 (端口 27149) |
| `init_database` | async fn | `db.rs` | 初始化 SQLite 数据库 |
| `get_connections` | async fn | `db.rs` | 获取所有连接 |
| `save_connection` | async fn | `db.rs` | 保存连接 (密码加密) |
| `delete_connection` | async fn | `db.rs` | 删除连接 |
| `export_connections` | async fn | `db.rs` | 导出连接 (JSON) |
| `import_connections` | async fn | `db.rs` | 导入连接 |
| `cleanup_command_history` | fn | `db.rs` | 清理过期 + 孤立命令历史 |
| `cleanup_orphaned_command_history` | fn | `db.rs` | 清理连接已删除的命令历史 |
| `encrypt_password` | fn | `db/crypto.rs` | AES-256-GCM 加密 |
| `decrypt_password` | fn | `db/crypto.rs` | AES-256-GCM 解密 |
| `useLicenseStore` | hook | `licenseStore.ts` | License 状态管理 (Zustand) |
| `useTerminalStore` | hook | `terminalStore.ts` | 连接/会话/字体状态 (Zustand) |
| `useTransferStore` | hook | `transferStore.ts` | 传输状态 (Zustand) |
| `SplitPane` | interface | `terminalStore.ts` | 分屏数据结构（支持嵌套） |
| `splitPane` | fn | `terminalStore.ts` | 创建分屏 |
| `closePane` | fn | `terminalStore.ts` | 关闭分屏 |
| `restoreConnection` | fn | `terminalStore.ts` | 恢复连接（新窗口） |
| `updateSessionShellId` | fn | `terminalStore.ts` | 更新会话 shellId |
| `setAllConnections` | fn | `terminalStore.ts` | 设置所有连接（启动预加载） |
| `updateConnectionStatus` | fn | `terminalStore.ts` | 更新连接状态（函数式更新） |
| `reloadFonts` | fn | `terminalStore.ts` | 重新加载字体列表 |
| `getAllSessions` | fn | `paneUtils.ts` | 获取 pane 中所有会话 |
| `findPaneBySessionId` | fn | `paneUtils.ts` | 根据会话 ID 查找 pane |
| `useConnectionDragToNewWindow` | hook | `useConnectionDrag.ts` | 拖拽到边缘检测 |
| `useAppInitialization` | hook | `useAppInitialization.ts` | 应用初始化（数据库/字体/连接） |
| `SplashScreen` | component | `SplashScreen.tsx` | 启动动画组件 |
| `CommandTracker` | class | `shellOutputParser.ts` | 命令追踪器（提取终端执行的命令） |
| `extractLastCommand` | fn | `shellOutputParser.ts` | 从终端缓冲区提取最后命令 |
| `isPromptLine` | fn | `shellOutputParser.ts` | 检测一行是否为 Shell 提示符 |
| `stripAnsi` | fn | `shellOutputParser.ts` | 清理 ANSI 转义序列 |
| `useHistoryStore` | hook | `historyStore.ts` | 命令历史状态 (Zustand) |
| `calculateScore` | fn | `historyService.ts` | 命令历史评分算法 (70% recency + 30% frequency) |

## 核心设计

### 1. Tauri Events 实时通信

**前端监听** → **后端推送**，避免轮询。

| 事件类型 | 格式 | 用途 |
|----------|------|------|
| Shell 输出 | `shell-output-{shellId}` | 终端数据推送 |
| 传输进度 | `transfer-progress-{taskId}` | 文件传输进度 |
| 传输完成 | `transfer-complete-{taskId}` | 传输结束通知 |
| 新窗口初始化 | `terminal-window-init` | 新窗口连接数据传递 |

### 2. russh Async 架构

**优势**：
- 原生 async/await，无需用线程模拟
- `Handle` 可 clone，避免锁竞争
- `tokio::select!` 同时处理 resize、写入、读取

**关键代码**：

```rust
tokio::spawn(async move {
    loop {
        tokio::select! {
            _ = &mut cancel_rx => break,
            Some((cols, rows)) = resize_rx.recv() => {
                channel.window_change(cols, rows, 0, 0).await
            }
            Some(data) = write_rx.recv() => {
                channel.data(&data[..]).await
            }
            msg = channel.wait() => {
                // 推送到前端
            }
        }
    }
});
```

### 3. 文件传输后台执行

**设计原则**: 文件传输不阻塞 UI 和终端。

```rust
#[tauri::command]
pub async fn upload_file(...) -> Result<String, String> {
    let sftp = get_sftp_session(&connection_id).await?;  // 独立连接
    let task_id_clone = task_id.clone();
    
    tokio::spawn(async move {
        // 后台传输
        // 每 200ms 发送进度事件
        // 完成时发送 complete 事件
    });
    
    Ok(task_id)  // 立即返回，不等待完成
}
```

**进度事件优化**:
- 缓冲区: 64KB
- 进度事件频率: 每 200ms 一次（避免 IPC 阻塞）

### 4. 多连接多会话管理（SplitPane 模型）

**数据结构**:
```
connectedConnections: [
  {
    connectionId: "conn-1",
    connection: Connection,
    rootPane: SplitPane {
      id: "pane-1",
      sessions: [
        { id: "sess-1", shellId: "shell-1", title: "会话1" },
        { id: "sess-2", shellId: "shell-2", title: "会话2" }
      ],
      activeSessionId: "sess-1",
      // 分屏后:
      splitDirection: "horizontal",
      children: [
        { id: "pane-1", sessions: [...] },
        { id: "pane-2", sessions: [...] }
      ],
      sizes: [50, 50]
    }
  }
]
```

**SplitPane 特性**:
- 支持递归嵌套分屏
- 每个 pane 可包含多个 sessions（共享标签栏）
- 每个 pane 独立管理 activeSessionId
- 使用 `react-resizable-panels` 实现可调整大小的分屏
- 每个 pane 有独立的 Tabs 组件显示该 pane 的 sessions
- 关闭 pane 最后一个 session 时自动关闭整个 pane

**会话标签架构**:
```
连接 Tab（顶层）
└── 分屏区域
    ├── 左 pane
    │   └── Tabs: [会话1, 会话2, +新建]
    └── 右 pane
        └── Tabs: [会话3, +新建]
```

### 5. ShellSession 通道设计

```
ShellSession {
    cancel_tx: oneshot::Sender<()>,    // 取消信号
    resize_tx: mpsc::Sender<(u32, u32)>, // resize 命令
    write_tx: mpsc::Sender<Vec<u8>>,   // 数据写入
}
```

### 6. 导航架构

**URL 查询参数传递分组**:
- `/connections` - 全部分组
- `/connections?group=生产环境` - 指定分组

**原因**: 避免 `location.state` 在相同 URL 下不触发重新渲染的问题。

### 7. 命令历史追踪

**架构**:
```
Terminal.tsx
    └── commandTrackersRef: { [sessionId]: CommandTracker }
    └── shell-output 事件 → CommandTracker.processOutput()
                              ├── 检测 Shell 提示符
                              ├── 提取执行的命令
                              └── 过滤控制字符 (^C/^D/^Z)
                              ↓
historyStore.ts (Zustand)
    └── caches: Map<connectionId, CommandHistory[]>
    └── addCommand() → 计算评分 → 存储
                              ↓
historyService.ts
    └── calculateScore(): 70% 最近使用 + 30% 频率
```

**提示符检测**:
- 支持多种 Shell 提示符格式：`[user@host path]$`、`user@host:path$`、`❯`
- 使用严格正则匹配，避免误识别日志输出中的命令
- 支持 OSC 133 Shell Integration 序列（如果 Shell 支持）

**命令过滤**:
- 自动过滤 `^C`、`^D`、`^Z` 控制字符
- 黑名单命令：空命令、`exit`、`logout`、`clear`、`cd`（无参数）
- 命令数量封顶 999 条

**Ghost Text 自动补全**:
- 根据当前输入匹配历史命令
- 显示最多 10 条建议
- 按 70% 最近使用 + 30% 频率排序
- 使用主题色显示建议文本

### 8. 启动动画架构

**静态预加载器** (`index.html`):
- 纯 HTML + CSS，不依赖 JS
- 在 React 加载期间立即显示
- 使用 CSS 变量支持亮色/暗色主题

**启动流程**:
```
Tauri 启动 → WebView 加载 index.html → 显示静态预加载器
    ↓
加载 JS bundle → React 初始化 → 过渡到 SplashScreen
    ↓
useAppInitialization 执行初始化步骤
    ↓
完成 → 淡出进入主应用
```

**初始化步骤**:
1. 初始化数据库
2. 加载系统字体
3. 迁移历史数据
4. 加载连接列表
5. 清理过期记录

### 9. 字体缓存策略

**缓存机制**:
- 首次加载：调用 `get_monospace_fonts` → 存入 `localStorage`
- 后续启动：从 `localStorage` 读取（毫秒级）
- 手动刷新：设置面板点击按钮 → 重新加载并更新缓存

**存储键**: `iterminal_cached_fonts`

**相关函数**:
- `reloadFonts()` - terminalStore 中重新加载字体
- 设置面板刷新按钮触发

## 约定

**前端 (React/TypeScript):**
- 组件使用函数式组件 + hooks
- 状态管理使用 Zustand
- 连接数据通过 `src/services/database.ts` 存储到后端 SQLite
- 样式内联，颜色用主题变量 `var(--color-*)`，不写死色值；主题定义在 `src/styles/themes/`（`app-themes.ts` 每套配色 × 明暗，`cockpit-themes.ts` 驾驶舱）
- 主题颜色有可读性底线，改完跑 `src/styles/themes/__tests__/contrast.test.ts`：文字各层 / 主色 / 状态色在三层背景上 ≥ 4.5:1，边框 ≥ 2:1
- 主色、状态色的实心底上，文字用 `var(--color-text-inverse)`，不要写死 `#fff`（深色主题的主色偏亮，白字看不清）
- TypeScript strict 模式
- ESLint 配置在 `eslint.config.js`，`pnpm lint` 是 CI 门禁（警告也算失败）。`react-hooks/exhaustive-deps` 按错误处理：依赖漏了就补上；刻意不补的写 `// eslint-disable-next-line react-hooks/exhaustive-deps -- 原因`
- 暂时关闭的规则（`react-hooks/set-state-in-effect`、`no-unsafe-*` 家族等）在配置里写明了原因；补齐 Tauri 命令与事件的类型契约后可逐条打开

**后端 (Rust + russh):**
- SSH 会话存储在 `once_cell::Lazy` 的 `tokio::RwLock<HashMap>`
- Shell 数据使用 `tokio::select!` 同时处理多个事件
- 文件传输使用 `tokio::spawn` 后台执行
- SFTP 使用独立 SSH 连接
- 所有 Tauri 命令支持 async

## 反模式

- **不要**使用轮询方式读取 shell 输出 - 使用 Events
- **不要**修改 xterm.js 内部样式 - 用 `src/styles/global.css` 覆盖
- **不要**给终端容器（`.xterm` 的父元素）加上下 padding - FitAddon 只扣 `.xterm` 自己的 padding，容器带上下 padding 时它多算行数，
  最后一行被裁掉一部分；留白写在 global.css 的 `.term-inner .xterm` 或 cockpit.css 的 `.ck-term-inner .xterm` 上
- **不要**在同步上下文中直接调用 russh async API - 使用 `tokio::spawn`
- **不要**在 `get_shell` 中忘记处理 resize 和写入事件
- **不要**使用 `entry.metadata().await` - russh-sftp 直接返回 FileAttributes
- **不要**使用 `location.state` 传递分组 - 使用 URL 查询参数
- **不要**频繁发送进度事件 - 限制在每 200ms 一次
- **不要**把商业版的 `license.rs`（带 `SECRET_KEY`）提交进公开仓库 - Pro 版在私有仓库，由 `build-pro.sh` 构建时临时注入再还原
- **不要**用 `git add -A` / `git commit -a` - 按文件名显式 `git add`；商业版构建期间主仓库工作区里就是带密钥的 `license.rs`。提交前钩子（`.githooks/pre-commit`）和 CI 会用 `scripts/check-license-stub.sh` 校验它是 Free stub
- **不要**跳过 License 连接数检查 - 免费版限制 3 个连接
- **不要**直接构建商业版 - 使用 `../iterminal-pro/scripts/build-pro.sh`
- **不要**为新窗口创建独立的简化版组件 - 复用 `Terminal.tsx`
- **不要**在新窗口中重新实现终端逻辑 - 使用 `restoreConnection()` 共享 store
- **不要**新增不带原因的 `eslint-disable` - 用 `-- 原因` 说明为什么这里不能按规则改

## 命令

```bash
# 开发
npm run dev

# 构建
npm run build

# Tauri 开发
npm run tauri dev

# Tauri 构建（全平台完整流程）
npm run tauri build

# macOS 出安装包（DMG 走 scripts/make-dmg.sh，无图标排版，快约 15 秒）
npm run dist

# 前端测试
npm run test:run

# Lint（CI 门禁，警告也算失败）
npm run lint

# 后端测试
cd src-tauri && cargo test --lib
```

## 注意事项

- 开发端口固定 1430（`vite.config.ts`）
- MCP API 端口 27149（`api.rs`）
- SFTP 使用独立 SSH 连接，不阻塞终端
- 文件传输在后台执行，通过 Events 通知前端
- 连接数据存储在后端 SQLite，密码使用 AES-256-GCM 加密。正式构建的主密钥是随机生成、存放在系统钥匙串里的
  （macOS Keychain / Windows 凭据管理器 / Linux Secret Service），数据库文件本身不含足以解密的信息。
  **开发构建默认不用钥匙串**：ad-hoc 签名的二进制每次重编签名都会变，macOS 会为每次重编弹一次授权框；
  联调钥匙串路径时设 `ITERMINAL_KEYCHAIN=on`。`ITERMINAL_KEYCHAIN=off` 是排障用的退路（退回按机器标识派生的 v2 密钥）。
  取值 `on / true / yes / 1` 打开，`off / false / no / 0` 以及认不出的值关闭（忽略大小写与首尾空白），关闭的原因会进诊断信息；
  正式构建里被环境变量关掉时标准错误会有一行日志
- Shell 输出通过 Events 推送，事件名格式 `shell-output-{shellId}`
- 关闭会话时需调用 `unlisten()` 取消事件订阅
- CI 在 `.github/workflows/ci.yml`：push 到 main 时跑前端（Lint + 类型检查 + 测试 + 构建）和 Rust 测试（Ubuntu，含 MCP 契约测试），最先校验 `license.rs` 是 Free stub。**macOS 的 Rust 测试只在 PR、每日定时（UTC 12:00）和手动触发时跑**，推到 main 和被发版调用（release.yml 传 `skipMacos: true`）时跳过——GitHub 托管的 macOS runner 容量紧张，多发一次 job 就多一次排队超时的机会（2026-12-28 发 v0.1.6 时重试了 4 次才排到）；发版的 macOS 构建本身在 macOS 上编译全部代码。发版在 `release.yml`，打 tag 触发
- 测试覆盖: 前端 vitest（组件/单测，`pnpm test:run`），后端 `cargo test --lib`；浏览器 E2E 已移除（旧套件 mock 掉 Tauri 且长期失修，不再作为门禁）
- russh 使用原生 async/await；rmcp 使用 edition 2024，需要 Rust 1.85+；`app_instance.rs` 用标准库文件锁 `File::try_lock`，需要 Rust 1.89+（以 1.89 为准）
- License 系统: 免费版 3 连接限制，付费版无限连接
- 商业版构建: `../iterminal-pro/scripts/build-pro.sh` (从私有仓库复制代码后构建)；克隆后先执行一次 `git config core.hooksPath .githooks` 启用提交前校验
- MCP server 内置于应用可执行文件：`iterminal --mcp`（stdio）/ `--mcp-sse`，Rust 实现，运行不需要 Node.js；接入方式为设置页"复制安装指令"（agent 自安装，command 直接指向可执行文件）。旧版注册（node + ~/.iterminal/bin/mcp-launcher.mjs）由 app 启动时改写成转调原生 server（mcp_register.rs，只有正式构建维护）
- 应用没开时，工具调用会在后台把它拉起来（mcp/autostart.rs）：GUI 进程启动时占 `~/.iterminal/app-<端口>.lock`（app_instance.rs），MCP 靠它区分「没启动」和「在运行但 MCP 服务没开」，后者尊重设置、不启动也不替用户开开关。只有工具调用会触发拉起（`ApiClient::for_tool_calls`），resources/list 不会；指定了 ITERMINAL_API_BASE（契约测试的假应用）时不拉起
- 开发构建与正式版按同一套 `cfg!(debug_assertions)` 区分：API 端口 27150 / 27149、数据库 `iterminal-dev.db` / `iterminal.db`、token 文件 `~/.iterminal/mcp_token-dev` / `mcp_token`（路径函数在 api.rs 的 `mcp_token_file_path`，MCP 侧共用同一个）、实例锁 `app-<端口>.lock`。旧版启动器只有正式构建维护。两个构建可以同时运行，新增这类本机共享状态时要跟着分开。
  例外：凭据主密钥的「取或建」互斥锁 `credential-master-key.lock` 是 dev / 正式共用的——钥匙串条目本身分开，共用一把锁无害。
  `iterminal --mcp` 进程不碰钥匙串和数据库（`main.rs` 里在初始化之前就返回）
- 字体列表缓存在 localStorage，首次加载后不再重复加载
- 连接列表在启动时预加载到 store，全局共享状态
- 命令历史在数据库启动时自动清理过期和孤立记录

## 新窗口功能

**拖拽连接到边缘创建新窗口**：
- 拖拽连接 tab 到窗口边缘 60px 区域触发
- 显示绿色边框视觉提示
- 释放后创建新窗口，包含完整终端功能

**新窗口架构**：
```
TerminalWindow.tsx
    └── 解析 URL 获取 windowLabel
    └── 调用 get_terminal_window_data 获取连接数据
    └── 连接 SSH + 获取新 shellId
    └── restoreConnection() 到 store
    └── 渲染 <Terminal singleConnectionMode /> 复用主窗口组件
```

**新窗口特性**：
- 复用主窗口 Terminal 组件，功能完全一致
- 全屏按钮在右侧工具栏顶部
- 关闭最后一个会话后自动关闭窗口
- 不显示空状态页面

**主窗口空状态**：
- 显示最近 5 个连接，点击直接连接
- 显示「连接管理」按钮跳转到连接页面

**权限配置** (`capabilities/default.json`)：
- `windows: ["*"]` 允许所有窗口（包括新窗口）访问权限
- `core:event:allow-listen` 允许事件监听
- `core:window:allow-close` 允许关闭窗口

## 安全注意事项

- **主机密钥验证已跳过** - `check_server_key` 无条件返回 true
- 生产环境应实现 known_hosts 验证或让用户确认新主机
- **认证方式**：支持密码认证和 SSH 密钥认证
  - 密码：AES-256-GCM 加密存储，主密钥存系统钥匙串（见下方「凭据加密」）
  - 密钥：支持 OpenSSH 和 PEM 格式私钥文件
  - 密钥路径支持 `~` 展开（如 `~/.ssh/id_rsa`）

- **凭据加密提升的是机密性，不是完整性**：数据库文件单独泄露解不开；但为了兼容老数据，v2 / 无前缀的旧密文仍被接受，
  能写数据库却拿不到钥匙串的人可以用公开的机器标识派生 v2 密钥去伪造一条凭据（启动迁移还会把它换成 v3）。
  不要把它当成防篡改手段
- **密文版本**：带前缀——`v3:` 钥匙串主密钥（当前）、`v2:` 按机器标识派生；无前缀是更早的 v1 / v0。解密按前缀各找各的密钥。
  主密钥可用时每次启动都把还不是 v3 的密文换成 v3（已经是 v3 的只核对还能不能解开、不重写）
- **钥匙串不可用时**（没有桌面会话的 Linux、用户在授权框上点了拒绝、`ITERMINAL_KEYCHAIN=off`）：新密文退回 v2；
  已有的 v3 密文只是暂时读不出来（「暂时锁住」= v3 密文 + 此刻没有主密钥），除了用户显式删除连接，任何路径都不会改写或
  删除它——迁移跳过它；保存连接、合并导入时如果没传新密码（空串也算没传）就保留原密文（只改名称 / 分组、批量改分组都安全）；
  带密码导出（只看选中的连接）、全量备份 / 同步、覆盖导入会直接报错而不是产出缺密码的文件或删掉它们。钥匙串恢复后重启即可。
  「没传就保留」对任何现在解不开的密文都成立（包括损坏的、别的机器写的、主密钥被更换后的 v3）——它可能还找得回来，
  留着也不碍事；但导出 / 导入的拦截只认「暂时锁住」，否则一条坏密文会把这些操作永久拦住
- **主密钥条目被删除或更换**（用户手动清了钥匙串、恢复了别的机器的数据库）：旧的 v3 密文永久解不开，只能重新填写。
  应用不会察觉这种情况并照常生成新密钥，所以「复制诊断信息」里会单独报「有 N 条凭据已解不开」——摘要里也会有
- **诊断信息的三种状态**：钥匙串在用且都能解开；钥匙串不可用、有 N 条凭据暂时解不开；钥匙串在用但有 N 条已解不开。
  如果连库里的凭据都统计不了（数据库出错），摘要写「凭据状态未知（统计失败）」并附提醒，不会显示成一切正常
- **macOS 上的授权框**：应用目前是 ad-hoc 签名（`signingIdentity: "-"`）。启用钥匙串时每次启动都会读钥匙串
  （启动迁移需要主密钥），所以每次升级后的第一次启动会弹一次「iTerminal 想要使用钥匙串中的机密信息」，点「始终允许」即可，
  下次升级前不再弹；即使库里一条凭据都没有也会弹。用 Developer ID 签名后可避免
- **主密钥的创建是跨进程互斥的**（`~/.iterminal/credential-master-key.lock`）：应用不阻止开第二个实例，自动拉起也可能同时
  起多个；钥匙串后端都是「有就覆盖」，不互斥的话并发的实例会各拿到一把密钥（`iterminal --mcp` 进程不碰钥匙串和数据库）。
  拿不到锁的进程只读不建：读不到就退回 v2
- **换电脑 / 重装系统**：v3 密文绑定本机的钥匙串，只拷走数据库文件是解不开的。带密码迁移用应用内的导出
  （勾选包含密码）或 WebDAV / Gist 同步——同步包由同步口令派生密钥加密、与机器无关，导入时会在本机重新加密
