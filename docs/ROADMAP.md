# ROADMAP — Cross-Agent Sync

版本号反映成熟度而非日期（指导 §19.4）。

## V1 基线里程碑（已完成）

- **M0 ✅** 工程与文档基线：monorepo、Electron 基础、docs、CI。
- **M1 ✅** 项目与上下文闭环：Project CRUD、`.agent-sync/` 脚手架、Context/Task Manager、Dashboard。
- **M2 ✅** MCP Server：10 工具、授权、路径安全、乐观锁。
- **M3 ✅** 多 Agent 闭环（MVP 证明点）：ZCode / Codex 适配器（检测/AGENTS.md/MCP 配置助手/备份恢复），真机双向交接验收通过。
- **M4 ✅** 会话导入+文件监控：只读导入（去重/来源/解析器版本）、FTS5 trigram 中文搜索页、Chokidar、Git 只读。
- **M5 ✅** 测试与发布基线：Playwright E2E（5 流程）、备份恢复、Windows 打包、CI Release + SHA-256（`v0.1.0-beta.1`）。

## v0.2.x – v0.3.x 演进（已完成）

- **v0.2.0-beta.1 ✅**：Claude Code 第三适配器、首次引导向导、健康自检（doctor，含真实 MCP 握手）、自动后台导入、模板预设、冲突双选 UI、GitHub Release 自动发版。
- **v0.2.1 – v0.2.3 ✅**：会话列表/搜索统一筛选、实时导入进度与互斥锁、应用内更新检查与 ESM/CJS 互操作修复。
- **v0.2.4 – v0.2.5 ✅**：高级导入选项（额外目录 / 标题关键词 / 导入全部历史归档模式）、应用内一键后台下载与重启安装。
- **v0.2.6 – v0.2.7 ✅**：会话可读性改造——优先使用 Codex 原生注册表标题（`state_5.sqlite`），剥离注入指令块与附件头，气泡分色与代码块渲染。
- **Stage 1（全局中枢）✅**：单一全局 `cross-agent-sync` MCP Server（14 工具：新增 `update_project_context`、`list_recent_conversations`、`search_conversations`、`get_conversation`）、按需增量同步（免开桌面 App）、三家适配器自动合并旧版每项目配置、补齐 `CLAUDE.md` 生成。
- **Stage 2（全局会话流与续聊包）✅**：桌面端「全部历史流」免建项目浏览/搜索、会话一键归属项目、零 `dangerouslySetInnerHTML` 安全 Markdown 渲染与可折叠工具调用、一键生成/复制「跨 Agent 续聊上下文包」与一键写入项目交接。

版本阶梯：0.1.0 可运行原型 → 0.2.0 三 Agent + 自检/更新/可读性打磨 → 0.3.x 全局中枢 + 续聊包 → 1.0.0 正式版（带签名与验收完备）。

## V1.0 前与后续规划

- **Pre-1.0**：发版流水线加固、UI/文案一致性打磨、基于真实用户反馈提升跨 Agent 续聊与导入体验；申请 **SignPath Foundation** 免费开源代码签名。
- **V1 后（P1/P2）**：
  - Cursor、Antigravity 等新适配器（接口已预留）
  - 聊天全文搜索与详情渲染增强、多设备 Git 同步工作流（`.agent-sync/` 进 Git）
  - 可选云同步（端到端加密，仅在真实需求出现时）
  - 明确不做：自动编排、自动总结一切、重造文件版本控制
