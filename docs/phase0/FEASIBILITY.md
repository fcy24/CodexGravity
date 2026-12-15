# CodexGravity 技术可行性验证报告（FEASIBILITY.md）

> **验证日期**：2026-12-15  
> **验证环境**：Windows 11 (`x86_64`, Build `26300`)  
> **验证约束**：只读观察、不修改 Codex 软件及配置、不触碰账号凭据、不绕过认证与审批、全程 **0 模型额度消耗**  
> **前置基线**：复用前期技术调研笔记结论，重点针对「Windows 原生 Codex Desktop 运行中会话实时双向同步」做本机实证。

---

## 1. 一句话核心结论

**按官方默认启动方式，目前无法直接接入 Windows 原生 Codex Desktop 正在运行的私有会话；但通过「官方共享 `codex app-server`（稳妥主线）」或「用隐藏参数 `CODEX_APP_SERVER_WS_URL` 引导桌面端连入本地网关（实验增强线）」，项目整体可行。**

### 核心能力达成度矩阵

| 核心需求 | 接入默认已打开的 Desktop 会话 | 接入官方共享 `codex app-server`（CLI / 网关） | 引导 Desktop 连接本地网关（`CODEX_APP_SERVER_WS_URL`） |
| :--- | :--- | :--- | :--- |
| 读取历史会话列表与内容 | **可行**（经磁盘 SQLite / rollout 恢复） | **可行** `[本机实测]` | **可行**（共享同一后端） |
| 读取**正在运行**的会话状态 | **不可行**（内存隔离，显示 `notLoaded`）`[本机实测]` | **可行** `[本机实测+协议核实]` | **理论可行** `[源码核实，待实机联调]` |
| 实时接收流式输出 | **不可行**（私有 `stdio` 管道不对外）`[本机实测]` | **可行**（`item/agentMessage/delta`）`[模拟实测]` | **理论可行**（同属一个 `app-server`） |
| 手机端发送消息与中断 | **不可行**（写锁冲突，无法注入当前 turn） | **可行**（`turn/start` / `turn/interrupt`） | **理论可行** |
| 审批弹窗双端实时同步 | **不可行** | **可行**（含 `serverRequest/resolved` 自动消弹窗） | **理论可行** |
| 长期稳定性 | — | **高**（纯官方公开协议） | **中**（依赖未文档化内部变量，更新可能变动） |

---

## 2. 本机实测事实（验证项 1 & 2）

### 2.1 本机版本与软件形态 `[本机实测]`
- **Windows 原生 Codex Desktop**：Microsoft Store / MSIX 包 `OpenAI.Codex` 版本 **`26.1212.2500.0`**（安装于 `C:\Program Files\WindowsApps\OpenAI.Codex_26.1212.2500.0_x64__2p2nqsd0c76g0`），配套运行时 `OpenAI.CodexPrimaryRuntime` **`26.1214.906.0`**。本质为 Electron + Chromium `159.0.8154.59`（主进程 `ChatGPT.exe`）。
- **桌面端内置后端**：`app\resources\codex.exe`，实测版本 **`codex-cli 0.178.0-alpha.5`**（高于本机独立安装的 CLI `0.171.0`）。
- **本地状态目录（`~/.codex`）**：包含 `state_5.sqlite`、`thread_history_1.sqlite`、`turn_metadata_1.sqlite`、`.codex-global-state.sqlite`、`sessions/` 以及 `thread-writer-locks/`；当前**不存在** `app-server-daemon/` 或 `app-server-control/` 目录。

### 2.2 运行时通信架构现场采样 `[本机实测]`
在 Codex Desktop 实际运行状态下采样进程树、TCP 端口与命名管道，获得以下铁证：
1. **私有 `stdio` 子进程**：桌面端拉起的后台核心进程命令行为：
   `codex.exe -c features.code_mode_host=true app-server --analytics-default-enabled ...`
   **不带任何 `--listen ws://` 或 `--listen unix://` 参数**，完全通过父子进程私有标准输入输出（`stdio://`）通信。
2. **零本地网络监听端口**：桌面端及其所有子进程均**未监听**任何本地 TCP 端口。
3. **无对外会话同步管道**：活跃命名管道仅为沙箱服务（`OpenAI.CodexSandbox.*`）、内部工具桥（`codex-app-tools-*`）以及 `browser-use` / `computer-use` / `mcp` 辅助管道；代码里定义过的 `\\.\pipe\codex-ipc` 在运行时**并未开启监听**，且在 `app.asar` 中已搜索不到旧版 `thread-follower` / `ipc-broadcast` 协议。
4. **单写者锁机制**：桌面端打开会话时，会在 `~/.codex/thread-writer-locks/<threadId>.lock` 刷新锁文件，防止多个独立后端同时写入同一会话。

### 2.3 桌面端源码级接入边界核实 `[本机只读源码核实]`
只读检查 `app\resources\app.asar` 中的 `.vite/build/app-server-host.js` 与 `early-bootstrap-200-*.js`，发现两个决定架构选型的关键事实：
1. **Windows 明确禁用本地共享守护进程**：
   桌面端连接 `~/.codex/app-server-control/app-server-control.sock` 的分支硬编码了平台判断 **`"win32" !== process.platform`**。因此，**在 Windows 上即使配置了 `CODEX_APP_SERVER_USE_LOCAL_DAEMON=1`，桌面端也绝不会去连共享 daemon**，必然回退到私有 `stdio` 子进程。
2. **意外发现隐藏 WebSocket 入口 `CODEX_APP_SERVER_WS_URL`**：
   在 `early-bootstrap-200` 的 WebSocket 传输选择器中，存在逻辑：
   `process.env.CODEX_APP_SERVER_WS_URL ?? hostConfig.websocket_url`（只要未设 `CODEX_APP_SERVER_FORCE_CLI=1` 即生效），**且未排除 Windows 平台**。它支持心跳保活（`ping/pong`）、自动重连与 `zstd-stream-v1` 压缩。
   - **限制**：它无法「事后附着」已经默认打开的桌面端，必须在**启动 Codex Desktop 之前**就通过环境变量指向外部 WebSocket 服务；且属于未公开文档的内部能力。
3. **官方远程控制雏形**：内置 `codex.exe 0.178.0-alpha.5` 已提供实验性子命令 `codex remote-control`（`start` / `stop` / `pair`），桌面端 `hostConfig.kind` 也已预留 `'remote-control'` 类型，说明官方正在演进多端控制体系，但目前仍标记为 `[experimental]`。

---

## 3. 官方接口与协议能力实测（验证项 3，0 额度消耗）

### 3.1 本机协议清单导出 `[本机实测]`
通过 `codex.exe app-server generate-json-schema` 成功导出 `0.178.0-alpha.5` 的完整协议定义，确认协议层已原生覆盖全部双向同步所需能力：
- **客户端请求（110 个）**：包含 `initialize`、`thread/list`、`thread/loaded/list`、`thread/read`、`thread/start`、`thread/resume`、`thread/unsubscribe`、`turn/start`、`turn/steer`、`turn/interrupt`、`model/list` 等。
- **服务端审批/交互请求（10 个）**：包含 `item/commandExecution/requestApproval`、`item/fileChange/requestApproval`、`item/permissions/requestApproval`、`item/tool/requestUserInput`、`mcpServer/elicitation/request` 等。
- **服务端实时推送（88 个）**：包含 `turn/started`、`item/started`、`item/agentMessage/delta`、`item/commandExecution/outputDelta`、`item/fileChange/patchUpdated`、`turn/completed`，以及非常关键的多端防重复弹窗事件 **`serverRequest/resolved`**（一端审批后自动通知其他端关闭弹窗）和 `remoteControl/status/changed`。

### 3.2 真机握手与隔离边界实测 `[本机实测，0 模型额度]`
临时拉起隔离的 `codex.exe app-server --listen ws://127.0.0.1:<随机端口> --ws-auth capability-token --ws-token-file <临时高熵文件>`（测完立即优雅关闭并删除临时令牌）：
- **安全鉴权验证**：未携带令牌的 WebSocket 连接被立即拒绝（返回 **`HTTP 401`**）；携带 `Authorization: Bearer <token>` 后成功建立连接。
- **核心只读调用全部通过**：`initialize` → `initialized` → `thread/list`（成功读出 5 条历史会话，来源均为 `'vscode'`）→ `thread/read`（成功读出 `01a2787b...` 的 8 轮历史记录）→ `model/list`（返回 9 个可用模型）。
- **内存隔离实锤**：尽管 `01a2787b...` 刚被本机 Codex Desktop 打开并在 `thread-writer-locks/` 加了锁，但在外部独立 `app-server` 中，`thread/loaded/list` 返回空数组 `[]`，且该会话状态显示为 **`notLoaded`**——直接证明**不同 `app-server` 进程之间无法共享运行中会话的内存状态与实时流**。

### 3.3 双端实时流与审批回环验证 `[本地模拟实测，0 模型额度]`
使用本地模拟 JSON-RPC 2.0 服务端与双客户端（模拟电脑端 + 模拟手机端）完成完整闭环测试：
- 手机端发起 `turn/start` 后，双端完全一致地按序收到 `turn/started` → `item/agentMessage/delta` → `item/commandExecution/requestApproval`；
- 手机端回复 `{"decision": "accept"}` 后，服务端广播 `serverRequest/resolved` 通知电脑端消除审批状态，随后双端同步收到 `turn/completed`。

---

## 4. 开源项目核查结论（验证项 4）

结合前期开源项目调研并针对「Windows 原生 Codex Desktop 运行中会话实时同步」进行定向复核，结论明确：**目前开源社区尚无任何项目在 Windows 上稳定解决该问题。**

| 开源项目 | 许可证 | 实际接入方式 | 能否实时同步 Windows 运行中的 Codex Desktop？ |
| :--- | :--- | :--- | :--- |
| `slopus/happy` | MIT | 自带 CLI/Desktop harness（`happy codex`）+ E2EE 中继 | **不能**（需通过 `happy codex` 启动独立会话，非附着原生 Desktop） |
| `hebo6/codex-android` | Apache-2.0 | 原生 Android Compose 直连独立 `codex app-server` | **不能**（连接独立 `app-server`，无内置中继） |
| `Emanuele-web04/remodex` / `Ranats/relaydex` | Apache-2.0 / ISC | `phodex-bridge` 启动 `codex app-server`；IPC 方案面向 macOS | **不能**（Windows 无守护进程，且新版 Windows Desktop 未监听 `codex-ipc`） |
| `happy-loki/codexhub` | Apache-2.0 | 本地代理 `chatgpt_base_url` + `--remote-control` 接 IM | **不能**（仅支持接入开启 `remote-control` 的 daemon，且 IM 交互弱） |
| `muggle-stack/cc-remote` | MIT | 包装器连接 Codex 共享 daemon + Web/PWA | **不能**（Windows 原生未就绪，且 Windows Desktop 不连共享 daemon） |
| `tiann/hapi` | **AGPL-3.0** | 自管 Hub + CLI/Web/App（许可证强传染，禁止拷贝源码） | **不能**（存在会话写锁冲突 `HAPI #2756`，无法附着 Desktop 私有进程） |
| `openai/codex` 官方进展 | Apache-2.0 | Issue `#40134` / `#41014` / `#59169` 跟踪 Desktop 共享守护进程 | **尚未在 Windows Desktop 落地**（`26.1212.2500.0` 仍硬编码排除 `win32`） |

---

## 5. 接入方案评估与推荐决策（验证项 5）

| 方案 | 实现方式 | 与核心需求匹配度 | 稳定性与维护成本 | 结论 |
| :--- | :--- | :--- | :--- | :--- |
| **方案 A（推荐主线）：复用 Multigravity MIT 传输壳 + 官方 `codex app-server`** | 复用 `GHSaiMo/antigravity-mobile` 的 Go 网关/E2EE/中继/Windows 保活/Android 切网重连，对接官方 `codex app-server`（支持共享 CLI TUI 实时同步 + Desktop 历史会话一键接管） | **80%**（CLI/手机实时双向同步完美；Desktop 仅支持历史恢复，待官方放开 Windows 共享 daemon 后无痛升级） | **稳定性最高、维护成本最低**（纯官方公开协议，无破坏性旁路） | **首选正式底座** |
| **方案 B（实验增强）：网关代理 + `CODEX_APP_SERVER_WS_URL` 启动器** | 在方案 A 基础上，提供一个可选的「联动模式启动入口」：网关拉起带令牌保护的官方 `codex app-server`，并通过本机代理暴露给带 `CODEX_APP_SERVER_WS_URL` 启动的 Codex Desktop，让桌面端与手机端共用同一后端 | **95%–100%**（唯一不改 Codex 本体却有望做到「原生 Desktop + 手机实时双向同屏」的路径） | **中等**（依赖未公开环境变量，需实测 `codex_app` 内置工具兼容性，且官方大版本更新有改名风险） | **作为方案 A 之上的可选实验模块，不单押** |
| **方案 C（不推荐）：UI 自动化 / 日志监听 / 流量劫持** | 用 Windows 无障碍树（UIA）模拟点击输入，或仅监听 `rollout-*.jsonl` 文件变化 | **差**（日志仅单向只读且有延迟、无法同步审批；UIA 极易因窗口失焦/改版失效） | **稳定性极差、维护成本极高**（且可能触碰安全与认证边界） | **明确放弃** |

### 推荐落地路线
1. **架构底座选方案 A**：直接以 **MIT 许可的 Multigravity（`GHSaiMo/antigravity-mobile`）** 作为传输、加密、中继、Windows 后台防休眠和 Android 切网重连外壳，只替换其 Antigravity 协议层为官方 `codex app-server` JSON-RPC 2.0 适配器。
2. **验证并预留方案 B 接口**：在正式立项后，花 0.5 天做一次真实带模型的最小联动实验——用 `CODEX_APP_SERVER_WS_URL` 启动 Codex Desktop 连向本地鉴权代理，核实桌面端界面、实时流、审批弹窗和内置工具是否完全正常；若通过，则作为一键「桌面联动模式」提供给用户；若不兼容，则无缝退回方案 A，绝不阻塞主项目交付。

---

## 6. 技术风险清单

1. **官方 Pre-1.0 协议与内部变量漂移（中高风险）**：`openai/codex` 迭代极快（当前已至 `0.178.0-alpha.5`），`CODEX_APP_SERVER_WS_URL` 属未文档化变量，后续版本可能调整或由官方共享 daemon 替代。  
   - **缓解**：仅依赖 `generate-json-schema` 固化的稳定 JSON-RPC 方法；将方案 B 做成可插拔的启动方式，主干始终基于标准 `app-server`。
2. **本机无鉴权 WebSocket 提权风险（高风险，必须规避）**：若为迁就 `CODEX_APP_SERVER_WS_URL` 而直接裸跑无鉴权的 `codex app-server --listen ws://127.0.0.1`，本机任意恶意进程均可连入提权（`openai/codex#61463`）。  
   - **缓解**：后端 `codex app-server` 始终强制 `--ws-auth capability-token` 或 `stdio://`；若启用方案 B，由网关层做本机代理校验并屏蔽高危管理 RPC（如 `environment/add`）。
3. **审批策略配置陷阱（中风险）**：若未同时设置 `approvalPolicy: "on-request"` 与 `approvalsReviewer: "user"`，审批请求不会送达客户端（`#21982`）。  
   - **缓解**：网关在开会话/握手时显式校验并透传审批策略，严禁默认静默放行。
4. **双端并发写竞争与超大历史会话（中风险）**：官方尚未提供跨客户端写者互斥锁，双端同时发消息可能竞争 turn；超大 `rollout-*.jsonl` 会拖慢 `thread/resume`。  
   - **缓解**：在网关层对同一 `threadId` 维护发送队列/互斥状态，并对 `thread/list`、`thread/read` 施加超时与分页保护。
5. **许可证合规风险（红线）**：`tiann/hapi` 与 `siteboon/claudecodeui` 均为 AGPL-3.0，绝不可拷贝其源码；复用 Multigravity（MIT）须保留原始 `LICENSE` 声明，且公网中继必须指向自托管节点，不得借用 Multigravity 官方中继池。

---

## 7. 预计开发成本评估（基于方案 A + 可选方案 B）

| 阶段 | 核心交付内容 | 预计人工 / AI 协同工时 | AI 编程 Token 成本评估 |
| :--- | :--- | :--- | :--- |
| **Phase 0：协议冻结与联动快测** | 固化 `generate-json-schema` 协议类型；实测 1 次 `CODEX_APP_SERVER_WS_URL` 桌面联动可行性 | 0.5 天 | **极低**（局部脚本验证） |
| **Phase 1：剥离 Multigravity Go 网关壳** | 保留 E2EE、QR 配对、中继、Windows 服务与防休眠，移除 Antigravity 耦合模块 | 1–1.5 天 | **低**（按白名单文件拷贝，不扫全仓） |
| **Phase 2：实现 `internal/codex/` 适配器** | 完成 JSON-RPC 2.0 客户端、令牌鉴权、流式事件扇出、审批转发与并发保护（约 800–1200 行 Go） | 2–3 天 | **中**（有本机 Schema 约束，减少试错） |
| **Phase 3：内嵌 PWA 端到端闭环（MVP）** | 精简 Multigravity 内嵌 `web/`，实现手机扫码配对、会话列表、流式对话、审批卡片与断网续传 | 2–3 天 | **中低**（复用 `e2ee.js` 与 `events_bus.js`） |
| **Phase 4：原生 Android APK 移植** | 复用 Multigravity Android 传输/保活壳（`E2eeCrypto.kt`、`ConnectionManager.kt`、前台服务），接入精简 Compose UI（可参考 Apache-2.0 的 `hebo6/codex-android`） | 4–6 天 | **中高**（移动端构建与真机切网调试耗时） |
| **总计** | **MVP（Go 网关 + PWA）：约 5.5–8 天**；**完整版（含原生 Android APK）：约 9.5–14 天** | **约 1.5–2 周** | 相比从零重写中继与保活，**节省约 60%–70% 工程量与 Token** |
