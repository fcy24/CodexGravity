# CodexGravity Phase 0.2 第二轮验证报告（PHASE0_2_ROUND2.md）

> **测试日期**：2026-12-15  
> **测试目标**：在保持本地安全代理双重门禁与零额度保护的前提下，验证隔离版 Codex Desktop 能否进入主界面、调用 `thread/list`（历史会话列表）与 `thread/read`（历史消息显示）。  
> **本轮执行次数**：共完成两次对照实测——① 双开对照（原桌面端运行中）；② **单实例实测**（用户已完全关闭原桌面端，排除双开锁冲突）。  
> **安全与零消耗核实**：未修改任何永久配置与历史会话，未读取/导出账号凭据，全程 **0 次 `turn/start`、0 模型额度消耗**。

---

## 1. 核心结论

**两次对照实测（含单实例）均未通过：窗口均白屏卡死「Codex 未响应」，未能进入主界面，也未触发 `thread/list` 与 `thread/read`。但本轮通过单实例日志彻底锁定了根本原因——Windows MSIX 包身份缺失导致前端渲染进程异常。**

| 验证项 | 双开实测（PID `18016`） | 单实例实测（PID `29248`） | 结论 |
| :--- | :--- | :--- | :--- |
| 安全代理双重门禁（路径令牌 + PID 树校验） | **通过** | **通过** | 安全代理模型成熟可用 |
| 账户状态与官方后端初始化（`initialize` / `getAuthStatus` / `account/read` / `config/read` / `skills/list` / `windowsSandbox/readiness`） | **通过**（78 项 RPC 正常） | **通过**（74 项 RPC 正常，耗时缩短至 7 秒） | 后端 WebSocket 通信链路本身完全正常 |
| 前端主界面渲染 | **失败**（白屏未响应） | **失败**（白屏未响应） | **排除双开抢锁，确认为裸启 MSIX 程序导致** |
| `thread/list` 与 `thread/read` | **未触发** | **未触发** | 因前端卡死未进入会话界面 |
| 零模型额度与只读保护 | **通过**（0 消耗） | **通过**（0 消耗） | 零副作用 |

---

## 2. 决定性根因证据（单实例 `stderr` 实录）

单实例测试彻底排除了「与原有桌面端争抢 `~/.codex` SQLite 锁」的猜测，同时在 `ChatGPT.exe` 标准错误日志中抓到了直接根因：

1. **丢失 MSIX 包身份，无法加载 Windows 运行时框架**：
   ```text
   windows_runtime_framework_identity_unavailable
     appContainedCoreBuild=true appVersion=26.1212.21740 architecture=x64
     buildFlavor=prod failureReason=no-package-identity
     shouldUseWindowsRuntimeFrameworks=true
   ```
   - 微软商店安装的 `OpenAI.Codex` 强依赖 MSIX 包身份来绑定配套运行时框架（`OpenAI.CodexPrimaryRuntime`）。
   - 直接运行 `WindowsApps\...\ChatGPT.exe` 并注入临时进程环境变量 `CODEX_APP_SERVER_WS_URL` 时，进程没有 MSIX 包标识（`no-package-identity`），导致 Windows 更新与运行时框架初始化连续报错。
2. **前端 `WebContents` 陷入反复崩溃/重载死循环**：
   ```text
   MaxListenersExceededWarning: Possible EventEmitter memory leak detected.
   11 destroyed listeners added to [WebContents].
   11 render-process-gone listeners added to [WebContents].
   11 did-navigate listeners added to [WebContents].
   11 did-start-navigation listeners added to [WebContents].
   ```
   - 在后台 74 个初始化 RPC（包括 `account/read`、`windowsSandbox/readiness`、`remoteControl/enable`）全部返回 `ok: true` 之后，Electron 渲染进程持续触发 `render-process-gone` 与重新导航循环，最终导致窗口彻底白屏并触发 Windows「Codex 未响应」。
3. **MSIX 正规激活与动态安全环境变量的天然矛盾**：
   - 若改走 Windows 正规 MSIX 激活（由系统 `RuntimeBroker` 启动）以恢复包身份，子进程**无法继承**普通命令行或启动器传入的临时进程级环境变量 `CODEX_APP_SERVER_WS_URL`（除非写入系统永久环境变量——既违背无侵入原则，又无法在每次启动时安全轮换高熵路径令牌）。

---

## 3. 架构级决策建议（等待用户确认）

本轮 Phase 0.2 验证以零成本、零破坏彻底证伪了「无侵入式动态引导 Windows MSIX 版 Codex Desktop」的实验路径，结论非常清晰：

1. **明确终止方案 B（`CODEX_APP_SERVER_WS_URL` 引导 Windows MSIX 桌面端）**：
   - 虽然协议层能连通，但在 Windows MSIX 环境下存在 `no-package-identity` 导致的渲染卡死与环境变量无法无侵入传递的结构性硬伤，强行绕过既不稳定、维护成本极高，也不符合安全边界。
2. **全面转向并落地 `FEASIBILITY.md` 的方案 A（推荐主线）**：
   - **底座**：复用 MIT 开源的 **Multigravity（`GHSaiMo/antigravity-mobile`）** Go 网关、端到端加密、中继、Windows 后台防休眠与 Android 切网重连架构；
   - **核心后端**：直连官方公开、稳定、带 `capability-token` 保护的 **`codex app-server`**（本机已实测 100% 稳定可用）；
   - **实际体验**：实现「Android 手机 ↔ 电脑终端 CLI / 内嵌网页实时双向同屏同步（含实时吐字、发消息、中断、审批同步）」+「自动读取并无缝接管你之前在 Codex Desktop 里聊过的所有历史会话」；
   - **未来演进**：等 OpenAI 官方在 Windows Desktop 中解除 `"win32" !== process.platform` 限制开放共享守护进程后，只需修改网关连接目标即可无痛接入原生桌面端实时同步。

> 本阶段验证全部结束，等待你确认是否按方案 A 正式规划下一阶段，当前不进入任何开发。
