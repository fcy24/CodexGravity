# CodexGravity Phase 0.3 第一轮验证报告（PHASE0_3_ROUND1.md）

> **测试日期**：2026-12-15  
> **测试目标**：在用户正常退出原生 Codex Desktop 后，复用真实 `CODEX_HOME` 与已有官方登录态，通过 `Invoke-CommandInDesktopPackage` + 本地安全代理验证账户状态、主界面、工作区、历史会话列表、`thread/read`、桌面内置工具注册状态及与正常启动的功能差异。  
> **安全与零消耗核实**：未修改 Codex 软件本体及永久配置，未读取/复制/导出账号凭据，无多后端同时写会话，全程 **0 次 `turn/start`、0 模型额度消耗、0 自动审批**。

---

## 1. 一句话核心结论

**真实环境下，联动版 Codex Desktop 顺利通过安全代理连上了官方 `app-server`，成功加载了真实登录态（`chatgpt` / `plus`）、69 条历史会话（`thread/list`）、13 个模型、Windows 沙箱就绪状态及 6 个 MCP 服务；但用户切到「Codex」视图时会立刻弹回「ChatGPT」——经日志 100% 定位，原因是本轮测试代理的只读守卫拦截了桌面端切换视图时调用的 `config/batchWrite`，并非 `Invoke-CommandInDesktopPackage` 或 `CODEX_APP_SERVER_WS_URL` 方案本身的缺陷。**

| 验证项 | 本轮结果 | 实测证据摘要 |
| :--- | :--- | :--- |
| **1. 原生桌面端退出与单后端保证** | **通过** | 确认原桌面端无活跃写锁并由用户正常退出；启动前校验残留进程数为 `0`。 |
| **2. 真实账户状态加载** | **通过** | `getAuthStatus`（`chatgpt`）、`account/read`（`plus`）全程 `ok: true`，未触发重新登录。 |
| **3. 主界面、工作区与历史会话列表** | **部分通过（受 `config/batchWrite` 拦截影响）** | 后台 `thread/list` 成功返回 **`69` 条真实历史会话**（`sources: ["vscode"]`），`project/list`、`threadSection/list`、`model/list`（13 个模型）均 `ok: true`；但前端切换到 Codex 视图时因测试代理拦截 `config/batchWrite` 导致回滚弹回 ChatGPT。 |
| **4. 用户手选历史会话与 `thread/read` 渲染** | **未完成人工渲染核验（仅后台自动触发 1 次）** | 日志记录到后台自动调用 `thread/read` 返回 `ok: true`（`threadIdPrefix: 01a26aa6`），但因界面切回 ChatGPT，用户未能手动点选已完成会话核验消息渲染。 |
| **5. 桌面内置工具注册状态（未调用）** | **已采样（部分差异）** | `mcpServerStatus/list` 返回 6 个已注册 MCP 服务（`agent-hub`、`codex_apps`、`cua_repl`、`node_repl`、`rea`、`windows-computer-use`），且桌面端正常创建了 `codex-app-tools`、`codex-computer-use`、`codex-browser-use`、`OpenAI.CodexSandbox` 命名管道及 `codex-computer-use-swift.exe`；但日志显示 `windows-computer-use` 在外部共享 `app-server` 模式下首次 MCP 握手失败。 |
| **6. 零额度与安全守卫** | **通过** | 全程未调用 `turn/start` 或任何工具，0 额度消耗，无凭据泄露。 |

---

## 2. 「切换到 Codex 立刻弹回 ChatGPT」的精准根因定位

日志时间线（`events.jsonl` 与 `desktop_stderr.log`）精确还原了切换瞬间的全过程：

1. 用户点击从 ChatGPT 切换到 Codex 视图（UTC `14:37:13` – `14:37:16`）。
2. 桌面端立即通过安全代理成功拉取了 `thread/list`（返回 69 条会话）、`threadSection/list`、`model/list`（13 个模型）。
3. 紧接着桌面端 `[settings-store]` 调用 **`config/batchWrite`** 持久化视图模式切换状态。
4. 本轮测试脚本为保绝对只读，将 `config/batchWrite` 列入了 `BLOCKED_METHODS` 并返回 JSON-RPC `-32000` 错误。
5. `desktop_stderr.log` 第 42–47、51、55 行连续记录：
   ```text
   [settings-store] Failed to persist desktop settings
     errorMessage="Blocked by Phase 0.3 read-only guard: config/batchWrite"
   [bundled-plugins] bundled_plugins_reconcile_failed
     errorMessage="Blocked by Phase 0.3 read-only guard: config/batchWrite"
   ```
6. 因设置持久化失败，前端视图状态自动回滚，导致用户看到「一切换到 Codex 就立刻弹回 ChatGPT」。

---

## 3. 与正常直接启动相比的功能差异记录

除上述测试只读守卫引起的 `config/batchWrite` 拦截外，本轮在真实环境下实测捕捉到以下 **3 处真实工程差异**：

1. **MSIX 容器重定向层的文件操作差异（中低影响）**：
   - 写入 `AppData\Roaming\Codex\web\Codex\statsig-state.json` 时报错 `EXDEV: cross-device link not permitted`（原子重命名跨卷受限，仅影响 Statsig 本地状态持久化）；
   - `BundledPluginsMarketplace` 将内置插件目录复制到 `%USERPROFILE%\.codex\.tmp\bundled-marketplaces\...` 时报 `UNKNOWN: copyfile`（但已安装的插件市场与应用仍可正常读取）。
2. **个别桌面内置 MCP 工具在外部 `app-server` 模式下握手失败（中等影响）**：
   - 虽然桌面端主进程正常拉起了 `codex-computer-use-swift.exe` 并监听了 `\\.\pipe\codex-app-tools-*` 等管道，但 `desktop_stderr.log` 第 26 行记录：
     `Failed to discover app tools ... error="MCP startup failed: handshaking with MCP server failed: connection closed: initialize response" ... server=windows-computer-use`
   - 原因：外部独立启动的 `codex app-server` 缺少桌面端私有启动时注入的 `CODEX_APP_TOOLS_PIPE_PATH` / `CODEX_APP_TOOLS_TOKEN` 与部分桌面 MCP 启动参数，因此在共享 `app-server` 模式下，`windows-computer-use` 等重度依赖桌面端私密管道的工具可能无法直接工作（但常规代码会话、文件读写、命令执行、沙箱就绪 `windowsSandbox/readiness: ready` 均不受影响）。
3. **测试期只读保护需精细化区分**：
   - 桌面端在正常浏览 UI 与切换模式时会合法调用 `config/batchWrite`（写 UI 偏好），测试只读阶段若要阻止模型消耗和会话修改，应只拦截 `turn/start`、`turn/steer`、`review/start`、`command/exec`、`thread/start`、`thread/delete`、`environment/add` 等，而**不应一刀切拦截 `config/batchWrite`**（或者在测试期对 `config/batchWrite` 返回模拟成功而不落盘，避免改动真实配置文件的同时让 UI 正常切换）。

---

## 4. 环境恢复与下一步建议

- **已恢复正常状态**：已关闭联动版 Codex Desktop 测试窗口与临时 `codex app-server` 后端，清空全部临时目录，你现在可以直接从开始菜单/桌面图标正常启动原生 Codex Desktop。
- **下一步建议（Phase 0.3 第二轮，可选）**：
  - 仅做 1 行微调：让测试代理对 `config/batchWrite` 返回无副作用的模拟成功（既不修改你的永久 `config.toml`，又不让前端回滚弹回 ChatGPT），即可由你顺利切入 Codex 视图、手动点开一条已完成的历史会话，彻底完成 `thread/read` 与历史消息渲染的人工核验。

本轮验证到此停止，不进入双端实时同步测试，等待你的下一步指令。
