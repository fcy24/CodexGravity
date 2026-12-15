# CodexGravity 工程协作规范（AGENTS.md）

## 1. 项目边界
- 保留 Windows 原生 Codex Desktop（MSIX 包身份 `OpenAI.Codex_2p2nqsd0c76g0`），禁止用 CLI 替代。
- 不修改 Codex 软件本体、系统永久环境变量、注册表、快捷方式及 `~/.codex/config.toml`。
- 不读取、导出、记录或传输账号凭据（如 `auth.json`）。
- 不绕过认证、沙箱、权限与审批机制，禁止自动批准任何审批请求。
- 不向公网暴露无鉴权服务；不未经授权借用第三方官方中继服务器。
- 远程连接、心跳、增量同步机制本身不得产生额外模型 Token 消耗。

## 2. 技术栈与目录约定
- **运行时**：本机 Node.js v26（零第三方 npm 依赖，纯原生 ESM + `node:http` / `node:crypto` / `WebSocket` / `node:test`）。
- **核心模块**：
  - `src/gateway/`：Phase 1 网关、安全代理、MSIX 包内启动器、进程/保活管理、版本兼容性检测。
  - `src/protocol/`：Phase 2 Codex JSON-RPC 2.0 适配器、白名单事件过滤、订阅竞态修复、审批仲裁与防重/防过期状态机、增量缓冲与断线补偿。
  - `src/network/`：Phase 3 局域网发现/接入、二维码配对、ECDH+AES-256-GCM 端到端加密、心跳与断线重连、安全跨网（Tailscale/SSH/自建隧道）适配器、Windows 动态防休眠。
  - `src/web/`：Phase 4a 轻量手机 Web MVP（零构建单页 PWA，支持加主屏幕全屏使用）。
  - `android/`：Phase 4b 原生 Android 客户端工程（Kotlin + WebView/原生网络监听与前台服务保活）。
  - `scripts/`：Windows 一键启动与诊断脚本（`.cmd` 使用 GBK+CRLF，`.ps1` 使用 UTF-8 BOM+CRLF）。
  - `tests/`：基于 `node:test` 与模拟 `app-server` 的全量自动化测试（0 模型额度消耗）。

## 3. 提交与验证规范
- 每个 Phase 验收通过（`npm test` 全绿）后执行一次本地 `git commit`。
- 同步更新 `PROGRESS.md`、`TASKS.md`、`FILE_MAP.md`、`TEST_REPORT.md`。
