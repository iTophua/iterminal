## 改动说明

<!-- 简述本次 PR 解决了什么问题或新增了什么功能 -->

## 关联 Issue

<!-- 如：Closes #123（没有可删掉） -->

## 验证清单

- [ ] 前端类型检查与测试通过（`pnpm exec tsc --noEmit`、`pnpm exec vitest run`）
- [ ] Rust 测试与 MCP 契约测试通过（`cargo test`、`node scripts/mcp-contract.mjs`）
- [ ] 未修改 `src-tauri/src/commands/license.rs`（`bash scripts/check-license-stub.sh` 通过）
- [ ] 如新增/变更面向用户的功能，已同步更新 MCP 工具定义与实现
