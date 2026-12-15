// CodexGravity Main Gateway Entrypoint (Phase 1 - 5 + Persistent Pairing + Pluggable Tunnels)
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { detectCodexInstallation, findRunningCodexDesktop } from './gateway/compat.mjs';
import { LocalDesktopProxy } from './gateway/desktop-proxy.mjs';
import { ProcessManager } from './gateway/process-manager.mjs';
import { CodexProtocolHub } from './protocol/codex-hub.mjs';
import { MobileBridge } from './network/mobile-bridge.mjs';
import { WindowsKeepAlive } from './network/keepalive.mjs';
import { GatewayStore, TrafficTracker } from './network/gateway-store.mjs';
import { TunnelManager, findNgrokBinary } from './network/tunnel-manager.mjs';
import { renderQrAscii } from './network/qr.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.join(__dirname, 'web');

function parseCliArgs(argv) {
  const opts = {
    noLaunchDesktop: false,
    rotateToken: false,
    setupNgrok: false,
    tunnel: null, // ngrok | cloudflare | none | auto
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--no-launch-desktop') opts.noLaunchDesktop = true;
    else if (a === '--rotate-token') opts.rotateToken = true;
    else if (a === '--setup-ngrok') opts.setupNgrok = true;
    else if (a.startsWith('--tunnel=')) opts.tunnel = a.slice('--tunnel='.length).trim().toLowerCase();
    else if (a === '--tunnel' && argv[i + 1]) opts.tunnel = argv[++i].trim().toLowerCase();
  }
  return opts;
}

function askQuestion(rl, prompt) {
  return new Promise((resolve) => rl.question(prompt, (ans) => resolve(ans.trim())));
}

async function runNgrokSetupWizard(store) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log('=== CodexGravity ngrok 免费固定域名配置向导 ===');
    console.log('说明：凭据仅保存在本机用户目录 (%LOCALAPPDATA%\\CodexGravity)，绝不会写入代码库或上传。');
    const cur = store.loadConfig();
    const domain = await askQuestion(
      rl,
      `1. 请输入你的 ngrok 免费固定域名 (如 abc-def.ngrok-free.app)${cur.ngrokDomain ? ` [当前: ${cur.ngrokDomain}]` : ''}: `
    );
    const token = await askQuestion(
      rl,
      '2. 请输入你的 ngrok Authtoken (直接回车保留已保存的令牌): '
    );
    store.saveNgrokCredentials({
      domain: domain || cur.ngrokDomain,
      authtoken: token || undefined,
    });
    console.log('[配置已保存] 下次启动 CodexGravity 将自动使用你的 ngrok 免费固定域名！');
  } finally {
    rl.close();
  }
}

function formatMB(bytes) {
  return (bytes / (1024 * 1024)).toFixed(2);
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const store = new GatewayStore();

  if (opts.setupNgrok) {
    await runNgrokSetupWizard(store);
    process.exit(0);
  }

  const config = store.loadConfig({ rotateToken: opts.rotateToken });
  const traffic = new TrafficTracker(store.stateDir);
  const listenPort = Number(process.env.CODEXGRAVITY_PORT || 39001);

  console.log('=== CodexGravity Windows Gateway ===');
  if (opts.rotateToken) {
    console.log('[配对令牌] 已轮换生成新的持久化配对令牌，手机端需重新扫码一次。');
  }

  const compat = detectCodexInstallation();
  if (!compat.ok) {
    console.error('[兼容检测失败]', compat.errors.join(' | '));
    process.exit(1);
  }
  console.log(`[兼容检测通过] Codex Desktop ${compat.version} (${compat.packageFamilyName}), CLI: ${compat.codexCliVersion}`);
  for (const w of compat.warnings) console.warn('[兼容提示]', w);

  if (!opts.noLaunchDesktop) {
    const running = findRunningCodexDesktop();
    if (running.length > 0) {
      console.warn('[提示] 检测到本机已运行 Codex/ChatGPT 进程。为避免双后端冲突，请先关闭原 Codex 窗口后重试，或使用 --no-launch-desktop 参数仅启动后端测试。');
      process.exit(2);
    }
  }

  const procMgr = new ProcessManager({ compat });
  const appInfo = await procMgr.startAppServer();
  console.log(`[1/5] 官方 codex app-server 已启动 (PID=${appInfo.pid}, 127.0.0.1:${appInfo.port}, capability-token 保护)`);

  const desktopProxy = new LocalDesktopProxy({
    upstreamUrl: appInfo.url,
    upstreamToken: appInfo.token,
  });
  const proxyInfo = await desktopProxy.start(0);
  console.log(`[2/5] 本地安全代理已就绪 (127.0.0.1:${proxyInfo.port}, 高熵一次性路径令牌 + 进程校验)`);

  const hub = new CodexProtocolHub({
    upstreamUrl: appInfo.url,
    upstreamToken: appInfo.token,
  });
  await hub.connect();
  console.log(`[3/5] Codex 协议中枢已连接 (${hub.userAgent || 'ok'})`);

  // Zero-latency desktop approval bypass lock to close millisecond desktop-vs-mobile race window
  desktopProxy.on('desktop:approvalSubmitted', ({ requestId }) => {
    hub.markDesktopApprovalSubmitted(requestId);
  });

  const keepAlive = new WindowsKeepAlive();
  const tunnelMgr = new TunnelManager({ stateDir: store.stateDir });

  const bridge = new MobileBridge({
    hub,
    pairToken: config.pairToken,
    webRoot: WEB_ROOT,
    trafficTracker: traffic,
    getPublicUrl: () => tunnelMgr.publicUrl,
    getGatewayStatus: () => ({
      codexVersion: compat.version,
      desktopConnected: desktopProxy.desktopConnected,
      desktopPid: desktopProxy.desktopPid,
      keepAliveActive: keepAlive.active,
      tunnelMode: tunnelMgr.mode,
      publicUrl: tunnelMgr.publicUrl,
    }),
  });
  const bridgeInfo = await bridge.start({ host: '0.0.0.0', port: listenPort });
  console.log(`[4/5] 手机桥接服务已启动 (端口 ${bridgeInfo.port}, 持久化配对令牌已启用)`);

  // Resolve tunnel mode: CLI --tunnel > env CODEXGRAVITY_TUNNEL > saved config.tunnelMode
  const requestedTunnel = (opts.tunnel || process.env.CODEXGRAVITY_TUNNEL || config.tunnelMode || 'auto').toLowerCase();
  const ngrokDomain = process.env.NGROK_DOMAIN || config.ngrokDomain || '';
  const ngrokToken = store.getNgrokAuthtoken();

  let effectiveTunnelMode = requestedTunnel;
  if (effectiveTunnelMode === 'auto') {
    if (ngrokDomain && ngrokToken && findNgrokBinary()) {
      effectiveTunnelMode = 'ngrok';
    } else {
      effectiveTunnelMode = 'none';
    }
  }

  let publicPairUrl = null;
  if (effectiveTunnelMode === 'ngrok' || effectiveTunnelMode === 'cloudflare') {
    try {
      const tRes = await tunnelMgr.start({
        mode: effectiveTunnelMode,
        localPort: bridgeInfo.port,
        ngrokDomain,
        ngrokAuthtoken: ngrokToken,
      });
      if (tRes.publicUrl) {
        publicPairUrl = `${tRes.publicUrl}/?token=${config.pairToken}`;
        console.log(`[5/5] 公网加密隧道已上线 (${tRes.mode}): ${tRes.publicUrl} (inspect 已关闭，仅代理手机桥接端口)`);
      }
    } catch (err) {
      console.warn(`[5/5] 公网隧道(${effectiveTunnelMode})未启动，已自动回退局域网/Tailscale: ${err.message}`);
    }
  } else {
    console.log('[5/5] 公网隧道未启用（当前为局域网/Tailscale 模式；配置 ngrok 固定域名后可免 VPN 5G 直连）');
  }

  // Dynamic keep-alive: keep PC awake while mobile is connected or Codex is running a turn
  const syncKeepAlive = () => keepAlive.setAwake(bridge.onlineClients > 0 || hub.hasActiveWork());
  bridge.on('mobile:connected', syncKeepAlive);
  bridge.on('mobile:disconnected', syncKeepAlive);
  hub.on('event', syncKeepAlive);

  // Recover from unexpected app-server restart
  procMgr.on('appServer:restarted', (newInfo) => {
    console.warn(`[故障恢复] 官方 app-server 已自动重启 (PID=${newInfo.pid}, 端口 ${newInfo.port})`);
    desktopProxy.updateUpstream(newInfo.url, newInfo.token);
    hub.updateUpstream(newInfo.url, newInfo.token);
    hub.connect().catch(() => {});
  });

  if (!opts.noLaunchDesktop) {
    procMgr.launchNativeDesktop(proxyInfo.wsUrl);
    console.log('[桌面端] 已通过 MSIX 官方包身份启动原生 Codex Desktop。');
  }

  const primaryPairUrl = publicPairUrl || bridgeInfo.access.preferred.pairUrl;
  const primaryLabel = publicPairUrl
    ? `推荐固定公网地址(${tunnelMgr.mode}/5G+VPN不冲突)`
    : (bridgeInfo.access.preferred.kind === 'overlay_vpn'
      ? '推荐跨网地址(Tailscale/5G直连)'
      : '推荐局域网地址');

  const tStat = traffic.getSummary();
  console.log('\n---------------- 手机扫码或打开以下地址 ----------------');
  console.log(`${primaryLabel}: ${primaryPairUrl}`);
  if (publicPairUrl && bridgeInfo.access.lan.length > 0) {
    console.log(`同Wi-Fi局域网地址: ${bridgeInfo.access.lan[0].pairUrl}`);
  }
  if (bridgeInfo.access.overlay.length > 0) {
    console.log(`Tailscale 跨网地址: ${bridgeInfo.access.overlay[0].pairUrl}`);
  }
  console.log(`本机管理地址:   ${bridgeInfo.access.local.pairUrl}`);
  console.log(`本月流量统计(${tStat.month}): 出站 ${formatMB(tStat.bytesOut)} MB / 1024 MB (${tStat.bytesPercent}%), HTTP请求 ${tStat.httpRequests} / 20000 (${tStat.reqPercent}%)`);
  if (tStat.warningLevel !== 'ok') {
    console.warn('[流量预警] 本月免费公网隧道流量已超过 80%，建议同 Wi-Fi 时优先走局域网地址。');
  }
  if (process.platform === 'win32') {
    try {
      spawnSync('clip.exe', [], { input: primaryPairUrl, encoding: 'utf8', windowsHide: true });
      console.log('[已自动复制到剪贴板] 首次配对直接粘贴给手机即可，后续重启免重复扫码！');
    } catch {}
  }
  console.log('\n' + renderQrAscii(primaryPairUrl));
  console.log('--------------------------------------------------------');
  console.log('按 Ctrl+C 安全退出。');

  const shutdown = async () => {
    console.log('\n正在安全关闭 CodexGravity...');
    tunnelMgr.stop();
    keepAlive.stop();
    traffic.stop();
    await bridge.stop();
    await hub.stop();
    await desktopProxy.stop();
    await procMgr.stop({ closeDesktop: false });
    console.log('已安全退出。');
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[启动失败]', err);
  process.exit(1);
});
