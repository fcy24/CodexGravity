# CodexGravity 测试报告（TEST_REPORT.md）

> **更新时间**：2026-12-16  
> **测试结论**：Phase 1–5 全部 9 项自动化测试、17 文件安全静态审计、Android APK 签名校验全部通过；正式开发阶段 **0 次额外消耗真实 Codex 模型额度**。

---

## 1. Phase 0 真机实测基线（证据归档：`docs/phase0/`）
- **MSIX 包身份与联动启动**：`Invoke-CommandInDesktopPackage -PreventBreakaway` 恢复完整包身份，457+ 初始化 RPC 通过，零私有 `codex.exe` 副本。
- **真实账户与历史分页渲染**：复用本机 ChatGPT Plus 登录态，69 条历史会话及分页 `thread/turns/list` + `thread/items/list` 正常加载渲染。
- **双端实时流式同步**：18 段逐字流式输出 0 重复、0 遗漏、0 乱序，本机延迟 **0–4 ms**。
- **真弹窗远程审批同步**：模拟手机端发出拒绝（`cancel`）后，原生桌面端 **0 ms** 收到 `serverRequest/resolved` 自动关闭弹窗，测试文件完好无损。

---

## 2. 正式工程自动化测试结果（`node --test tests/*.test.mjs`）

| 阶段 | 测试用例 | 结果 | 耗时 |
| :---: | :--- | :---: | :---: |
| Phase 1 | `Phase 1.1` 本机 Windows Codex Desktop MSIX 兼容性实测 | ✅ 通过 | ~1.4 s |
| Phase 1 | `Phase 1.2` 内存配置白名单拦截敏感配置写入（`mcp_servers.*`/`shell_environment_policy.*`） | ✅ 通过 | <1 ms |
| Phase 1 | `Phase 1.3` 本地安全代理（错令牌 `403`、非法进程 `403`、单连接 `429`、上游 Bearer 注入、内存配置叠加） | ✅ 通过 | ~73 ms |
| Phase 2 | `Phase 2.1` 事件白名单过滤、隐藏临时标题线程、去重且保留连续相同 delta | ✅ 通过 | ~4 ms |
| Phase 2 | `Phase 2.2` 协议中枢（订阅竞态修复、流式输出、历史分页、账户脱敏、审批防重 `409`/未知 `404`/非法决策 `400`、任务中断） | ✅ 通过 | ~411 ms |
| Phase 3 | `Phase 3.1` 应用层 E2EE（P-256 ECDH + HKDF-SHA256 + AES-256-GCM、防重放、防篡改、方向校验） | ✅ 通过 | ~10 ms |
| Phase 3 | `Phase 3.2` 零依赖二维码生成（SVG + 终端 ASCII） | ✅ 通过 | ~4 ms |
| Phase 3 | `Phase 3.3` MobileBridge（未鉴权 `401`、E2EE 加密 WS、心跳 `ping/pong`、断线 `since=seq` 增量补偿） | ✅ 通过 | ~329 ms |
| Phase 4a | `Phase 4a` 手机 Web MVP 静态托管、路径穿越防护、QR 接口与完整端到端业务闭环 | ✅ 通过 | ~546 ms |

**合计**：**9/9 全部通过，0 失败，总耗时 1.64 秒，0 真实模型额度消耗。**

---

## 3. 安全静态审计与成品校验
- **安全静态审计（17 个源码与脚本文件）**：`ISSUES = 0`（无任何 `auth.json` 读取、无硬编码 API Key/Secret、无写入硬盘 `config.toml`、无自动审批逻辑）。
- **Windows 启动脚本防乱码验证**：`scripts/启动CodexGravity.cmd` 严格按 GBK + CRLF 写盘并通过严格 GBK 解码校验；`scripts/start-codexgravity.ps1` 按 UTF-8 带 BOM + CRLF 写盘。
- **Android APK 构建与签名校验**：`dist/CodexGravity.apk`（12.4 KB）经 `aapt2` + `javac` + `d8` + `zipalign` + `apksigner` 打包，通过 `apksigner verify`（APK Signature Scheme v2 = `true`，v3 = `true`）。

---

## 4. 兼容性评估与未测范围（如实声明）
- **已验证正常**：文件读写、终端命令执行、Git/Diff 常规能力、历史会话分页加载、模型与推理档位、双端实时流式、真弹窗远程拒绝同步。
- **已知非核心兼容边界（不阻塞第一版）**：
  - 在外部共享 `app-server` 模式下，因代理保护硬盘 `config.toml` 只读，桌面内置 `windows-computer-use` / `node_repl` / `cua_repl` MCP 首次握手可能失败；
  - 手机浏览器在纯局域网 HTTP 下受限于浏览器安全策略无法直接调用 `crypto.subtle`（WebCrypto），此时走局域网内配对令牌鉴权；跨网建议搭配 Tailscale/WireGuard 加密隧道或 SSH 端口转发（传输层已全程加密）。
- **需用户本人实测项（受物理手机硬件限制）**：
  - 将桌面的 `CodexGravity.apk` 传到你的 Android 手机真机安装，并用手机扫描一键启动后终端里的二维码完成首次真机联调（受无物理手机 ADB 连接限制，AI 无法替你操作真机）。
