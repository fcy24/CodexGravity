# CodexGravity 协议与白名单规范（PROTOCOL.md）

## 1. 上游协议（Official `codex app-server` JSON-RPC 2.0）
- 认证：`--ws-auth capability-token --ws-token-file <runtimeTokenFile>`，握手头 `Authorization: Bearer <token>`。
- 核心客户端请求：
  - `initialize` / `initialized`
  - `account/read` / `account/rateLimits/read` / `model/list` / `project/list`
  - `thread/list` / `thread/read` / `thread/start` / `thread/resume` / `thread/turns/list` / `thread/items/list`
  - `turn/start` / `turn/interrupt`
- 服务端推送通知（**仅以下白名单允许进入手机端增量事件流**）：
  - `thread/started`、`thread/status/changed`、`thread/name/updated`、`thread/tokenUsage/updated`
  - `turn/started`、`turn/completed`
  - `item/started`、`item/completed`、`item/agentMessage/delta`、`item/commandExecution/outputDelta`
  - `serverRequest/resolved`
  - `account/rateLimits/updated`
- 服务端审批请求（需用户亲自处理，禁止自动批准）：
  - `item/commandExecution/requestApproval`
  - `item/fileChange/requestApproval`
  - `item/permissions/requestApproval`
  - 响应格式：`{ "jsonrpc": "2.0", "id": <requestId>, "result": { "decision": "accept" | "decline" | "cancel" } }`

## 2. 手机端 ↔ 网关协议（Mobile Bridge）
- **鉴权**：配对令牌（32 字节高熵随机串，二维码扫码或手动输入）+ 会话 Cookie / `Authorization: Bearer <pairToken>`。
- **可选应用层 E2EE**：基于 P-256 ECDH 密钥交换 + HKDF-SHA256 派生会话密钥 + AES-256-GCM 密文信封（用于跨网/非 TLS 隧道下的端到端加密）。
- **REST API**（均需鉴权）：
  - `GET /api/status`：网关/后端/桌面端状态、在线设备、连接信息、兼容性检查摘要。
  - `GET /api/meta`：可用模型列表、推理档位、账户订阅/额度状态（只读，不含凭据）。
  - `GET /api/threads?limit=&cursor=`：历史会话列表。
  - `GET /api/threads/:id/history?turnsLimit=&cursor=`：分页历史轮次与消息项。
  - `POST /api/threads`：新建会话（`{ cwd?, model?, effort? }`）。
  - `POST /api/threads/:id/messages`：发送消息（`{ text, model?, effort? }`）。
  - `POST /api/threads/:id/interrupt`：中断当前运行中的任务（`{ turnId? }`）。
  - `GET /api/approvals`：当前挂起的审批列表。
  - `POST /api/approvals/:id/decision`：提交审批决策（`{ decision: "accept" | "decline" | "cancel" }`），返回 `200`/`409`/`410`/`404`。
  - `GET /api/events?since=<seq>`：断线增量补偿拉取（配合 WS 实时推送）。
- **WebSocket 实时通道**（`/ws/mobile?token=<pairToken>&since=<seq>`）：
  - 自动补发 `seq > since` 的遗漏白名单事件；
  - 双向应用层心跳 `ping`/`pong`（20s 间隔，零模型 Token 消耗）。
