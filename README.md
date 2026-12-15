# CodexGravity

**让你的 Android 手机随时随地远程操控 Windows 原生 Codex Desktop —— 保留原生桌面端、共享同一个运行中会话、实时流式同步与远程审批。**

[![Platform: Windows + Android](https://img.shields.io/badge/Platform-Windows%20%2B%20Android-2563eb.svg)](#系统要求)
[![Node.js: >=22](https://img.shields.io/badge/Node.js-%3E%3D22-16a34a.svg)](#系统要求)
[![License: MIT](https://img.shields.io/badge/License-MIT-64748b.svg)](LICENSE)

---

## 为什么做 CodexGravity？

目前多数 Codex 远程工具都会让你放弃原生桌面端、改用命令行 CLI 另起一个独立进程，结果手机和电脑里的会话互相割裂、甚至发生写锁冲突。

**CodexGravity 选择了更难但体验更完整的路线**：
通过微软官方的 `Invoke-CommandInDesktopPackage -PreventBreakaway` 保留 Windows 原生 Codex Desktop（MSIX 应用）的完整软件包身份，在**不修改 Codex 软件本体、不改系统环境变量、不改永久 `config.toml`** 的前提下，把桌面端与手机端接入同一个本地受保护的官方 `codex app-server`，真正实现：
- 电脑上正在跑的任务，手机随时看实时流式输出；
- 手机发出的新指令，电脑原生 Codex Desktop 窗口同步出现；
- 电脑触发高危命令/文件修改审批时，手机秒收审批卡片，**任一端批准或拒绝后，另一端弹窗瞬间同步关闭**。

---

## 核心特性

- **保留原生 Codex Desktop**：继续使用你已有的官方登录态、订阅额度与历史会话，退出网关后随时可像平时一样直接启动原生客户端。
- **多种远程连接模式，不与手机 VPN 冲突**：
  - **ngrok 免费固定域名（推荐跨网）**：配置一次固定 `*.ngrok-free.dev` 域名 + 持久化配对令牌，以后重启网关**无需重复扫码**，且不占用 Android 的 VPN 通道，可与手机现有代理/VPN 共存。
  - **局域网直连**：同 Wi-Fi 下零配置扫码即连。
  - **Cloudflare Quick Tunnel / Tailscale**：保留为可选参数（`--tunnel=cloudflare` / `--tunnel=none`）。
- **极致省流量设计**：
  - 全站 API 与静态资源自动开启 **gzip 压缩**；
  - 历史会话默认**按 8 轮分页**加载，并自动剥离图片、视频、音频及内联 base64 媒体（显示为 `[图片/视频已省略，节省流量]`），同时截断超长命令输出；
  - 设置页内置 **ngrok 免费额度进度条**，随时查看本月已用/剩余出站流量（1 GB 上限）和 HTTP 请求次数（20,000 次上限）。
- **移动端双形态（Web PWA + 原生 Android APK）**：
  - 手机浏览器扫码即用，支持「添加到主屏幕」；
  - 仓库 `dist/CodexGravity.apk` 提供轻量原生 Android 壳层（约 140 KB，带专属图标、前台服务保活、Wi-Fi/5G 切网自动重连与系统通知）。
- **零额外模型 Token 消耗**：连接、心跳、断线增量补帧与流量统计全走本地协议，绝不替你调用模型。
- **安全红线**：
  - 绝不读取、记录或上传你的 OpenAI / Codex 账号凭据；
  - 绝不直接暴露官方 `codex app-server` 到公网；
  - 绝不自动批准任何审批请求；
  - 支持 P-256 ECDH + HKDF-SHA256 + AES-256-GCM 端到端加密与单调序号防重放。

---

## 系统要求

- **电脑端**：Windows 10 / 11（x64），已安装并登录微软商店版 **OpenAI Codex Desktop**（MSIX 包 `OpenAI.Codex`）。
- **运行环境**：**Node.js >= 22**（若本机已随 Codex 安装内置 Node，启动脚本也会自动探测）。
- **手机端**：任意 Android 手机（安装 `dist/CodexGravity.apk` 或直接使用 Chrome/Edge 浏览器）。
- **跨网访问（可选，推荐）**：安装微软商店版 `ngrok`：
  ```powershell
  winget install --id 9MVS1J51GMK6 --source msstore
  ```

---

## 快速开始

### 1. 克隆项目

```powershell
git clone https://github.com/fcy24/CodexGravity.git
cd CodexGravity
```

### 2. （推荐）配置 ngrok 免费固定域名（只需配置一次）

如果你希望在 5G / 外出时也能稳定连回电脑，且重启网关不用重复扫码：

1. 前往 [ngrok 官网](https://ngrok.com/) 注册免费账号，在控制台获取：
   - 你的 **Authtoken**（Your Authtoken）
   - 免费领取 1 个静态开发域名（Domains -> New Domain，形如 `xxx.ngrok-free.dev`）
2. 安装微软商店版 ngrok（签名正版，避免杀毒误报）：
   ```powershell
   winget install --id 9MVS1J51GMK6 --source msstore
   ```
3. 双击运行 `scripts\配置ngrok固定域名.cmd`（或命令行执行 `npm run setup:ngrok`），按提示粘贴域名和 Authtoken。
   - 凭据仅保存在你本机的 `%LOCALAPPDATA%\CodexGravity\tunnel-secret.json`，绝不会写入代码仓库。
   - 网关拉起 ngrok 时会自动清空子进程的代理环境变量直连公网，既避免免费版代理拦截（`ERR_NGROK_9009`），也不消耗代理流量。

> 如果只在家里同一个 Wi-Fi 下使用，可以跳过第 2 步，直接启动即可。

### 3. 一键启动网关与原生 Codex Desktop

1. 先关闭当前已经打开的 Codex Desktop 窗口（确保没有正在执行的任务，避免双后端竞争）。
2. 双击 **`scripts\启动CodexGravity.cmd`**（或命令行执行 `npm start`）。
   - 仅局域网模式：`node src/index.mjs --tunnel=none`
   - Cloudflare 临时隧道模式：`node src/index.mjs --tunnel=cloudflare`
3. 启动后终端会依次完成兼容性检查、拉起官方 `codex app-server`、通过 MSIX 包身份打开原生 Codex Desktop，并打印配对链接和二维码（同时自动复制链接到剪贴板）。

### 4. 手机连接

- **方式 A（推荐，原生 Android APK）**：将 [dist/CodexGravity.apk](dist/CodexGravity.apk) 发送到手机安装，首次打开粘贴终端显示的完整配对地址（`https://你的域名/?token=...`）即可。以后重启电脑端网关，手机打开直接自动连上，无需再次扫码。
- **方式 B（免安装浏览器版）**：手机浏览器直接扫码或粘贴配对链接打开即可。

### 5. 安全退出

在电脑端黑色终端窗口按 **`Ctrl + C`** 即可安全退出：程序会自动释放防休眠锁并清理运行状态，之后随时可以从开始菜单正常启动原生 Codex Desktop。

---

## 架构概览

```text
┌─────────────────────────────┐         ┌──────────────────────────────┐
│  Windows 原生 Codex Desktop │         │  Android APK / Mobile Web UI │
│  (MSIX 包身份完整保留)        │         │  (流式渲染 / 审批 / 流量监控)   │
└──────────────┬──────────────┘         └──────────────┬───────────────┘
               │ 本地安全代理 (一次性路径令牌 + 进程校验)      │ HTTPS / WSS (Bearer + E2EE + gzip)
               ▼                                       ▼
┌──────────────────────────────┐        ┌──────────────────────────────┐
│   LocalDesktopProxy          │◄──────►│   MobileBridge + Tunnel      │
│   (零延迟审批旁路同步)         │        │   (ngrok / LAN / Cloudflare) │
└──────────────┬───────────────┘        └──────────────┬───────────────┘
               │                                       │
               └───────────────► ┌─────────────────────┴──────────────┐
                                 │  CodexProtocolHub + ApprovalArb    │
                                 │  (分页历史 / 媒体剥离 / 断线补帧)     │
                                 └─────────────────────┬──────────────┘
                                                       │ 127.0.0.1 + capability-token
                                                       ▼
                                         官方 codex app-server
```

---

## 目录结构

```text
CodexGravity/
├── src/
│   ├── index.mjs                    # 主入口：进程编排、隧道启动、二维码输出
│   ├── gateway/                     # 本地安全代理、MSIX 包内启动、兼容性检查、WS 实现
│   ├── protocol/                    # CodexProtocolHub、事件白名单与环形缓冲、审批仲裁
│   ├── network/                     # MobileBridge、E2EE、TunnelManager、持久化与流量统计
│   └── web/                         # 移动端 Web 前端（PWA、Markdown/Diff、设置与流量页）
├── android/                         # 原生 Android 壳层源码与轻量无 Gradle 构建脚本
├── dist/                            # 预编译的 Android APK（CodexGravity.apk）
├── scripts/                         # Windows 一键启动与 ngrok 配置脚本
├── tests/                           # 自动化单元测试（全 Mock，0 真实模型额度消耗）
└── docs/                            # 技术可行性报告与架构设计文档
```

---

## 开发、测试与自行打包 APK

### 运行自动化测试（0 模型额度消耗）

```powershell
npm test
```

### 自行编译 Android APK（可选）

仓库已包含 `android/build-apk.ps1`（直接使用 JDK + Android SDK `aapt2`/`d8`/`zipalign`/`apksigner`，无需下载庞大的 Gradle 依赖）：

```powershell
# 确保已安装 JDK 17/21 与 Android SDK（设置 ANDROID_HOME 环境变量）
powershell -ExecutionPolicy Bypass -File android\build-apk.ps1
```

---

## 已知兼容性与注意事项

- **常用功能完整支持**：对话收发、历史分页浏览、流式输出、模型与推理档位切换、任务中断、文件读写/Diff、终端命令执行与双端审批同步均已实测通过。
- **部分桌面专属内置扩展工具**：在共享外部 `app-server` 模式下，强依赖桌面私有管道的内置工具（如 `windows-computer-use`）可能握手失败，不影响日常代码开发与远程审批。
- **审批严格度**：原生 Codex Desktop 默认开启 `auto_review`（低风险操作可能自动放行）；如需删除或高危命令强制弹出人工确认，请在原生桌面端设置中调高审批策略。
- **ngrok 免费额度提示**：ngrok 免费版每月提供 1 GB 出站流量与 20,000 次 HTTP 请求（每月 1 日重置）。本工具已默认开启 gzip 压缩、WebSocket 长连接及历史图/视频省略，可在手机端「设置 -> 免费公网流量」实时查看余量。

---

## 许可证

本项目基于 [MIT License](LICENSE) 开源。
