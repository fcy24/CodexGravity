# CodexGravity 任务清单（TASKS.md）

## Phase 1：Windows 正式网关
- [x] `src/gateway/compat.mjs`：MSIX 包版本、内置 `codex.exe`、`CODEX_APP_SERVER_WS_URL` 及环境兼容性检测
- [x] `src/gateway/ws-server.mjs`：零依赖 RFC6455 WebSocket 服务端
- [x] `src/gateway/desktop-proxy.mjs`：高熵路径令牌 + `ChatGPT.exe` PID 校验 + 单连接限制 + 精准 `desktop.*` 内存配置保护
- [x] `src/gateway/process-manager.mjs`：官方 `codex app-server` 启动/探活/故障恢复、`Invoke-CommandInDesktopPackage -PreventBreakaway` 包内启动、优雅退出与临时文件清理
- [x] `tests/phase1.test.mjs`：Phase 1 单元与集成测试（3/3 通过）

## Phase 2：Codex 核心协议适配
- [x] `src/protocol/event-filter.mjs`：严格白名单业务事件过滤、字段脱敏与单调递增 `seq` 环形缓冲
- [x] `src/protocol/approval-arbitrator.mjs`：审批仲裁器（防重 `409`、TTL 过期 `410`、未知 `404`、永不自动批准）
- [x] `src/protocol/codex-hub.mjs`：官方 `app-server` 客户端中枢（请求 ID 隔离、订阅竞态修复、分页历史、发送/中断、模型/档位/额度查询、断线自动恢复）
- [x] `tests/mock-app-server.mjs` + `tests/phase2.test.mjs`：基于模拟后端的完整协议与审批仲裁测试（2/2 通过）

## Phase 3：稳定连接模块
- [x] `src/network/e2ee.mjs`：P-256 ECDH + HKDF-SHA256 + AES-256-GCM 应用层端到端加密与防重放计数器
- [x] `src/network/qr.mjs`：纯 JS 二维码 SVG/ASCII 生成器（零外部依赖）
- [x] `src/network/keepalive.mjs`：Windows 动态防休眠（`SetThreadExecutionState`）与局域网/Tailscale 跨网地址发现
- [x] `src/network/mobile-bridge.mjs`：鉴权 HTTP API + 手机 WebSocket（心跳、断线增量补偿 `since=seq`、可选 E2EE 通道）
- [x] `tests/phase3.test.mjs`：连接鉴权、E2EE、心跳重连与增量补偿自动化测试（3/3 通过）

## Phase 4a：手机轻量 Web MVP
- [x] `src/web/index.html` + `app.js` + `styles.css` + `manifest.json`：完整手机端单页 PWA（12 项必选功能齐全）
- [x] `src/index.mjs`：正式网关主入口（串联 Phase 1–4a）
- [x] `tests/phase4.test.mjs`：端到端模拟联调测试（通过）

## Phase 4b & Phase 5：原生 Android APK、兼容性与交付
- [x] `android/`：原生 Android 客户端工程（Java + 前台保活服务 + Wi-Fi/5G 切网监听重连 + WebView）
- [x] `android/build-apk.ps1` + `dist/CodexGravity.apk`：已使用纯直连安装的 Android SDK `platforms;android-34` + `build-tools;35.0.0` 编译、对齐、签名并通过 `apksigner verify`（v2/v3）
- [x] `scripts/启动CodexGravity.cmd`（GBK+CRLF）与 `scripts/start-codexgravity.ps1`（UTF-8 BOM+CRLF）
- [x] `README.md`（简洁中文安装使用说明）+ 安全静态审计 + `TEST_REPORT.md` 最终汇总

## V0.2：UI 与用户体验全面优化
- [x] 第一阶段：基线标签 `v0.2-baseline`、改造前多屏/性能审计与统一 Design System（`src/web/css/tokens.css`、`src/web/js/icons.js`）
- [x] 第二阶段：52px 单层顶栏、模型底抽屉、增量 DOM 聊天流、完整 Markdown/代码高亮/折叠、智能滚动与草稿持久化
- [x] 第三阶段：Agent 真实工作过程卡片（命令/Git/文件 Diff/工具）与高风险二次确认审批卡片
- [x] 第四阶段：客户端 LRU 会话缓存、六类连接故障诊断、Android 移除冗余顶栏并接入 `CodexGravityNative` 桥接与返回手势
- [x] 第五阶段：设置与双窗口实时额度页、320–412dp 零溢出复测、对比截图、14/14 自动化测试与 `v0.2.1` 签名 APK 打包
