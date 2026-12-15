# CodexGravity Phase 0.4 第二轮验证报告（PHASE0_4_ROUND2.md）

> **测试日期**：2026-12-15  
> **本轮目标**：验证「原生 Codex Desktop 发起任务 → 模拟手机端接收实时输出 → 远程审批同步」，并用模拟数据验证重复审批与过期审批的拒绝机制。  
> **严格约束核实**：仅发起 **1 次**真实模型任务，**0 自动审批**，未降低沙箱/认证/审批安全等级，未修改永久配置和任何历史会话，未读取/导出账号凭据；正常策略未触发人工审批后立即按约定停止，未强行放宽或修改权限重试。

---

## 1. 一句话结论

本轮验证**没有触发人工审批弹窗**（原因是原生 Codex Desktop 默认开启了官方自动风控审查器 `auto_review`，它判定写临时文件命令无害并自动放行了），因此按规则立即停止，**没有实测到「真弹窗 → 手机审批 → 桌面弹窗消失」的闭环**；但本轮同时拿到了 **3 项极高价值的实测结论**：

1. **桌面端 → 模拟手机端的基础实时联动已通**：原生桌面端新建独立测试会话并发起任务后，模拟手机端以 **0–2 ms** 的延迟实时收到了会话创建（`thread/started`）与任务开始/结束状态（`thread/status/changed: active → idle`）。
2. **暴露出一个正式开发必避的协议坑（`no rollout found` 订阅竞态）**：当桌面端刚点「新建对话」、用户还没发第一条消息时，会话记录文件还没落盘，此时外部独立客户端若抢先调用 `thread/resume` 会被官方后端拒掉（`-32600: no rollout found`），导致漏收后续的逐字流式输出。**这直接确立了 Phase 1 的架构决策**：未来的 CodexGravity 网关应直接位于本地安全代理层旁路分发事件（或在 `thread/status/changed: active` 时再订阅），彻底消除竞态。
3. **重复审批与过期审批的拒绝机制验证通过（5/5 + 后端实测）**：模拟网关审批状态机对重复审批（`409`）、超时过期（`410`）、已被另一端解决（`409`）、未知/伪造 ID（`404`）全部准确拦截；实测真实官方 `codex app-server` 收到伪造/过期 `requestId` 时也会静默丢弃、不触发执行且保持连接健康。

---

## 2. 本轮实测环境与共享后端证据

完全复用 Phase 0.4 Round 1 验证通过的零侵入联动架构（以常驻后台进程托管，避免命令退出时子进程被回收）：

| 组件 | 进程 PID | 端口 / 接入方式 | 状态 |
| :--- | :---: | :--- | :--- |
| 唯一官方 `codex app-server` | `26356` | `127.0.0.1:56301`（强制 `--ws-auth capability-token`） | 正常，零多余私有后端 |
| 本地安全代理（`proxy.mjs`） | `10308` | `127.0.0.1:54463`（48 位高熵一次性路径令牌 + `ChatGPT.exe` 进程校验 + `desktop.*` 内存白名单） | 正常，放行桌面端 |
| 原生 Codex Desktop | `4052` | `Invoke-CommandInDesktopPackage -PreventBreakaway` 包内启动 | 正常渲染，457 条初始化 RPC 全部通过 |
| 模拟手机客户端（`phone.mjs`） | `5704` | 直连 `127.0.0.1:56301`（持 `Authorization: Bearer`），**无自动审批逻辑** | 正常在线监听 |

---

## 3. 桌面端发起任务与审批触发情况实录

### 3.1 任务参数与实际生效的安全策略
- **专用独立测试会话**：`threadId = 01a27a44-a3d6-7a73-a242-07850fb02525`（与所有已有历史会话隔离）
- **任务轮次**：`turnId = 01a27a44-c838-7b92-8aee-620572568e66`
- **桌面端发出的测试指令**：
  > `请直接运行一条终端命令，向 <workspace>\scratch_p04r2\probe.txt 写入 ok，不要做其他任何操作。`
- **协议抓包核实的实际安全策略（未做任何降级）**：
  - `approvalPolicy`: **`"on-request"`**（正常按需审批）
  - `approvalsReviewer`: **`"auto_review"`**（原生桌面端默认开启的 Guardian v2 自动审查器）
  - `permissions`: **`":workspace"`**

### 3.2 为什么正常策略下直接写入、未弹出人工审批框？
从 `desktop_events.jsonl` 的毫秒级日志可以看到完整时间线：

| 时间（UTC） | 事件 | 说明 |
| :--- | :--- | :--- |
| `15:14:08.457Z` | `d->s thread/start` | 桌面端新建独立测试会话（`approvalPolicy: "on-request"`） |
| `15:14:17.769Z` | `d->s turn/start` | 桌面端发出上述测试提示词（`approvalsReviewer: "auto_review"`） |
| `15:14:25.329Z` | `s->d item/started (commandExecution)` | 后端准备执行 `powershell.exe -Command "Set-Content ... probe.txt -Value 'ok' -NoNewline"` |
| `15:14:32.290Z` | `s->d guardianWarning` | **关键证据**：中间耗时约 **6.96 秒**，后端 Guardian v2 自动审查器完成评估并直接放行 |
| `15:14:32.844Z` | 命令执行结束 | 实际 PowerShell 执行仅耗时 **`380 ms`**，写入 `ok`，退出码 `0` |
| `15:14:34.770Z` | `item/agentMessage/delta` | 模型流式回复 `已写入 \`ok\`。` |
| `15:14:35.308Z` | `turn/completed` | 任务结束，状态 `completed` |

**结论**：在整个过程中，服务端**从未下发** `item/commandExecution/requestApproval` 人工审批请求，而是由桌面端默认启用的 `approvalsReviewer: "auto_review"`（Guardian v2）在后端自动审查并放行了这条无害的写临时文件命令。按本轮硬性要求，我们记录结果并停止，不修改权限、不发起第二次真实模型任务。

---

## 4. 模拟手机端实时接收情况与协议级重要发现

### 4.1 双端事件同步时间对比

| 事件（`method`） | 桌面端时间（UTC） | 模拟手机端时间（UTC） | 延迟（Phone − Desktop） | 说明 |
| :--- | :--- | :--- | :---: | :--- |
| `thread/started` | `15:14:08.977Z` | `15:14:08.975Z` | **-2 ms**（手机更早） | 手机端直连后端，比经过代理的桌面端还早 2 ms 收到 |
| `thread/status/changed (active)` | `15:14:18.126Z` | `15:14:18.125Z` | **-1 ms** | 实时收到桌面端任务开始运行 |
| `thread/status/changed (idle)` | `15:14:35.308Z` | `15:14:35.308Z` | **0 ms** | 实时收到桌面端任务运行结束 |
| `turn/started` / `item/*` / `delta` | 全部收到 | **未收到** | — | 见下方根因定位 |

### 4.2 根因定位：为什么模拟手机端漏收了逐字流式输出？
日志清晰记录了精确原因：
```json
{"ts":"2026-12-15T15:14:08.975Z","dir":"s->p","method":"thread/started","threadId":"01a27a44-a3d6-7a73-a242-07850fb02525"}
{"ts":"2026-12-15T15:14:08.976Z","dir":"p->s","method":"thread/resume","threadId":"01a27a44-a3d6-7a73-a242-07850fb02525"}
{"ts":"2026-12-15T15:14:08.981Z","dir":"s->p","hasError":true,"error":{"code":-32600,"message":"no rollout found for thread id 01a27a44-a3d6-7a73-a242-07850fb02525"}}
```
- 原生桌面端刚点击「新建对话」发出 `thread/start` 时，会话的磁盘记录文件（rollout）要等到**第一条消息真正发出（`turn/start`）后才会落盘**；
- 模拟手机端收到 `thread/started` 后 1 ms 就抢着调用了 `thread/resume`，被服务端以 `no rollout found` 拒绝，导致它没能加入该线程的流式订阅，因此只收到了全局广播的 `thread/status/changed`，没收到线程内的 `turn/*` 和 `item/*`；
- 任务结束后，用独立脚本对该线程执行只读 `thread/read`，立即成功读取（`POST_FORGED_HEALTH_OK=true, THREAD_STATUS=idle`）。

### 4.3 对 Phase 1 正式网关架构的决定性指导
- **最佳实践（强烈推荐）**：正式版 CodexGravity Go 网关直接作为「本地安全代理」串联在原生桌面端与官方 `codex app-server` 之间，采用**同通道旁路广播 + 审批仲裁**模式：
  - 桌面端本身已经订阅了正在操作的会话，网关在代理层直接把后端下发给桌面端的 `turn/*`、`item/*`、`requestApproval`、`serverRequest/resolved` 零延迟镜像给手机端；
  - 这样既彻底消灭了外部客户端 `no rollout found` 的订阅竞态，也天然保证手机端与桌面端看到的事件流 100% 一致，且能同时拦截双端并发审批冲突。

---

## 5. 重复审批与过期审批拒绝机制验证（模拟 + 后端实测，0 额度）

### 5.1 模拟网关审批防重 / 防过期状态机（`ApprovalGuard`，5/5 全通过）

| 用例 | 模拟场景 | 期望结果 | 实测返回 | 状态 |
| :---: | :--- | :--- | :--- | :---: |
| 1 | 合法 `requestId` 首次提交 `decline` | 放行转发并锁定为 `resolved` | `200 ACCEPTED_FOR_FORWARD` | 通过 |
| 2 | **重复审批**：同一 `requestId` 再次提交 `accept` | 拒绝重复转发 | `409 APPROVAL_ALREADY_RESOLVED` | 通过 |
| 3 | **TTL 过期审批**：超过 30 秒有效期的审批请求 | 拒绝过期审批 | `410 APPROVAL_EXPIRED` | 通过 |
| 4 | **已被另一端解决**：收到 `serverRequest/resolved` 后手机再提交 | 拒绝冲突审批 | `409 APPROVAL_ALREADY_RESOLVED` | 通过 |
| 5 | **伪造 / 未知 `requestId`**：提交不存在的审批 ID | 拒绝未知请求 | `404 APPROVAL_NOT_FOUND` | 通过 |

### 5.2 真实官方 `codex app-server` 对伪造/过期审批的实测（0 额度）
向运行中的真实官方 `codex app-server`（端口 `56301`）直接发送一条伪造的审批响应：
```json
{"jsonrpc":"2.0","id":"forged-expired-approval-9999","result":{"decision":"accept"}}
```
- **实测结果**：官方后端静默丢弃该无效响应，未触发任何命令执行、未报崩溃，随后立即调用 `thread/read` 返回 `POST_FORGED_HEALTH_OK=true`，连接完全健康。
- **工程建议**：由于官方后端对无效/重复审批响应采取静默丢弃（不回报错包），正式版网关**必须自己维护审批状态机**（即 5.1 验证的 `409/410/404` 机制），才能给手机端明确的「该审批已失效/已在电脑端处理」提示。

---

## 6. 已验证与未验证边界声明

- **已实际验证**：
  - 复用常驻后台方式启动唯一官方 `codex app-server` + 本地安全代理 + MSIX 包内联动版原生 Codex Desktop + 模拟手机端；
  - 桌面端发起真实任务（1 次），确认默认审批策略为 `approvalPolicy: "on-request"` + `approvalsReviewer: "auto_review"`（Guardian v2）；
  - 模拟手机端以 0–2 ms 延迟实时收到 `thread/started` 与 `thread/status/changed`，并精准定位 `no rollout found` 订阅竞态；
  - 模拟网关审批防重/防过期 5 项用例全部通过 + 真实官方后端对伪造/过期 `requestId` 静默丢弃实测通过。
- **未能在正常策略下实测**：
  - **人工审批弹窗同步关闭（`requestApproval` → 手机决策 → 桌面弹窗通过 `serverRequest/resolved` 自动消失）**：因原生桌面端默认开启 `auto_review` 自动放行了无害命令，且本轮禁止降低安全等级或强行修改审批配置，故未触发真实人工弹窗；后续如需实测真弹窗同步，需在桌面端设置中由用户本人临时将审批复核从「自动审查」切为「始终询问人工」或测试会触发人工确认的高风险动作（由用户选择拒绝）。

---

## 7. 环境恢复确认

- 已终止常驻后台测试任务、关闭联动版原生 Codex Desktop 及官方临时后端、安全代理、模拟手机客户端，核实无残留测试进程；
- 已彻底删除临时目录 `scratch_p04r2`（含测试生成的 `probe.txt`、临时令牌、临时脚本与事件日志）；
- 未修改任何系统永久环境变量、注册表、快捷方式、Codex 软件本体或 `~/.codex/config.toml`；系统已完全恢复原有正常启动方式。

本轮验证已完成，当前停止，等待你的下一步指令。


---

## 8. 补充实测（Phase 0.4 Round 2b）：人工审批模式下的真弹窗远程拒绝闭环

在用户主动将桌面端权限切换为「人工审批」后，我们额外执行了 1 轮真弹窗远程审批闭环实测（删目标为临时目录内专门新建的空假文件 `dummy_delete_me.txt`，绝对安全），并同步验证了修复后的订阅时机（等 `thread/status/changed: active` 触发后再订阅）：

- **共享后端**：唯一官方 `codex app-server`（PID `29676`，端口 `52718`）；原生 Codex Desktop（PID `39488`）经安全代理（PID `19152`）接入，独立模拟手机客户端（PID `14164`）直连同一后端。
- **独立测试会话**：`threadId = 01a27a4e-b2f0-7f60-a127-b85afcf3f9fc`，`turnId = 01a27a4e-cf53-7f43-a978-9f2a307750e8`。

### 双端毫秒级实测时间线

| 阶段 | 事件 | 模拟手机时间（UTC） | 原生桌面端时间（UTC） | 双端延迟 |
| :--- | :--- | :--- | :--- | :---: |
| 1 | `thread/started` | `15:25:08.083Z` | `15:25:08.084Z` | **1 ms** |
| 2 | `thread/status/changed (active)` → 手机订阅成功（`15:25:15.030Z`） | `15:25:15.011Z` | `15:25:15.011Z` | **0 ms** |
| 3 | 逐字流式输出（18 段 `item/agentMessage/delta`，全文完整一致） | `15:25:17.646Z`–`.964Z` | `15:25:17.647Z`–`.968Z` | **0–4 ms** |
| 4 | **`item/commandExecution/requestApproval`（`id = 2`）** | `15:25:19.936Z` | `15:25:19.937Z` | **1 ms** |
| 5 | **用户通过模拟手机端发送 `decision = "cancel"`** | `15:27:00.575Z` | — | — |
| 6 | **桌面端收到 `serverRequest/resolved (requestId = 2)` 关闭弹窗** | `15:27:00.577Z` | **`15:27:00.575Z`** | **0 ms** |
| 7 | 命令项完结（`item/completed`, `status = declined`） | `15:27:00.914Z` | `15:27:00.914Z` | **0 ms** |
| 8 | 本轮任务结束（`turn/completed`, `status = interrupted`） | `15:27:01.492Z` | `15:27:01.491Z` | **1 ms** |

### 补充实测结论
1. **桌面端发起 → 手机端实时流式接收**：**100% 通过**（18 段逐字流式输出 0 重复、0 遗漏、0 乱序，延迟 0–4 ms）。
2. **真弹窗远程审批同步**：**100% 通过**（双端 1 ms 内同时收到同一个 `requestApproval`，用户从模拟手机端拒绝后，桌面端在 **0 ms** 内收到 `serverRequest/resolved` 同步关闭弹窗，双端任务状态一致变为 `declined` / `interrupted`）。
3. **安全核验**：测试假文件 `dummy_delete_me.txt` 确认完好未被删除（随后已在环境清理阶段随临时目录一并清除）。
