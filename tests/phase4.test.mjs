import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MockCodexAppServer } from './mock-app-server.mjs';
import { CodexProtocolHub } from '../src/protocol/codex-hub.mjs';
import { MobileBridge } from '../src/network/mobile-bridge.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, '../src/web');

test('Phase 4a: Mobile Web MVP static assets + full end-to-end session, streaming, approval, interrupt, and QR pairing', async () => {
  const mock = new MockCodexAppServer();
  await mock.start();
  const hub = new CodexProtocolHub({ upstreamUrl: mock.wsUrl, upstreamToken: mock.token });
  await hub.connect();

  const pairToken = 'phase4-e2e-pair-token-abcdef012345';
  const bridge = new MobileBridge({ hub, pairToken, webRoot: WEB_ROOT });
  const started = await bridge.start({ host: '127.0.0.1', port: 0 });
  const baseUrl = `http://127.0.0.1:${started.port}`;
  const authHeaders = { Authorization: `Bearer ${pairToken}`, 'Content-Type': 'application/json' };

  try {
    // 1. Static web assets & path traversal protection
    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    assert.ok((await htmlRes.text()).includes('CodexGravity'));

    const jsRes = await fetch(`${baseUrl}/app.js`);
    assert.equal(jsRes.status, 200);

    const traversal = await fetch(`${baseUrl}/%2e%2e/package.json`);
    assert.notEqual(traversal.status, 200);

    // 2. Localhost pairing QR endpoint
    const qrRes = await fetch(`${baseUrl}/api/pair/qr`);
    assert.equal(qrRes.status, 200);
    const qrJson = await qrRes.json();
    assert.ok(qrJson.svg.startsWith('<svg '));
    assert.ok(qrJson.pairUrl.includes(`token=${pairToken}`));

    // 3. Connect mobile WS
    const ws = new WebSocket(`ws://127.0.0.1:${started.port}/ws/mobile?token=${pairToken}&since=0`);
    const events = [];
    await new Promise((resolve, reject) => {
      ws.addEventListener('message', (ev) => {
        const msg = JSON.parse(ev.data.toString());
        if (msg.type === 'hello') resolve();
        else if (msg.type === 'event') events.push(msg.data);
      });
      ws.addEventListener('error', reject);
    });

    // 4. Create new thread + send message + verify live streaming via WS
    const createRes = await fetch(`${baseUrl}/api/threads`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ model: 'gpt-5.6-luna', effort: 'medium' }),
    });
    assert.equal(createRes.status, 200);
    const created = await createRes.json();
    const tid = created.thread.id;

    const sendRes = await fetch(`${baseUrl}/api/threads/${encodeURIComponent(tid)}/messages`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ text: 'hello from mobile web' }),
    });
    assert.equal(sendRes.status, 200);

    await new Promise((r) => setTimeout(r, 200));
    const streamed = events
      .filter((e) => e.method === 'item/agentMessage/delta' && e.params.threadId === tid)
      .map((e) => e.params.delta)
      .join('');
    assert.equal(streamed, '测试成功');

    // 5. Trigger approval -> mobile rejects -> resolved event pushed -> duplicate rejected (409)
    const appId = mock.triggerApproval(tid, 'turn-x', 'Remove-Item test.txt');
    await new Promise((r) => setTimeout(r, 80));

    const decRes = await fetch(`${baseUrl}/api/approvals/${appId}/decision`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ decision: 'cancel' }),
    });
    assert.equal(decRes.status, 200);

    const dupRes = await fetch(`${baseUrl}/api/approvals/${appId}/decision`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ decision: 'accept' }),
    });
    assert.equal(dupRes.status, 409);

    await new Promise((r) => setTimeout(r, 80));
    assert.ok(events.some((e) => e.method === 'serverRequest/resolved' && e.params.requestId === appId));

    // 6. Interrupt turn
    const intRes = await fetch(`${baseUrl}/api/threads/${encodeURIComponent(tid)}/interrupt`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(intRes.status, 200);
    ws.close();
  } finally {
    await bridge.stop();
    await hub.stop();
    await mock.stop();
  }
});
