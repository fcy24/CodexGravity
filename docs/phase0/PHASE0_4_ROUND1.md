# CodexGravity Phase 0.4 第一轮验证报告（PHASE0_4_ROUND1.md）

> **测试日期**：2026-12-15  
> **本轮唯一目标**：验证 Windows 原生 Codex Desktop 与独立的模拟手机客户端能否共享同一个运行中的官方 `codex app-server` 会话，并实现实时同步显示用户消息、模型输出和任务完成状态。  
> **严格约束核实**：仅发送 **1 次**真实模型请求（提示词：`只回复 OK，不使用任何工具。`），0 自动审批，0 工具调用，0 永久配置修改，0 账号凭据读取/导出，未修改任何已有历史会话。

---

## 1. 核心验证结论

**全面通过！Windows 原生 Codex Desktop 与模拟手机客户端成功共享同一个运行中的官方 Codex 后端与同一个活跃会话，实现了 3–6 毫秒级的实时同屏同步，零重复、零遗漏、零乱序。**

- **共享后端实证**：
  - 唯一官方后端 `codex.exe app-server`：PID **`416`**，监听 `127.0.0.1:61989`（强制 `--ws-auth capability-token`）。
  - **客户端 1（原生 Codex Desktop）**：经本地安全代理（高熵路径令牌 + `ChatGPT.exe` PID `31528` 校验 + 精准 `desktop.*` 内存白名单）接入 `127.0.0.1:61989`。
  - **客户端 2（独立模拟手机脚本）**：直接持 `Authorization: Bearer <token>` 独立接入同一个 `127.0.0.1:61989`。
- **共享会话与轮次标识**：
  - 专用测试会话名称：`[Phase0.4测试] 手机同步验证`
  - 共享 `threadId`：**`01a27a35-ecbf-7ea0-894d-856d12826ad2`**
  - 共享 `turnId`：**`01a27a38-87b9-7cf2-9fcb-86702a89b2f1`**
- **用户体验实测**：
  - 模拟手机创建会话后，原生 Codex Desktop 在 `0 ms` 内同步收到 `thread/started` 并在左边栏显示该测试会话；
  - 模拟手机发出提示词后，模型在 `3.014 s` 内回复 `"OK"` 并完成任务，用户肉眼确认原生桌面端实时同步显示了用户消息、模型输出与任务完成状态。

---

## 2. 双端事件顺序与毫秒级同步延迟实测记录

以下数据直接采样自双端同步日志（`phone_events.jsonl` 与 `desktop_events.jsonl`），同一台本机时钟基准，零时钟漂移：

| 序号 | 事件类型（`method`） | 细节（`itemType` / `delta` / `status`） | 模拟手机时间（UTC） | 原生桌面端时间（UTC） | 同步延迟（Desktop − Phone） |
| :---: | :--- | :--- | :--- | :--- | :---: |
| 1 | `thread/started` | 新建专用测试会话 | `14:58:04.507Z` | `14:58:04.507Z` | **0 ms** |
| 2 | `thread/status/changed` | `status = active` | `15:00:54.895Z` | `15:00:54.899Z` | **+4 ms** |
| 3 | `turn/started` | `status = inProgress` | `15:00:54.896Z` | `15:00:54.899Z` | **+3 ms** |
| 4 | `item/started` | `itemType = userMessage` | `15:00:55.059Z` | `15:00:55.062Z` | **+3 ms** |
| 5 | `item/completed` | `itemType = userMessage` | `15:00:55.114Z` | `15:00:55.119Z` | **+5 ms** |
| 6 | `item/started` | `itemType = agentMessage` | `15:00:57.721Z` | `15:00:57.726Z` | **+5 ms** |
| 7 | `item/agentMessage/delta` | `delta = "OK"` | `15:00:57.722Z` | `15:00:57.727Z` | **+5 ms** |
| 8 | `item/completed` | `itemType = agentMessage` | `15:00:57.772Z` | `15:00:57.776Z` | **+4 ms** |
| 9 | `thread/tokenUsage/updated` | Token 用量刷新 | `15:00:57.814Z` | `15:00:57.818Z` | **+4 ms** |
| 10 | `thread/status/changed` | `status = idle` | `15:00:57.847Z` | `15:00:57.853Z` | **+6 ms** |
| 11 | `turn/completed` | `status = completed` | `15:00:57.848Z` | `15:00:57.854Z` | **+6 ms** |

### 数据一致性核验
- **重复检查**：**0 条重复**（11 项核心同步事件双端均精确各收 1 次）。
- **遗漏检查**：**0 条遗漏**（用户消息、流式输出、用量统计、状态变更、任务完成全部 100% 同步到达原生桌面端；桌面端额外收到属于客户端视图层的 `thread/name/updated`、`thread/settings/updated`、`turn/moderationMetadata`、`thread/readState/changed`，属正常协议行为）。
- **乱序检查**：**0 处乱序**（双端事件发生顺序完全一致）。
- **延迟统计**：有效同步延迟范围 **0–6 ms**，平均 **4.1 ms**（包含本地安全代理转发开销）。

---

## 3. 架构里程碑意义与下一步建议

至此，CodexGravity 项目最难的技术可行性闭环已全部用真机实测打通：
- **Phase 0.2 Round 3**：攻克 Windows MSIX 包身份与动态环境变量传递（`Invoke-CommandInDesktopPackage -PreventBreakaway`）；
- **Phase 0.3 Round 2**：攻克真实账户、Codex 视图切换（精准 `desktop.*` 内存白名单）与历史会话分页渲染；
- **Phase 0.4 Round 1（本轮）**：攻克**原生 Codex Desktop ↔ 外部客户端共享同一运行中会话的毫秒级实时同步**。

后续如进入 Phase 0.4 第二轮（可选验证），仅剩最后一项核心交互验证：**远程审批同步**（触发一条需要审批的只读/安全命令，验证桌面端与模拟手机端同时收到 `requestApproval`，由手机端批准/拒绝后桌面端弹窗通过 `serverRequest/resolved` 自动消失）。

---

## 4. 环境恢复确认

- 联动版 Codex Desktop 测试窗口与临时官方 `codex app-server`（PID `416`）已全部关闭；
- 临时测试目录与临时令牌文件已彻底清理；
- 系统已完全恢复原有正常启动方式（你可以随时从开始菜单/桌面图标正常打开原生 Codex Desktop）。

本轮验证已完成，当前停止，等待你的下一步指令。
