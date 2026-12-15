# CodexGravity Phase 0.3 第二轮验证报告（PHASE0_3_ROUND2.md）

> **测试日期**：2026-12-15  
> **本轮唯一目标**：解决 Phase 0.3 第一轮中「切换到 Codex 视图立刻弹回 ChatGPT」的问题，完成真实环境下人工切换 Codex 界面、查看历史会话列表及打开历史会话渲染的闭环验证。  
> **安全与零消耗核实**：不修改 Codex 软件本体及永久配置（`config.toml` 零写入），保留全部安全代理门禁、沙箱与审批机制，全程 **0 模型调用、0 自动审批、0 账号凭据读取/导出**。

---

## 1. 核心验证结论

**本轮验证全部通过！**

通过将安全代理对 `config/batchWrite` 的策略从「全量拦截」细化为「**仅对非敏感 `desktop.*` 界面偏好做纯内存临时响应，其余所有配置写入继续拦截**」，联动版 Windows 原生 Codex Desktop 成功实现了：
1. **稳定切换至 Codex 界面，不再回滚弹回 ChatGPT**；
2. **正常展示全部 69 条真实历史会话列表**；
3. **用户手动打开多条已完成的历史会话后，完整触发 `thread/read`、`thread/resume`、`thread/turns/list` 与 `thread/items/list`，历史消息在桌面界面正常渲染**。

| 验证项 | 本轮结果 | 实测证据摘要 |
| :--- | :--- | :--- |
| **精准 `config/batchWrite` 白名单（内存态不落盘）** | **通过** | 仅 1 次 `desktop.conversationDetailMode` 在内存临时处理并返回成功，未转发写盘；4 次涉及 `mcp_servers.*` 与 `shell_environment_policy.*` 的写入均被精准拦截（返回 `-32000`）。 |
| **手动切换至 Codex 界面** | **通过** | 用户实测确认成功切入 Codex 界面并稳定停留，未再弹回 ChatGPT。 |
| **历史会话列表显示（`thread/list`）** | **通过** | `thread/list` 多次返回 `ok: true`，完整加载 **69 条**历史会话（`sources: ["vscode"]`）。 |
| **人工打开历史会话与消息渲染** | **通过** | 用户手动打开多条已完成会话（如 `01a2787b`、`01a26aa6`、`01a279e6`），后台依次成功执行 `thread/read`、`thread/resume`、`thread/turns/list`（含 8 轮、47 轮等长会话）及 `thread/items/list`（单批最多 42 条消息项），用户确认界面历史消息正常渲染。 |
| **安全门禁与零额度保护** | **通过** | 仅授权 `ChatGPT.exe`（PID `33496`）通过双重门禁；`turn/start` 等模型/写操作调用数为 `0`。 |

---

## 2. 安全审计明细（`config/batchWrite` 精准分级实测）

本轮共记录 **428 条**脱敏协议事件，代理层访问控制与配置分级审计如下：

- **允许的内存态界面偏好（不写硬盘）**：
  - `desktop.conversationDetailMode`（1 次）
- **继续严格拦截的非界面/敏感配置写入（4 次，全部返回 `-32000`）**：
  - `mcp_servers.node_repl`
  - `mcp_servers.cua_repl`
  - `shell_environment_policy.set.BROWSER_USE_AVAILABLE_BACKENDS`
  - `shell_environment_policy.set.NODE_REPL_TRUSTED_CODE_PATHS`
- **关键工程发现**：
  - 即使上述 MCP 与沙箱环境变量写入被严格拦截，**Codex 主界面切换、历史会话列表与历史消息渲染依然 100% 正常工作**。
  - 同时发现 Codex Desktop 打开历史会话时采用的是 **`thread/read` + `thread/resume` + 分页 `thread/turns/list` + `thread/items/list`** 的按需分页加载策略，后续 CodexGravity 移动端/网关在拉取长会话时也应沿用该分页接口，避免单次全量读取超大历史会话导致卡顿或 OOM。

---

## 3. 已记录为后续任务的已知兼容项（本轮按要求暂不修复）

以下与第一轮一致的周边兼容现象已登记至后续任务清单，不在本轮处理：
1. **未加载线程上的 `mcpServerStatus/list` 瞬态报错**：在会话尚未完成 `thread/resume` 前，桌面端调用 `mcpServerStatus/list` 会返回 `-32600 (thread not found)`，会话加载后恢复正常。
2. **桌面内置 MCP / 计算机操控工具（`windows-computer-use`、`cua_repl`、`node_repl`）**：因外部共享 `app-server` 缺少桌面端私有启动参数且本轮拦截了 `mcp_servers.*` 写入，留待后续专门做兼容适配评估。
3. **MSIX 容器文件系统虚拟化提示**：`statsig-state.json` 的 `EXDEV` 重命名警告与 `BundledPluginsMarketplace` 的 `copyfile` 提示留待后续优化。

---

## 4. 环境恢复确认

- 联动版 Codex Desktop 测试窗口与临时官方 `codex app-server` 已全部关闭；
- 临时测试目录与临时令牌文件已彻底删除；
- 未改动任何永久配置、软件包文件或历史会话，系统已完全恢复原有正常启动方式。

本阶段验证全部完成，当前停止并等待你的下一步指令。
