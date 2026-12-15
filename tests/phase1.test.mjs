import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { detectCodexInstallation } from '../src/gateway/compat.mjs';
import { upgradeToWebSocket } from '../src/gateway/ws-server.mjs';
import { LocalDesktopProxy, isSafeMemoryConfigKey } from '../src/gateway/desktop-proxy.mjs';

test('Phase 1.1: Windows Codex Desktop MSIX compatibility detection', () => {
  const info = detectCodexInstallation();
  assert.equal(info.ok, true, `compat errors: ${info.errors.join('; ')}`);
  assert.equal(info.packageFamilyName, 'OpenAI.Codex_2p2nqsd0c76g0');
  assert.ok(info.chatGptExe);
  assert.ok(info.codexExe);
  assert.equal(info.invokeInDesktopPackageAvailable, true);
});

test('Phase 1.2: Memory-only config key whitelist rejects sensitive keys', () => {
  assert.equal(isSafeMemoryConfigKey('desktop.conversationDetailMode'), true);
  assert.equal(isSafeMemoryConfigKey('approval_policy'), true);
  assert.equal(isSafeMemoryConfigKey('approvals_reviewer'), true);
  assert.equal(isSafeMemoryConfigKey('mcp_servers.node_repl.enabled'), false);
  assert.equal(isSafeMemoryConfigKey('shell_environment_policy.inherit'), false);
  assert.equal(isSafeMemoryConfigKey('desktop.auth.token'), false);
  assert.equal(isSafeMemoryConfigKey('plugins.enabled'), false);
});

test('Phase 1.3: LocalDesktopProxy enforces auth token, PID check, single-client cap, and config guard', async () => {
  // Spin up mock upstream app-server requiring Bearer token
  const upstreamToken = 'test-upstream-secret-token-123456';
  let upstreamAuthSeen = null;
  let upstreamConfigWriteCount = 0;

  const upstreamServer = http.createServer((req, res) => { res.writeHead(404); res.end(); });
  upstreamServer.on('upgrade', (req, socket) => {
    upstreamAuthSeen = req.headers.authorization;
    if (req.headers.authorization !== `Bearer ${upstreamToken}`) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    const ws = upgradeToWebSocket(req, socket);
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw);
      if (msg.method === 'config/batchWrite') {
        upstreamConfigWriteCount++;
      } else if (msg.method === 'config/read') {
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { config: { desktop: { theme: 'dark' } } } }));
      } else if (msg.method === 'initialize') {
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'mock-upstream' } }));
      }
    });
  });

  await new Promise((r) => upstreamServer.listen(0, '127.0.0.1', r));
  const upPort = upstreamServer.address().port;

  let allowProc = false;
  const proxy = new LocalDesktopProxy({
    upstreamUrl: `ws://127.0.0.1:${upPort}`,
    upstreamToken,
    verifyProcess: () => (allowProc ? { ok: true, pid: 12345, procName: 'ChatGPT' } : { ok: false, reason: 'rogue_proc' }),
    maxClients: 1,
  });
  await proxy.start(0);

  try {
    // 1. Bad path token -> rejected
    await assert.rejects(
      () => new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${proxy.port}/ws/wrong-token`);
        ws.addEventListener('open', () => resolve('opened'));
        ws.addEventListener('error', () => reject(new Error('rejected')));
      })
    );

    // 2. Correct token but unauthorized process -> rejected
    allowProc = false;
    await assert.rejects(
      () => new Promise((resolve, reject) => {
        const ws = new WebSocket(proxy.wsUrl);
        ws.addEventListener('open', () => resolve('opened'));
        ws.addEventListener('error', () => reject(new Error('rejected')));
      })
    );

    // 3. Authorized process -> succeeds, memory desktop.* write works, sensitive write blocked
    allowProc = true;
    const ws = new WebSocket(proxy.wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve);
      ws.addEventListener('error', reject);
    });

    const rpc = (payload) => new Promise((resolve) => {
      const handler = (ev) => {
        const msg = JSON.parse(ev.data.toString());
        if (msg.id === payload.id) {
          ws.removeEventListener('message', handler);
          resolve(msg);
        }
      };
      ws.addEventListener('message', handler);
      ws.send(JSON.stringify(payload));
    });

    const initRes = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    assert.equal(initRes.result.userAgent, 'mock-upstream');
    assert.equal(upstreamAuthSeen, `Bearer ${upstreamToken}`);

    // Safe desktop.* memory write
    const safeWrite = await rpc({
      jsonrpc: '2.0',
      id: 2,
      method: 'config/batchWrite',
      params: { edits: [{ keyPath: 'desktop.conversationDetailMode', value: 'codex' }] },
    });
    assert.equal(safeWrite.error, undefined);
    assert.equal(upstreamConfigWriteCount, 0);

    // Verify overlay on config/read
    const cfgRead = await rpc({ jsonrpc: '2.0', id: 3, method: 'config/read', params: {} });
    assert.equal(cfgRead.result.config.desktop.conversationDetailMode, 'codex');
    assert.equal(cfgRead.result.config.desktop.theme, 'dark');

    // Sensitive write must be blocked
    const badWrite = await rpc({
      jsonrpc: '2.0',
      id: 4,
      method: 'config/batchWrite',
      params: { edits: [{ keyPath: 'mcp_servers.evil.enabled', value: true }] },
    });
    assert.equal(badWrite.error.code, -32001);
    assert.equal(upstreamConfigWriteCount, 0);

    // 4. Second simultaneous connection must be rejected (maxClients=1)
    await assert.rejects(
      () => new Promise((resolve, reject) => {
        const ws2 = new WebSocket(proxy.wsUrl);
        ws2.addEventListener('open', () => resolve('opened'));
        ws2.addEventListener('error', () => reject(new Error('rejected')));
      })
    );

    ws.close();
  } finally {
    await proxy.stop();
    await new Promise((r) => upstreamServer.close(r));
  }
});
