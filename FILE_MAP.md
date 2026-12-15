# CodexGravity 文件索引（FILE_MAP.md）

| 路径 | 职责 |
| :--- | :--- |
| `AGENTS.md` | 工程安全红线、技术栈与提交约定 |
| `ARCHITECTURE.md` | 系统总体拓扑与核心架构决策 |
| `PROTOCOL.md` | Codex JSON-RPC 2.0 白名单与手机端 API/WS 契约 |
| `PROGRESS.md` | 阶段进度与里程碑记录 |
| `TASKS.md` | 各阶段任务清单 |
| `TEST_REPORT.md` | 自动化与联调测试汇总报告 |
| `docs/phase0/` | Phase 0 全阶段可行性与真机验证归档报告 |
| `src/gateway/` | Phase 1：版本检测、安全代理、MSIX 启动器、进程与保活管理 |
| `src/protocol/` | Phase 2：Codex 协议中枢、白名单过滤、审批仲裁器、增量缓冲 |
| `src/network/` | Phase 3：局域网/跨网接入、二维码配对、E2EE、防休眠、Mobile Bridge |
| `src/web/` | Phase 4a / V0.2：零构建手机 PWA（`css/tokens.css`、`js/icons.js`、`js/markdown.js`、`js/cache.js`、`js/agent-cards.js`、`js/settings-view.js`） |
| `docs/v0.2/` | V0.2 设计系统、优化前后对比截图、多屏/性能实测 JSON 与交付报告 |
| `android/` | Phase 4b：原生 Android 客户端工程（Kotlin + 前台服务保活 + WebView/切网重连） |
| `scripts/` | Windows 一键联动启动脚本（GBK `.cmd` / UTF-8 BOM `.ps1`） |
| `tests/` | 全量自动化测试与模拟 `app-server` |
