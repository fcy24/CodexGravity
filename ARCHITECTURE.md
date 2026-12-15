# CodexGravity 系统架构设计（ARCHITECTURE.md）

## 1. 总体拓扑

```
[Windows 原生 Codex Desktop (MSIX)]
        │  CODEX_APP_SERVER_WS_URL = ws://127.0.0.1:<proxyPort>/ws/<48B一次性令牌>
        ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                    CodexGravity Windows Gateway (Node.js)               │
│  ┌─────────────────────┐  ┌──────────────────────┐  ┌────────────────┐ │
│  │ Local Desktop Proxy │  │ Codex Protocol Hub   │  │ Mobile Bridge  │ │
│  │ • 路径令牌(常量比较)│  │ • 白名单事件过滤     │  │ • Bearer 配对  │ │
│  │ • ChatGPT.exe PID   │  │ • 订阅竞态自动修复   │  │ • E2EE(可选/开)│ │
│  │ • desktop.* 内存配置│  │ • 审批仲裁/防重/TTL  │  │ • 增量 seq 补偿│ │
│  └──────────┬──────────┘  │ • 请求 ID 隔离       │  │ • 心跳/重连    │ │
│             │             └──────────┬───────────┘  └───────┬────────┘ │
│             └────────────────────────┼──────────────────────┘          │
│                                      ▼                                  │
│         [唯一官方 codex.exe app-server (--ws-auth capability-token)]    │
└──────────────────────────────────────┬──────────────────────────────────┘
                                       │ (局域网 / Tailscale / SSH 隧道)
                                       ▼
                [Android 手机：Web MVP (PWA) / 原生 Android APK]
```

## 2. 关键架构决策（源自 Phase 0 实测）
1. **MSIX 包内启动（Phase 0.2 R3）**：使用微软官方 `Invoke-CommandInDesktopPackage -PackageFamilyName 'OpenAI.Codex_2p2nqsd0c76g0' -AppId 'App' -PreventBreakaway`，在保留包身份的同时仅向本次进程注入临时 `CODEX_APP_SERVER_WS_URL`。
2. **双连接 + 协议中枢模式（Phase 0.4 R1 & R2b）**：
   - 原生桌面端经 `Local Desktop Proxy` 接入官方 `app-server`；
   - `Codex Protocol Hub` 作为独立鉴权客户端接入同一个官方 `app-server`，采用 Phase 0.4 R2b 验证通过的**「在 `thread/status/changed: active` 时订阅 + 退避重试」**策略彻底消除 `no rollout found` 竞态；
   - 仅将**白名单内必要业务事件**分配单调递增序号 `seq` 写入环形缓冲（支持手机断线/切网增量补发），绝不裸透传所有内部协议包。
3. **审批安全仲裁（Phase 0.4 R2）**：
   - 网关维护 `ApprovalArbitrator` 状态机：`pending` → `resolved` / `expired`；
   - 手机端与桌面端同时收到 `requestApproval`，任一端决议后官方后端下发 `serverRequest/resolved`，另一端 0ms 同步关闭弹窗；
   - 重复提交返回 `409`、TTL 超时返回 `410`、未知 ID 返回 `404`；网关永不自动批准。
4. **Windows 保活与防休眠**：
   - 有活跃任务或手机在线时，通过 Windows `SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)` 防止电脑休眠断联；空闲超时后自动释放，不干扰用户正常锁屏/省电。
