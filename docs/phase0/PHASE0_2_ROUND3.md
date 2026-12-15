# CodexGravity Phase 0.2 第三轮验证报告（PHASE0_2_ROUND3.md）

> **测试日期**：2026-12-15  
> **测试目标**：验证微软官方 MSIX 调试命令 `Invoke-CommandInDesktopPackage`（`PackageFamilyName`、`AppId`、`PreventBreakaway`）能否在保留 `OpenAI.Codex` 正常软件包身份的前提下，向其传递临时进程环境变量 `CODEX_APP_SERVER_WS_URL` 并正常渲染桌面界面。  
> **严格隔离与零消耗核实**：使用全新空白临时 `CODEX_HOME` 与 `--user-data-dir`（**无账号凭据、无真实历史会话**），未修改系统永久配置、软件包文件或安全策略，未绕过任何权限/认证/沙箱/审批机制，全程 **0 模型额度消耗**。

---

## 1. 一句话核心结论

**验证全部通过！`Invoke-CommandInDesktopPackage -PreventBreakaway` 在本机普通用户权限下（无需管理员、无需开启 Windows 开发者模式）直接适用，彻底解决了前两轮裸启 MSIX 导致的白屏卡死问题，成功保留包身份、注入临时 `CODEX_APP_SERVER_WS_URL`、通过安全代理连上官方 `app-server`，并首次在桌面端顺利渲染主窗口且成功触发 `thread/list`。**

| 验证维度 | 实测结果 | 关键证据 |
| :--- | :--- | :--- |
| **本机适用性** | **适用** | `OpenAI.Codex_2p2nqsd0c76g0`（`AppId=App`，`SignatureKind=Store`，`IsDevelopmentMode=False`）在普通权限、未开开发者模式下直接调用成功。 |
| **软件包身份保留** | **正常保留** | 此前报错 `no-package-identity` / `该进程没有程序包标识符` 彻底消失；`stdout` 明确输出 `selectedRuntimeSource=app-package` 与 `coreGateEnabledAtStartup=true`。 |
| **临时环境变量传递** | **成功传递** | 通过 `-PreventBreakaway` 在包容器内设置的 `CODEX_APP_SERVER_WS_URL` 被 `ChatGPT.exe`（PID `33164`）准确读取，携带高熵路径令牌通过安全代理双重门禁（`ALLOWED_101`）。 |
| **桌面界面渲染与响应** | **正常响应** | 主窗口（PID `33728`）成功渲染标题 `ChatGPT`，`HasWindow=true`、`Responding=true`，彻底告别前两轮的白屏「Codex 未响应」。 |
| **核心协议交互** | **64/64 全部成功** | 共完成 64 次 RPC（0 个错误），**首次成功触发 `thread/list:true`**（另含 `initialize`、`getAuthStatus`、`account/read`、`config/read`、`project/list`、`plugin/list`、`skills/list`、`account/gatewayOAuth/read` 等）。 |
| **私有后端检查** | **无常驻私有后端** | 仅启动瞬间执行了一次短命启动检测进程（退出后消失），运行态进程树下无常驻私有 `codex.exe`；唯一运行的 `codex.exe`（PID `38332`）为我们的隔离官方 `app-server`。 |

---

## 2. 本机实测细节记录

### 2.1 软件包与启动命令参数
- **PackageFamilyName**：`OpenAI.Codex_2p2nqsd0c76g0`
- **AppId**：`App`（对应 `app/ChatGPT.exe`）
- **调用方式**（仅作用于单次临时子进程，不改系统环境与快捷方式）：
  ```powershell
  Invoke-CommandInDesktopPackage `
    -PackageFamilyName 'OpenAI.Codex_2p2nqsd0c76g0' `
    -AppId 'App' `
    -Command 'cmd.exe' `
    -Args '/c "<临时隔离启动脚本>"' `
    -PreventBreakaway
  ```
- **安全代理门禁**：高熵 48 位一次性路径令牌 + 客户端可执行文件路径与本轮随机 `RUN_TAG` 校验 + 上游官方 `codex app-server --ws-auth capability-token` + 写/模型 RPC 拦截器。

### 2.2 关键日志对比（Phase 0.2 第二轮 vs. 第三轮）
- **第二轮（直接裸启 `ChatGPT.exe`）**：
  - 报 `windows_runtime_framework_identity_unavailable (failureReason=no-package-identity)` 与 `该进程没有程序包标识符`；
  - 窗口白屏「未响应」，`thread/list` 未触发。
- **第三轮（`Invoke-CommandInDesktopPackage -PreventBreakaway`）**：
  - `stdout`：`windows_core_runtime_launch_selected architecture=x64 buildFlavor=prod coreGateEnabledAtStartup=true selectedRuntimeSource=app-package`；
  - `stderr`：无包身份报错，仅保留 Electron 自身无害警告及因空 `CODEX_HOME` 无凭据导致的预期提示 `Sign in to ChatGPT to check remote control authorization.`；
  - 进程快照：`ChatGPT.exe`（PID `33728`）`HasWindow=true`、`WindowTitle="ChatGPT"`、`Responding=true`；
  - 协议交互：64 个 RPC 全部返回 `ok: true`，成功触发 `thread/list`。

---

## 3. 长期工程化价值评估

### 3.1 核心工程价值（**高，值得作为正式联动启动机制**）
1. **零侵入、零提权、零系统污染**：
   - 使用 Windows 系统自带的 `Appx` 模块官方命令，**无需管理员权限、无需开启开发者模式、无需修改 MSIX 包或注册表**，用户随时可以直接走原图标启动，互不干扰。
2. **完美兼得「MSIX 包身份」与「动态安全令牌」**：
   - 解决了此前最大的工程死结：既能让 Codex Desktop 完整享有商店包身份与运行时框架，又能由 CodexGravity 网关在每次启动时动态生成高熵一次性路径令牌注入 `CODEX_APP_SERVER_WS_URL`，安全模型完整闭环。
3. **打通「原生 Codex Desktop ↔ 手机端实时双向同步」的最后一块拼图**：
   - 这意味着 CodexGravity 不必被迫放弃原生 Codex Desktop 体验，完全有机会把「Multigravity 操控 Antigravity」的同屏体验复刻到 Windows 原生 Codex Desktop 上。

### 3.2 必须正视的边界与长期风险
1. **上游内部变量依赖风险（中风险）**：`CODEX_APP_SERVER_WS_URL` 并非 OpenAI 公开文档承诺的稳定 API，未来 Codex Desktop 更新可能改名或下线（缓解方式：底层仍严格基于标准 `codex app-server`，保留方案 A 作为随时可切换的兜底，且未来一旦官方开放 Windows 共享守护进程可无缝迁移）。
2. **企业受限环境风险（低风险）**：`Invoke-CommandInDesktopPackage` 在个人 Windows 11 上默认可用，但在严格管控的企业域控策略（GPO）机器上可能受限。
3. **待下一阶段验证的真实业务项**：
   - 本轮为严格隔离测试（无账号凭据、无真实历史会话），尚未验证：**在真实已登录状态下**，桌面端能否正常加载真实历史会话与消息（`thread/read`）、自带内置工具（`codex_app` 等）是否全部兼容，以及**第二个客户端（模拟手机端）连入同一代理时，能否实现真实双向实时吐字与审批弹窗同步**。

---

## 4. 下一步建议（等待用户指令）

本轮验证已完成并清理干净所有临时进程与目录。建议下一阶段（Phase 0.3）按序做最后一次轻量验证：
- 在用户授权下，复用本次验证通过的 `Invoke-CommandInDesktopPackage` + 本地安全代理方案，切回真实 `~/.codex`（仍先做只读 `thread/list` + `thread/read` 确认真实历史会话与消息渲染正常），通过后再做 1 条极短消息的双端实时流与审批同步闭环。

当前立即停止，等待你的下一步指令。
