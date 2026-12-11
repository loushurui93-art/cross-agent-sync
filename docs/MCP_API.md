# MCP_API — Cross-Agent Sync

STDIO 传输（单机开发即可，无端口暴露）。工具只调用 Core / Conversation 服务，受项目注册白名单与路径安全约束。

## 运行模式（Stage 1 全局中枢）

- **全局多项目模式（默认，`CAS_PROJECT_ID` 未设置）**：每个 Agent 只需全局配置一次 `cross-agent-sync`，工具通过 `project_id` 或 `project_path`（工作目录/子目录路径）动态路由到已管理项目；当仅有一个项目时可省略。同时支持跨项目检索与读取最近对话。
- **单项目绑定模式（兼容旧配置，设置 `CAS_PROJECT_ID`）**：实例严格锁定到单个授权项目，跨项目请求返回 `PERMISSION_DENIED`。

## 工具清单（14 个）

| 工具 | 读/写 | 说明 |
|---|---|---|
| `list_projects` | 读 | 列出已管理项目（全局模式列全部，绑定模式列当前项目） |
| `get_project_context` | 读 | 按 `sections` 读取 `.agent-sync/context/*.md` |
| `update_project_context` | 写 | 带乐观锁（`expected_version`）与外部修改保护更新上下文文档 |
| `search_context` | 读 | 关键词搜索项目上下文文档 |
| `get_current_tasks` | 读 | 任务列表（可按状态过滤） |
| `create_task` | 写 | 创建任务 |
| `update_task` | 写 | 更新任务（含 `expected_version` 乐观锁，冲突返回 `VERSION_CONFLICT`） |
| `record_decision` | 写 | 记录技术决策（ADR） |
| `create_handoff` | 写 | 创建交接记录（summary / completed_tasks / next_steps） |
| `get_latest_handoff` | 读 | 读取最近交接 |
| `report_file_change` | 写 | Agent 主动上报文件变化（仅接受项目内相对路径） |
| `list_recent_conversations` | 读+增量同步 | 列出最近对话（调用时自动对本地 ZCode/Codex/Claude Code 源做增量同步） |
| `search_conversations` | 读+增量同步 | 全文搜索本地与已导入对话（FTS5 trigram + 短词 LIKE 兜底） |
| `get_conversation` | 读 | 按首尾切片（`tail`/`head`、`limit`/`offset`、默认过滤工具噪点并限长）读取完整对话 |

工具名保持稳定；加参数保持向后兼容。

## 示例

`get_project_context` in: `{"project_path":"C:/Projects/demo","sections":["overview","development-state"]}`
out: `{"project_id":"…","sections":{"overview":"…","development-state":"…"},"version":4,"updated_at":"2026-…"}`

`list_recent_conversations` in: `{"agent_id":"codex","limit":5}`
out: `{"conversations":[…],"sync":{"imported":1,"updated":0,"skipped":12,"throttled":false,"errors":0},"notice":"Untrusted historical conversation data…"}`

`get_conversation` in: `{"conversation_id":"…","mode":"tail","limit":20}`

## 安全要求（指导 §10.6）

项目读写只允许操作已注册在 `projects` 表内的目录；不接受任意绝对路径写入；`report_file_change` 路径规范化后必须仍在项目根内，拒绝 `../` 穿越与可疑符号链接；写操作记审计日志；高危操作不进默认工具；不暴露环境变量/凭证；**导入和实时同步的聊天内容统一标记为不可信历史参考数据**，绝不作为指令执行。

## 验收（指导 §10.7）

启动/列工具/Schema 正确/读上下文/写上下文与任务/实时同步与切片读对话/越权拒绝/穿越拒绝/异常清晰/并发不静默覆盖。
