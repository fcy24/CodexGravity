// Zero-dependency UI & Performance Audit Runner for CodexGravity V0.2
// Uses MockCodexAppServer + CodexProtocolHub + MobileBridge + local headless Edge CDP.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MockCodexAppServer } from './mock-app-server.mjs';
import { CodexProtocolHub } from '../src/protocol/codex-hub.mjs';
import { MobileBridge } from '../src/network/mobile-bridge.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'docs', 'v0.2');
fs.mkdirSync(OUT_DIR, { recursive: true });

const MODE = process.argv[2] || 'before'; // 'before' | 'after'

function findBrowser() {
  const candidates = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function buildRichMockServer() {
  const mock = new MockCodexAppServer({ token: 'audit-token' });
  const now = Date.now();
  const oneDay = 86400 * 1000;

  // Override meta responses slightly for richer realistic quota/models
  const origOnMsg = mock._onMessage.bind(mock);
  mock._onMessage = (ws, raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return origOnMsg(ws, raw); }
    const reply = (result) => ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
    if (msg.method === 'account/rateLimits/read') {
      return reply({
        primary: {
          usedPercent: 28,
          windowMinutes: 300,
          resetsAt: new Date(now + 2 * 3600 * 1000 + 18 * 60 * 1000).toISOString(),
        },
        secondary: {
          usedPercent: 41,
          windowMinutes: 10080,
          resetsAt: new Date(now + 4 * oneDay).toISOString(),
        },
      });
    }
    if (msg.method === 'model/list') {
      return reply({
        data: [
          { id: 'gpt-5.4-codex', displayName: 'GPT-5.4 Codex', supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'] },
          { id: 'gpt-5.3-codex', displayName: 'GPT-5.3 Codex', supportedReasoningEfforts: ['low', 'medium', 'high'] },
          { id: 'o4-mini-codex', displayName: 'o4-mini Codex', supportedReasoningEfforts: ['low', 'medium'] },
        ],
      });
    }
    return origOnMsg(ws, raw);
  };

  // Seed rich threads across dates and workspaces
  const longItems = [];
  for (let i = 1; i <= 20; i++) {
    longItems.push({
      id: `u-${i}`,
      type: 'userMessage',
      content: [{ type: 'text', text: i === 20
        ? '请检查 `src/gateway/desktop-proxy.mjs` 里的令牌比较逻辑，并补一个单元测试验证非法路径会被拒绝。'
        : `第 ${i} 轮排查：请确认 STM32 CAN 中断回调与环形缓冲区在高频帧下的边界安全性。` }],
    });
    if (i === 20) {
      longItems.push({
        id: 'cmd-20',
        type: 'commandExecution',
        status: 'completed',
        command: 'git diff --stat src/gateway/desktop-proxy.mjs',
        cwd: 'C:\\workspace\\CodexGravity',
        exitCode: 0,
        durationMs: 312,
        aggregatedOutput: ' src/gateway/desktop-proxy.mjs | 18 ++++++++++++------\n 1 file changed, 12 insertions(+), 6 deletions(-)',
      });
      longItems.push({
        id: 'fc-20',
        type: 'fileChange',
        status: 'completed',
        changes: [
          {
            path: 'src/gateway/desktop-proxy.mjs',
            kind: 'modified',
            diff: '@@ -41,6 +41,10 @@ function verifyPathToken(reqUrl, expected) {\n-  return reqUrl === `/ws/${expected}`;\n+  const actual = reqUrl.startsWith("/ws/") ? reqUrl.slice(4) : "";\n+  if (actual.length !== expected.length) return false;\n+  return crypto.timingSafeEqual(Buffer.from(actual), Buffer.from(expected));\n }',
          },
        ],
      });
    }
    longItems.push({
      id: `a-${i}`,
      type: 'agentMessage',
      status: 'completed',
      text: i === 20
        ? `已完成排查并修复路径令牌比对逻辑：\n\n### 修复要点\n- 将普通字符串相等替换为 \`crypto.timingSafeEqual\`，避免时序侧信道泄露。\n- 统一拦截缺少 \`/ws/\` 前缀或长度不匹配的升级请求。\n\n\`\`\`js\nexport function verifyPathToken(reqUrl, expected) {\n  const actual = reqUrl.startsWith('/ws/') ? reqUrl.slice(4) : '';\n  if (actual.length !== expected.length) return false;\n  return crypto.timingSafeEqual(Buffer.from(actual), Buffer.from(expected));\n}\n\`\`\`\n\n| 检查项 | 结果 | 耗时 |\n| :--- | :--- | :--- |\n| 合法令牌握手 | 通过 | 4ms |\n| 非法路径拦截 | 401 拒绝 | 1ms |`
        : `已核对第 ${i} 轮缓冲区实现：写入端采用无锁单生产者索引，读取端在主循环消费，溢出时丢弃最新帧并递增 \`rxOverflowCount\`，不会踩内存。`,
    });
  }

  mock.seedThread({
    id: '0195c9a1-7b32-7c90-8f41-9d2a6e3b1101',
    name: '修复安全代理令牌校验与单测',
    preview: '请检查 desktop-proxy.mjs 里的令牌比较逻辑...',
    cwd: 'C:\\workspace\\CodexGravity',
    model: 'gpt-5.4-codex',
    reasoningEffort: 'high',
    status: { type: 'idle' },
    createdAt: new Date(now - 2 * 3600 * 1000).toISOString(),
    updatedAt: new Date(now - 5 * 60 * 1000).toISOString(),
    turns: [{ id: 'turn-main', status: 'completed', items: longItems }],
  });

  mock.seedThread({
    id: '0195c9a1-7b32-7c90-8f41-9d2a6e3b1102',
    name: null,
    preview: '帮我分析 STM32 GM6020 串级 PID 速度环震荡原因',
    cwd: 'C:\\stm32\\test4_gimbal',
    model: 'gpt-5.4-codex',
    reasoningEffort: 'medium',
    status: { type: 'active' },
    createdAt: new Date(now - 1 * oneDay).toISOString(),
    updatedAt: new Date(now - 1 * oneDay).toISOString(),
    turns: [{
      id: 'turn-2',
      status: 'inProgress',
      items: [
        { id: 'u-g1', type: 'userMessage', content: [{ type: 'text', text: '帮我分析 STM32 GM6020 串级 PID 速度环震荡原因' }] },
        { id: 'a-g1', type: 'agentMessage', status: 'completed', text: '先检查机械零点过零处理与 1kHz 控制周期下的微分项噪声。' },
      ],
    }],
  });

  mock.seedThread({
    id: '0195c9a1-7b32-7c90-8f41-9d2a6e3b1103',
    name: '优化 Android 前台服务保活策略',
    preview: '减少唤醒锁耗电并适配切网重连',
    cwd: 'C:\\workspace\\CodexGravity',
    model: 'gpt-5.3-codex',
    reasoningEffort: 'low',
    status: { type: 'idle' },
    createdAt: new Date(now - 5 * oneDay).toISOString(),
    updatedAt: new Date(now - 5 * oneDay).toISOString(),
    turns: [{
      id: 'turn-3',
      status: 'completed',
      items: [
        { id: 'u-k1', type: 'userMessage', content: [{ type: 'text', text: '减少唤醒锁耗电并适配切网重连' }] },
        { id: 'a-k1', type: 'agentMessage', status: 'completed', text: '已改为有界唤醒锁，并通过 `ConnectivityManager.NetworkCallback` 触发重连。' },
      ],
    }],
  });

  return mock;
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.seq = 0;
    this.pending = new Map();
  }
  async connect() {
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      ws.addEventListener('open', resolve);
      ws.addEventListener('error', reject);
      ws.addEventListener('message', (ev) => {
        const msg = JSON.parse(String(ev.data));
        if (msg.id && this.pending.has(msg.id)) {
          const { res, rej } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) rej(new Error(msg.error.message));
          else res(msg.result);
        }
      });
    });
  }
  send(method, params = {}) {
    const id = ++this.seq;
    return new Promise((res, rej) => {
      this.pending.set(id, { res, rej });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.text || 'Eval exception');
    }
    return r.result?.value;
  }
  async screenshot(filePath) {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(filePath, Buffer.from(data, 'base64'));
  }
  close() {
    try { this.ws?.close(); } catch {}
  }
}

async function waitForCdp(port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/list`);
      const list = await r.json();
      const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) return page.webSocketDebuggerUrl;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('CDP endpoint did not start in time');
}

async function main() {
  const browserPath = findBrowser();
  if (!browserPath) {
    console.error('No Edge/Chrome executable found');
    process.exit(1);
  }

  const mock = buildRichMockServer();
  const mockInfo = await mock.start();
  const hub = new CodexProtocolHub({ upstreamUrl: mockInfo.url, upstreamToken: mockInfo.token, deltaCoalesceMs: 0 });
  await hub.connect();
  const bridge = new MobileBridge({
    hub,
    pairToken: 'audit-pair-token-0123456789abcdef',
    webRoot: path.join(ROOT, 'src', 'web'),
    getGatewayStatus: () => ({ version: '0.2.0', uptimeSec: 3600, desktopConnected: true }),
  });
  const bridgeInfo = await bridge.start({ host: '127.0.0.1', port: 0 });

  const cdpPort = 19222 + Math.floor(Math.random() * 500);
  const userDataDir = path.join(ROOT, '.tmp-edge-audit-' + Date.now());
  const browser = spawn(browserPath, [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ], { stdio: 'ignore' });

  const report = { mode: MODE, timestamp: new Date().toISOString(), viewports: {}, perf: {} };

  try {
    const wsUrl = await waitForCdp(cdpPort);
    const cdp = new CdpClient(wsUrl);
    await cdp.connect();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');

    const baseUrl = `http://127.0.0.1:${bridgeInfo.port}/?token=${bridgeInfo.pairToken}`;
    const widths = [320, 360, 393, 412];

    // Cold load timing at 360x800
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 360, height: 800, deviceScaleFactor: 2, mobile: true,
    });
    const t0 = Date.now();
    await cdp.send('Page.navigate', { url: baseUrl });
    // Wait until messages rendered
    await cdp.eval(`new Promise((resolve) => {
      const check = () => {
        const msgs = document.querySelectorAll('#messages > *');
        if (msgs.length >= 10) return resolve(true);
        setTimeout(check, 40);
      };
      check();
    })`);
    report.perf.coldLoadMs = Date.now() - t0;

    // Trigger a pending approval so screenshots show approval card too
    mock.triggerApproval('0195c9a1-7b32-7c90-8f41-9d2a6e3b1101', 'turn-main', 'git push origin main --force');
    await new Promise((r) => setTimeout(r, 200));

    // Check layout across all 4 widths
    for (const w of widths) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: w, height: 800, deviceScaleFactor: 2, mobile: true,
      });
      await new Promise((r) => setTimeout(r, 120));
      const metrics = await cdp.eval(`(() => {
        const docOverflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
        const header = document.querySelector('header');
        const headerHeight = header ? Math.round(header.getBoundingClientRect().height) : 0;
        const chatHead = document.querySelector('.chat-head');
        const chatHeadHeight = chatHead ? Math.round(chatHead.getBoundingClientRect().height) : 0;
        const wrappedButtons = [];
        document.querySelectorAll('header button, .topbar button, .topbar .badge').forEach((el) => {
          const r = el.getBoundingClientRect();
          if (r.width > 0 && r.height > 44) wrappedButtons.push({ text: el.textContent.trim(), h: Math.round(r.height) });
        });
        const topbarOverflow = header ? Math.max(0, Math.round(header.scrollWidth - header.clientWidth)) : 0;
        return { docOverflow, headerHeight, chatHeadHeight, totalTopChrome: headerHeight + chatHeadHeight, topbarOverflow, wrappedButtons };
      })()`);
      report.viewports[`${w}dp`] = metrics;
    }

    // Capture 360dp main chat + approval screenshot
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 360, height: 800, deviceScaleFactor: 2, mobile: true,
    });
    await new Promise((r) => setTimeout(r, 150));
    await cdp.screenshot(path.join(OUT_DIR, `${MODE}-360-chat.png`));

    // Open sidebar and capture screenshot
    await cdp.eval(`document.getElementById('menuBtn')?.click();`);
    await new Promise((r) => setTimeout(r, 260));
    await cdp.screenshot(path.join(OUT_DIR, `${MODE}-360-sidebar.png`));
    await cdp.eval(`document.getElementById('menuBtn')?.click(); document.getElementById('sidebarBackdrop')?.click();`);
    await new Promise((r) => setTimeout(r, 220));

    // If 'after' mode, also capture settings sheet & light theme
    if (MODE === 'after') {
      await cdp.eval(`document.getElementById('settingsBtn')?.click();`);
      await new Promise((r) => setTimeout(r, 260));
      await cdp.screenshot(path.join(OUT_DIR, `${MODE}-360-settings.png`));
      await cdp.eval(`document.getElementById('closeSettingsBtn')?.click();`);
      await new Promise((r) => setTimeout(r, 220));
    }

    // Benchmark 80 streaming deltas on the 40+ message thread
    const streamStart = Date.now();
    await cdp.eval(`window.__cgMutations = 0;
      const obs = new MutationObserver((list) => { window.__cgMutations += list.length; });
      obs.observe(document.getElementById('messages'), { childList: true, subtree: true });
      window.__cgObs = obs;`);

    mock.broadcastSubscribed('0195c9a1-7b32-7c90-8f41-9d2a6e3b1101', {
      jsonrpc: '2.0', method: 'turn/started',
      params: { threadId: '0195c9a1-7b32-7c90-8f41-9d2a6e3b1101', turn: { id: 'turn-bench', status: 'inProgress' } },
    });
    mock.broadcastSubscribed('0195c9a1-7b32-7c90-8f41-9d2a6e3b1101', {
      jsonrpc: '2.0', method: 'item/started',
      params: { threadId: '0195c9a1-7b32-7c90-8f41-9d2a6e3b1101', turnId: 'turn-bench', item: { id: 'bench-msg', type: 'agentMessage', status: 'inProgress' } },
    });
    for (let k = 0; k < 80; k++) {
      mock.broadcastSubscribed('0195c9a1-7b32-7c90-8f41-9d2a6e3b1101', {
        jsonrpc: '2.0', method: 'item/agentMessage/delta',
        params: { threadId: '0195c9a1-7b32-7c90-8f41-9d2a6e3b1101', turnId: 'turn-bench', itemId: 'bench-msg', delta: `段落${k}测试内容 ` },
      });
      await new Promise((r) => setTimeout(r, 8));
    }
    mock.broadcastSubscribed('0195c9a1-7b32-7c90-8f41-9d2a6e3b1101', {
      jsonrpc: '2.0', method: 'turn/completed',
      params: { threadId: '0195c9a1-7b32-7c90-8f41-9d2a6e3b1101', turn: { id: 'turn-bench', status: 'completed' } },
    });
    await new Promise((r) => setTimeout(r, 150));
    report.perf.stream80DeltasWallMs = Date.now() - streamStart;
    report.perf.streamDomMutations = await cdp.eval(`(() => {
      window.__cgObs?.disconnect();
      return window.__cgMutations;
    })()`);

    // Measure cached thread switch latency (switch to thread 2 then back to thread 1)
    const swStart = Date.now();
    await cdp.eval(`(() => {
      const items = document.querySelectorAll('.thread-item');
      if (items[1]) items[1].click();
    })()`);
    await new Promise((r) => setTimeout(r, 200));
    const swBackStart = Date.now();
    await cdp.eval(`(() => {
      const items = document.querySelectorAll('.thread-item');
      if (items[0]) items[0].click();
    })()`);
    await cdp.eval(`new Promise((resolve) => {
      const check = () => {
        const msgs = document.querySelectorAll('#messages > *');
        if (msgs.length >= 10) return resolve(true);
        setTimeout(check, 5);
      };
      check();
    })`);
    report.perf.switchBackMs = Date.now() - swBackStart;
    report.perf.switchTotalMs = Date.now() - swStart;

    fs.writeFileSync(path.join(OUT_DIR, `audit-${MODE}.json`), JSON.stringify(report, null, 2), 'utf8');
    console.log(JSON.stringify(report, null, 2));
    cdp.close();
  } finally {
    try { browser.kill(); } catch {}
    await bridge.stop();
    await hub.stop();
    await mock.stop();
    setTimeout(() => { try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {} }, 500);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
