# CodexGravity Phase 0.2 第一轮验证报告（PHASE0_2_TEST.md）

> **测试日期**：2026-12-15  
> **测试目标**：验证 Windows 原生 Codex Desktop 通过受访问控制保护的本地安全代理连接真实官方 `codex app-server` 后，能否正常加载界面、账户状态、历史会话和历史消息。  
> **安全与零消耗承诺**：不修改系统环境变量/注册表/快捷方式/永久配置，未关闭用户原有 Codex Desktop（PID `21508`），不读取或导出任何账号凭据，全程 **0 模型额度消耗**。

---

## 1. 测试结果总览

| 验证项 | 本轮结果 | 实测证据摘要 |
| :--- | :--- | :--- |
| **本地代理访问控制（非仅靠 localhost/随机端口）** | **通过** | 路径令牌校验（缺/错路径 → `403`）+ 客户端进程树归属校验（持正确路径令牌的非授权进程 → `403`）+ 官方后端 `capability-token`（无令牌直连 → `401`）。 |
| **桌面端经安全代理连接真实官方 `app-server`** | **通过** | 隔离版 Codex Desktop 子进程（PID `6104`，隶属测试主进程 `12704`）通过双重门禁升级为 `HTTP 101`；测试实例 8 个子进程中 **0 个私有 `codex.exe`**。 |
| **账户状态与核心环境加载** | **通过** | 完成 72 次真实官方 RPC（71 次 `ok: true`），成功加载 `getAuthStatus`（`chatgpt`）、`account/read`（`plus`）、`config/read`、`project/list`、`plugin/list`、`skills/list`、`app/installed`、`windowsSandbox/readiness`、`remoteControl/status/read`。 |
| **界面完整呈现、历史会话（`thread/list`）与历史消息（`thread/read`）** | **本轮未完成闭环（需第二轮交互验证）** | 在 22 秒自动观测窗口结束前，使用全新空白 `userData` 冷启动的测试窗口刚完成全部 72 项冷启动初始化 RPC，尚未发出 `thread/list` 与 `thread/read` 请求（详见第 3 节原因分析）。 |
| **零模型额度消耗与防越权守卫** | **通过** | 代理层主动拦截 `turn/start`、`turn/steer`、`review/start`、`environment/add`、`command/exec`、`thread/shellCommand`，本轮触发拦截次数为 `0`，未发出任何模型推理请求。 |

---

## 2. 安全检查实测记录

本次搭建的最小安全代理采用**三层纵深访问控制**，并逐项做了反例攻击测试：

| 检查项 | 测试方式 | 预期结果 | 实测结果 | 判定 |
| :--- | :--- | :--- | :--- | :--- |
| **1. 官方后端防裸连** | 不带 `Authorization: Bearer` 直接请求官方 `codex app-server` (`127.0.0.1:51263`) | 拒绝 (`401`) | `HTTP 401` (`missing websocket bearer token`) | **通过** |
| **2. 代理路径令牌校验** | 向代理端口 (`127.0.0.1:51278`) 请求根路径 `/`（缺失 48 位高熵路径令牌） | 拒绝 (`403`) | `HTTP 403` (`Invalid session endpoint`) | **通过** |
| **3. 代理客户端进程归属校验** | 由非授权本机进程（PID `39356`）携带**完全正确的路径令牌**请求代理 | 拒绝 (`403`) | `HTTP 403` (`Unauthorized client process`) | **通过** |
| **4. 授权桌面端正常放行** | 隔离版 Codex Desktop 子进程（PID `6104`，父树 `12704`）携带正确路径令牌连接 | 放行 (`101`) | `HTTP 101 Switching Protocols`，稳定透传 72 个 RPC | **通过** |
| **5. 凭据零泄露** | 代理日志仅记录脱敏字段（`authMethod`、`accountType`、`planType`、是否存在 token 布尔值） | 不落盘/不打印原始令牌 | 全程未读取 `auth.json`，未打印任何 Token/Cookie/会话正文 | **通过** |

---

## 3. 本轮未触发 `thread/list` / `thread/read` 的原因分析

在 22 秒观测期内，隔离版 Codex Desktop 成功通过代理完成了完整的前置引导链（72 个 RPC 中仅第 1 次探测性 `fs/readFile` 返回 `os error 3`，其余 71 个全部成功，包括后续 9 次 `fs/readFile`），但截止到自动收尾时仍未发出 `thread/list` 和 `thread/read`。结合实测日志分析，原因如下：

1. **全新空白 `userData` 的冷启动初始化开销**：
   - 为避免干扰用户当前正在运行的 Codex Desktop（PID `21508`），本轮使用了全新的空 `--user-data-dir`。
   - 空白 `userData` 首次启动需依次完成插件市场挂载（`marketplace/add`、`plugin/list`）、本地技能扫描（`skills/list`）、应用检查（`app/installed`）、Windows 沙箱就绪检测（`windowsSandbox/readiness`）与远程控制初始化（`remoteControl/enable`）。22 秒结束时刚好执行到 `remoteControl/enable`，尚未进入主对话视图的会话列表拉取阶段（或首次启动停留在欢迎/新手引导屏，需人工点选一次继续）。
2. **`thread/read` 属于按需触发**：
   - 即使进入主对话视图自动拉取 `thread/list`，单条历史会话的消息详情（`thread/read`）通常也需点击选中具体会话后才触发。
3. **非致命进程警告（同 Phase 0）**：
   - 直接拉起 `ChatGPT.exe` 时 `stderr` 出现 `[windows-updater] Could not register Windows restart preference: 该进程没有程序包标识符`，不影响 WebSocket 通信与协议执行。

---

## 4. 后续建议（Phase 0.2 第二轮验证方案）

为在不修改永久配置、不消耗模型额度的前提下彻底闭环「界面 + 历史会话列表 + 历史消息」，建议下一轮按以下方式微调验证：

1. **延长观测窗口并引入人工交互确认**：
   - 保持本轮已验证通过的安全代理与隔离 `userData` 方案不变（继续 0 额度拦截 `turn/start`），将测试窗口停留时间改为由用户手动确认（或延长至 60–90 秒），由用户在弹出的测试窗口中亲自确认：
     - 界面是否正常渲染（是否跳过欢迎页进入主界面）；
     - 左侧边栏是否自动加载出历史会话列表（代理侧同步记录 `thread/list` 成功与返回条数）；
     - 点击任意一条历史会话后，右侧是否完整渲染历史消息（代理侧同步记录 `thread/read` 成功与 `turnCount`，不发送任何新消息）。
2. **明确隔离 vs. 共享边界**：
   - 若确认测试窗口能正常加载历史会话与消息，再评估下一步是否进入「Phase 0.3：双端实时同步验证」（即同时接入测试版 Desktop + 模拟手机客户端，并用 1 条极短测试消息验证实时流与审批弹窗同步）。
3. **正式工程化时的安全加固建议**：
   - 本轮验证的「高熵一次性路径令牌 + 客户端 PID 树归属校验 + 上游 `capability-token` + 高危 RPC 过滤」组合已在 Windows 上实测可用且延迟极低，后续移植到 Go 网关时可直接采用该安全模型，无需回退到无鉴权 localhost。
