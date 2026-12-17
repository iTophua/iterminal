<div align="center">

# iTerminal

**轻量、现代、支持原生 MCP 与 AI 联动的跨平台 SSH 连接管理器**

[![CI](https://github.com/iTophua/iterminal/actions/workflows/ci.yml/badge.svg)](https://github.com/iTophua/iterminal/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Tauri 2](https://img.shields.io/badge/Tauri-2.x-24C8DB?logo=tauri&logoColor=white)](https://tauri.app/)
[![React 19](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)](https://react.dev/)
[![Rust](https://img.shields.io/badge/Rust-russh-orange?logo=rust&logoColor=white)](https://www.rust-lang.org/)

支持 **macOS (Apple Silicon)** · **Windows (x64)** · **Linux (x64)**

[核心特性](#-核心特性) · [界面预览](#-界面预览) · [MCP 集成](#-原生-mcp-集成) · [路线图](#-路线图-roadmap) · [本地开发](#-安装与本地开发)

</div>

---

## ✨ 为什么选择 iTerminal？

- **极速轻量**：基于 Tauri 2 + Rust（`russh` / `russh-sftp`），无 Electron 内存负担，启动快、体积小。
- **双工作区布局**：
  - **经典布局**：现代 macOS 外壳包圆角悬浮卡片设计，左侧栏支持一键完全收起，红绿灯与连接 Tab 同行不换行。
  - **驾驶舱布局**：多浮动终端窗口 + 底部缩略停靠栏 + 右侧工具抽屉 + `⌘K` 全局命令面板，适合同时盯多台服务器。
- **原生 Rust MCP**：直接运行 `iterminal --mcp`（无需 Node.js），支持应用未启动时后台自动拉起，AI 执行的命令和文件操作实时同步到前端终端，全程可见。
- **开箱即用的运维工具链**：SFTP 文件管理（含 sudo 提权上传 & CodeMirror 6 编辑）、系统监控、Docker 容器管理、跳板机、批量并发执行、全环境命令建议、在线自动更新。

---

## 📸 界面预览

<table>
  <tr>
    <td width="50%"><img src="./assets/screenshots/screenshot1-connections.png" alt="连接管理" /></td>
    <td width="50%"><img src="./assets/screenshots/screenshot2-terminal.png" alt="终端工作区" /></td>
  </tr>
  <tr>
    <td align="center"><sub>连接管理（圆角卡片布局 + 多分组 + 本地终端）</sub></td>
    <td align="center"><sub>终端工作区（关键字高亮 + 底部快捷命令条）</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="./assets/screenshots/screenshot3-filemanager.png" alt="SFTP 双栏视图" /></td>
    <td width="50%"><img src="./assets/screenshots/screenshot4-monitor.png" alt="端到端加密同步与卡片式设置" /></td>
  </tr>
  <tr>
    <td align="center"><sub>SFTP 本地-远程双栏视图（一键互传 + 断点续传）</sub></td>
    <td align="center"><sub>多设备端到端加密同步（同步文件夹 / GitHub Gist / WebDAV）</sub></td>
  </tr>
</table>

---

## 🚀 核心特性

### 终端与工作区
- **多标签与嵌套分屏**：连接标签拖拽排序、拖出独立窗口、水平/垂直嵌套分屏、全屏与多会话输入广播。
- **全环境命令建议（Ghost Text）**：跨所有连接打通命令历史建议，支持导入服务器 `~/.bash_history` / `~/.zsh_history`，当前环境优先。
- **终端搜索与日志**：全文搜索（正则/全词）、可选纯文本会话日志自动落盘、自定义快捷键。
- **多套明暗主题**：7 套应用配色主题（浅色/深色自动适配）+ 3 套驾驶舱主题。
- **开箱即用的编程字体**：内置 Maple Mono 并默认启用，也可切换到本机已装的任意等宽字体。

### 连接与安全
- **全面认证方式**：密码、私钥（含口令）、`ssh-agent`、键盘交互二次验证（2FA）。
- **多级跳板机（ProxyJump）**：任意连接可指定另一条已保存连接作为跳板，支持多级嵌套。
- **主机密钥校验**：AES-256-GCM 加密存储凭据；自动记录主机指纹，密钥变更立即阻断警告，支持在「设置 → 安全」中管理已信任主机。
- **效率工具**：一键导入 `~/.ssh/config`（含跳板机关系）、多机批量并发执行命令并导出 CSV。

### SFTP、监控与 Docker
- **SFTP 文件管理**：树形/列表视图、拖拽上传下载、压缩解压、文件搜索、CodeMirror 6 语法高亮编辑、自动跟随终端 `cd` 目录（OSC 7）、目录无写权限时弹窗用 **sudo 提权上传**（密码仅经 SSH channel stdin 安全传输）。
- **系统监控**：实时 CPU、内存、磁盘、网络流量与进程管理。
- **Docker 管理**：容器列表/启停/日志/进入容器终端、镜像管理。

### AI 助手与在线更新
- **AI 助手**：OpenAI 兼容协议（支持 DeepSeek、OpenAI、Ollama、LM Studio 等），终端上下文多轮对话 + 智能体 Agent 自主诊断。
- **在线更新**：发现新版本后后台自动下载，点「立即更新」马上安装并重启，没点的话下次启动自动装好（更新包带签名校验）；「设置 → 关于」可检查更新、查看历史版本更新记录。

---

## 🤖 原生 MCP 集成

iTerminal 内置原生 Rust MCP Server（支持 stdio 与 SSE），可直接接入 Claude Desktop、Cursor、ZCode、OpenCode 等支持 MCP 的 AI 客户端：

```json
{
  "mcpServers": {
    "iterminal": {
      "command": "/Applications/iTerminal.app/Contents/MacOS/iterminal",
      "args": ["--mcp"]
    }
  }
}
```

- 零 Node.js 运行时依赖，Bearer Token 自动鉴权。
- 支持应用未启动时由工具调用自动后台拉起（尊重应用内 MCP 开关）。
- 内置独立「MCP 日志」页，完整记录每次 AI 调用与输出。

---

## 🗺️ 路线图 (Roadmap)

我们正在持续对标主流商业终端工具，以下特性正在规划与开发中：

- [x] **本地终端（Local Shell）**：内置本地 PTY（zsh / bash / PowerShell），支持与 SSH 会话共用多标签、分屏、高亮与快捷命令
- [x] **终端关键字高亮**：自动高亮 `ERROR` / `WARN` / `INFO` / IP 等关键日志，支持在设置页开关与自定义正则规则
- [x] **底部快捷命令条**：将高频运维命令钉在终端底部，一键点击发送，支持折叠与添加/删除
- [x] **远程文件调用本机编辑器自动回传**：右键使用本机编辑器打开远程文件，保存时自动 SFTP 同步回服务器
- [x] **ZMODEM (`rz` / `sz`) 传输**：在不支持直连 SFTP 的跳板机/堡垒机场景下自动检测握手并弹窗收发文件
- [x] **SFTP 断点续传**：大文件上传/下载中断（取消、断网、应用退出）后，点「重试」自动从断点继续传；源文件变了会自动从头传
- [x] **SFTP 本地-远程双栏视图**：左右并排浏览本地与远程目录，支持一键上传与下载
- [x] **多设备端到端加密同步**：支持同步文件夹（iCloud Drive / OneDrive 等）、GitHub 私有 Gist、WebDAV 三种方式，统一经 AES-256-GCM 端到端加密上传与拉取主机配置
- [ ] **正式代码签名与公证**：Apple Developer 公证（macOS）与代码签名（Windows），消除系统拦截提示

---

## 🛠️ 安装与本地开发

### 环境要求

- **Node.js** >= 20 & **pnpm** >= 10
- **Rust** >= 1.89
- **macOS**：Xcode Command Line Tools（`xcode-select --install`）
- **Windows**：Visual Studio Build Tools（C++ 桌面开发）+ WebView2 Runtime
- **Linux (Ubuntu/Debian)**：
  ```bash
  sudo apt update
  sudo apt install -y libgtk-3-dev libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev
  ```

### 本地开发

```bash
# 1. 克隆仓库
git clone https://github.com/iTophua/iterminal.git
cd iterminal

# 2. 启用提交前钩子（校验公开仓库 license.rs）
git config core.hooksPath .githooks

# 3. 安装依赖
pnpm install

# 4. 启动开发模式
pnpm tauri dev
```

### 构建打包

```bash
# 全平台构建
pnpm tauri build

# macOS 快速构建 DMG（通过 scripts/make-dmg.sh 直接生成）
pnpm run dist
```

### 技术栈

| 层级 | 技术 |
|---|---|
| 桌面框架 | Tauri 2 |
| 前端 | React 19 · TypeScript 5 · Vite 7 · Ant Design 6 · xterm.js 6 · CodeMirror 6 · Zustand |
| 后端 | Rust · Tokio · russh 0.50 · russh-sftp 2 · rusqlite · Axum · rmcp |

---

## 🤝 参与贡献

欢迎通过 [Issues](https://github.com/iTophua/iterminal/issues) 提交 Bug 反馈或功能建议，也欢迎直接提交 Pull Request。提交前请确保以下命令全部通过：

```bash
pnpm exec tsc --noEmit
pnpm exec vitest run
cargo test --manifest-path src-tauri/Cargo.toml
```

## 📄 开源协议

本项目基于 [MIT License](./LICENSE) 开源。

内置的 Maple Mono 字体版权归 Maple Mono Project Authors 所有，按 [SIL Open Font License 1.1](./src/assets/fonts/OFL.txt) 授权（许可证全文也可在「设置 → 关于」中查看）。
