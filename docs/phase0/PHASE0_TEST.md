# CodexGravity Phase 0 最小化联动验证报告（PHASE0_TEST.md）

> **测试日期**：2026-12-15  
> **测试目标**：单独验证隐藏环境变量 `CODEX_APP_SERVER_WS_URL` 对 Windows 原生 Codex Desktop（`OpenAI.Codex 26.1212.2500.0`）的实际作用。  
> **安全与隔离保障**：使用独立临时 `userData` 与空 `CODEX_HOME` 启动隔离测试实例，不修改系统永久环境变量、注册表、快捷方式与现有 Codex 配置，不读取或导出任何账号凭据，不碰现有运行中的 Codex Desktop（PID `21508`），全程 **0 模型额度消耗**。

---

## 1. 核心结论（逐项回答）

| 验证问题 | 实测结论 | 关键证据 |
| :--- | :--- | :--- |
| **1. 是否成功连接？** | **是（100% 成功）** | 隔离版 Codex Desktop 启动后仅 **4.98 秒**，主动向本地测试服务 `ws://127.0.0.1:51639` 发起 WebSocket 握手并成功升级为 `HTTP 101`。 |
| **2. 是否确认桌面端使用了指定 WebSocket？** | **是（双重实证确认）** | ① 握手后 5ms 立即在 WebSocket 上发来标准 JSON-RPC 2.0 `initialize` 及后续引导期 RPC；② 该测试实例的 8 个子进程中 **0 个私有 `codex.exe app-server`**，证明完全跳过了默认私有 `stdio` 后端。 |
| **3. 还缺少哪些协议能力？** | **引导期与业务期完整 RPC（由官方 `app-server` 补齐）+ 代理层安全鉴权与扩展能力透传** | 见第 3 节详细清单。 |
| **4. 下一步真实会话联调需要什么条件？** | **本地透明鉴权代理 + 真实官方 `codex app-server` 后端 + 桌面端内置工具兼容性检查** | 见第 4 节详细清单。 |

---

## 2. 独立临时启动方案与实测日志记录

### 2.1 独立临时启动方案（零污染）
通过临时测试脚本仅向单次子进程注入以下环境变量与参数（不写注册表、不改系统变量、不改原快捷方式）：
- **可执行文件**：`C:\Program Files\WindowsApps\OpenAI.Codex_26.1212.2500.0_x64__2p2nqsd0c76g0\app\ChatGPT.exe`
- **隔离参数**：`--user-data-dir=<临时目录>\userData`
- **临时环境变量**：
  - `CODEX_APP_SERVER_WS_URL=ws://127.0.0.1:<随机空闲端口>`（本次为 `51639`）
  - `CODEX_ELECTRON_USER_DATA_PATH=<临时目录>\userData`
  - `CODEX_HOME=<临时目录>\codex_home`（空目录，完全隔离真实 `~/.codex` 会话与 `auth.json`）
  - `CODEX_ELECTRON_START_IN_BACKGROUND=1`

### 2.2 握手与协议交互实测时间线（已脱敏）

1. **`13:52:44.035Z`** — 本地测试 WebSocket 服务启动，监听 `ws://127.0.0.1:51639`。
2. **`13:52:44.054Z`** — 拉起隔离版 Codex Desktop（测试主进程 PID `38864`）。
3. **`13:52:49.037Z`** — 收到桌面端主动发起的 WebSocket 升级请求：
   - 路径：`/`
   - 请求头：`upgrade: websocket`、`connection: Upgrade`、`sec-websocket-version: 13`、`x-codex-app-server-compression: zstd-stream-v1`、`host: 127.0.0.1:51639`
   - **重要观察**：握手请求**未携带 `Authorization` 或任何子协议令牌头**；服务端不返回压缩协商头时，桌面端自动平稳回退为标准纯文本 JSON 帧（`opcode=1`）。
4. **`13:52:49.038Z`** — 测试服务返回 `HTTP 101 Switching Protocols`，连接建立。
5. **`13:52:49.043Z`** — 桌面端发来第一条 JSON-RPC 2.0 请求 `initialize`（`id: "__codex_initialize__"`）：
   - `clientInfo`：`{ "name": "Codex Desktop", "title": "Codex Desktop", "version": "26.1212.21740" }`
   - `capabilities`：声明支持 `experimentalApi: true`、`requiredHumanApproval: true`、`mcpServerOpenaiFormElicitation: true`、`requestAttestation: true`、`extensions`（含 `io.modelcontextprotocol/ui` 与 `openai/elicitation`），并通过 `optOutNotificationMethods` 屏蔽了 70 余条旧版 `codex/event/*` 通知（表明桌面端只消费新版 v2 事件流）。
   - 测试服务返回模拟的 `initialize` 成功响应。
6. **`13:52:49.062Z` – `13:52:49.066Z`** — 桌面端立刻连续发起引导期 RPC：
   - `getAuthStatus`（`paramsKeys: ["includeToken", "refreshToken"]`，共 3 次）
   - `account/read`（`paramsKeys: ["refreshToken"]`，共 2 次）
   - `configRequirements/read`（`paramsKeys: null`，1 次）
   - 因模拟服务未实现上述接口（返回 `-32601`），桌面端停留在引导期，未继续发送 `thread/list` 等业务请求，全程 0 模型调用。
7. **`13:52:56.394Z`** — 采样 PID `38864` 的全部 8 个子进程（`crashpad-handler`、`gpu-process`、`NetworkService`、`StorageService`、2 个 `NodeService`、2 个 `renderer`），**确认没有启动任何 `codex.exe` 私有后端子进程**。
8. **`13:52:56.690Z`** — 仅终止测试进程树（PID `38864`），原运行中的 Codex Desktop（PID `21508`）不受影响。

### 2.3 错误与警告日志记录
- **测试服务侧**：仅在终止测试进程时产生预期的连接断开日志 `read ECONNRESET`；无协议解析错误或帧格式错误。
- **桌面端 `stderr` 非致命日志**：
  - `Failed opening key Software\Chromium to set usagestats; result: 5`（隔离普通权限进程写统计注册表被拒，无害）
  - `[windows-updater] Could not register Windows restart preference: 该进程没有程序包标识符`（直接运行 `ChatGPT.exe` 而非通过 MSIX AppModel 启动时，无法注册 Windows 重启偏好，不影响核心 WebSocket 通信）

---

## 3. 还缺少哪些协议与工程能力

1. **完整官方 `app-server` RPC 能力（无需手写，由真实后端透传）**：
   - 引导期必需：`getAuthStatus`、`account/read`、`configRequirements/read`、`config/read`、`model/list`、`skills/list`。
   - 会话与同步期必需：`thread/list`、`thread/loaded/list`、`thread/read`、`thread/start`、`thread/resume`、`turn/start`、`turn/interrupt`，以及审批交互（`item/commandExecution/requestApproval`、`item/fileChange/requestApproval`、`serverRequest/resolved`）。
2. **本机安全鉴权代理层（关键安全缺口）**：
   - 实测证实桌面端连接 `CODEX_APP_SERVER_WS_URL` 时**不带 Bearer 令牌**。绝不能直接让真实 `codex app-server` 在 `127.0.0.1` 裸跑无鉴权 WebSocket（存在 `openai/codex#61463` 本机任意进程提权风险）。
   - 必须由 CodexGravity 本地代理层居中转发：对下游（桌面端）做来源限制与高危 RPC 过滤（如拦截未授权的 `environment/add`），对上游（官方 `codex app-server`）使用 `--ws-auth capability-token` 或 `stdio://` 隔离保护。
3. **多客户端广播与并发协调层**：
   - 将桌面端与手机端（经 E2EE 网关）的双路连接汇聚到同一个后端 `app-server`，实现实时流（`item/agentMessage/delta`）扇出、审批请求同步与 `serverRequest/resolved` 状态联动，以及双端同时发送消息时的写者互斥保护。
4. **可选性能优化（非阻塞）**：
   - 桌面端主动请求 `x-codex-app-server-compression: zstd-stream-v1`，但服务端不协商时会自动回退纯文本 JSON，初期代理可直接采用明文 JSON 透传以降低复杂度。

---

## 4. 下一步真实会话联调需要什么条件

若决定进入下一阶段（真实双端会话联调，消耗极少量模型额度），需满足以下 5 项条件：

1. **搭建最小本地透明代理（~100 行 Go/Node 脚本）**：
   - 后端拉起受保护的真实 `codex.exe app-server`（优先 `stdio://` 或带随机 `--ws-auth capability-token` 的 `ws://127.0.0.1`）；
   - 前端提供本机 WS 入口给 `CODEX_APP_SERVER_WS_URL`，并同时允许第二个测试客户端（模拟手机端）连入同一代理。
2. **明确授权并暂时关闭现有桌面端（或规划好 `CODEX_HOME`）**：
   - 真实联调需要复用你真实的 `~/.codex` 会话与已登录状态，为避免写锁冲突（`thread-writer-locks`），联调时应先正常退出默认打开的 Codex Desktop，再通过独立临时启动脚本打开联动版桌面端。
3. **验证内置工具兼容性**：
   - 重点观察通过 `CODEX_APP_SERVER_WS_URL` 启动后，桌面端自带的 `codex_app` 工具、文件 Diff 视图、终端命令审批弹窗是否正常显示且可由模拟手机端远程批准/拒绝。
4. **确认审批策略显式开启**：
   - 确保测试会话启用 `approvalPolicy: "on-request"` 与 `approvalsReviewer: "user"`，验证「桌面端弹窗 → 模拟手机端批准 → 桌面端弹窗自动消失并继续执行」闭环。
5. **预留极少量真实模型额度**：
   - 仅需 1 条极短测试提示（如让 Codex 执行一条需要审批的 `echo` 命令），即可完整验证「读取运行中会话 + 实时吐字 + 发消息 + 审批双端同步」四大核心指标。
