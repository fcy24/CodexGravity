import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { E2EESession } from '../src/network/e2ee.mjs';
import { renderQrSvg, renderQrAscii } from '../src/network/qr.mjs';
import { GatewayStore, TrafficTracker } from '../src/network/gateway-store.mjs';
import { MockCodexAppServer } from './mock-app-server.mjs';
import { CodexProtocolHub } from '../src/protocol/codex-hub.mjs';
import { MobileBridge } from '../src/network/mobile-bridge.mjs';

test('Phase 3.1: E2EE authenticated ECDH (MITM guard), directional keys, deterministic nonce, anti-replay, and tamper detection', () => {
  const pairToken = 'high-entropy-pair-secret-32bytes!';
  const clientEcdh = crypto.createECDH('prime256v1');
  const clientPub = clientEcdh.generateKeys().toString('base64');

  const { session: serverSession, handshakeResponse } = E2EESession.createServerHandshake(clientPub, pairToken);
  assert.ok(handshakeResponse.serverMac);

  // Tampered serverMac (LAN MITM attempt) must fail
  assert.throws(
    () => E2EESession.createClientSession({ ...handshakeResponse, serverMac: 'ZmFrZQ==' }, clientEcdh, pairToken),
    /E2EE_MITM_AUTH_FAILED/
  );

  const clientSession = E2EESession.createClientSession(handshakeResponse, clientEcdh, pairToken);

  const env1 = clientSession.encrypt({ hello: 'codexgravity', n: 1 }, 'c2s');
  const dec1 = serverSession.decrypt(env1, 'c2s');
  assert.deepEqual(dec1, { hello: 'codexgravity', n: 1 });

  // Replay of same counter must fail
  assert.throws(() => serverSession.decrypt(env1, 'c2s'), /E2EE_REPLAY_DETECTED/);

  // Direction mismatch must fail
  const env2 = serverSession.encrypt({ ok: true }, 's2c');
  assert.throws(() => clientSession.decrypt(env2, 'c2s'), /E2EE_DIRECTION_MISMATCH/);

  // Nonce tampering must fail deterministic nonce check
  const badIvEnv = { ...env2, iv: crypto.randomBytes(12).toString('base64') };
  assert.throws(() => clientSession.decrypt(badIvEnv, 's2c'), /E2EE_NONCE_MISMATCH/);

  // Normal s2c decrypt succeeds
  assert.deepEqual(clientSession.decrypt(env2, 's2c'), { ok: true });

  // Tampered ciphertext must fail GCM auth
  const env3 = serverSession.encrypt({ secret: 42 }, 's2c');
  const buf = Buffer.from(env3.ct, 'base64');
  buf[0] ^= 0xff;
  env3.ct = buf.toString('base64');
  assert.throws(() => clientSession.decrypt(env3, 's2c'));
});

test('Phase 3.2: Zero-dependency QR generator outputs valid SVG and ASCII', () => {
  const url = 'http://192.168.1.88:39001/?token=abcdef0123456789abcdef0123456789';
  const svg = renderQrSvg(url);
  assert.ok(svg.startsWith('<svg '));
  assert.ok(svg.includes('<path d="M'));
  const ascii = renderQrAscii(url);
  assert.ok(ascii.includes('█'));
});

test('Phase 3.3: MobileBridge enforces Bearer auth, E2EE WebSocket, heartbeat, and incremental replay (since=seq)', async () => {
  const mock = new MockCodexAppServer();
  await mock.start();
  const hub = new CodexProtocolHub({ upstreamUrl: mock.wsUrl, upstreamToken: mock.token });
  await hub.connect();

  const pairToken = 'pair-secret-token-for-phase3-test';
  const bridge = new MobileBridge({ hub, pairToken, heartbeatIntervalMs: 60000 });
  const started = await bridge.start({ host: '127.0.0.1', port: 0 });
  const baseUrl = `http://127.0.0.1:${started.port}`;

  try {
    // 1. Unauthorized REST blocked
    const unauth = await fetch(`${baseUrl}/api/status`);
    assert.equal(unauth.status, 401);

    // 2. Authorized REST succeeds
    const authRes = await fetch(`${baseUrl}/api/status`, {
      headers: { Authorization: `Bearer ${pairToken}` },
    });
    assert.equal(authRes.status, 200);
    const statusJson = await authRes.json();
    assert.equal(statusJson.hubInitialized, true);

    // 3. E2EE Handshake + encrypted WebSocket + ping/pong + live events
    const clientEcdh = crypto.createECDH('prime256v1');
    const clientPub = clientEcdh.generateKeys().toString('base64');
    const hsRes = await fetch(`${baseUrl}/api/e2ee/handshake`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${pairToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientPublicKey: clientPub }),
    });
    assert.equal(hsRes.status, 200);
    const hs = await hsRes.json();
    const clientE2ee = E2EESession.createClientSession(hs, clientEcdh, pairToken);

    const ws1 = new WebSocket(`ws://127.0.0.1:${started.port}/ws/mobile?token=${pairToken}&e2ee=${hs.sessionId}&deviceId=dev-A&since=0`);
    const ws1Msgs = [];
    await new Promise((resolve, reject) => {
      ws1.addEventListener('message', (ev) => {
        const plain = clientE2ee.decrypt(JSON.parse(ev.data.toString()), 's2c');
        ws1Msgs.push(plain);
        if (plain.type === 'hello') {
          ws1.send(JSON.stringify(clientE2ee.encrypt({ type: 'ping' }, 'c2s')));
        }
        if (plain.type === 'pong') resolve();
      });
      ws1.addEventListener('error', reject);
    });
    assert.equal(ws1Msgs[0].e2eeActive, true);
    ws1.close();

    // 4. Generate events while mobile is offline, then reconnect with since=0 and verify incremental replay
    mock.simulateDesktopNewThread('offline-t1');
    mock.simulateDesktopTurnStart('offline-t1', 'offline-turn1', 'hi');
    await new Promise((r) => setTimeout(r, 200));

    const ws2 = new WebSocket(`ws://127.0.0.1:${started.port}/ws/mobile?token=${pairToken}&since=0`);
    const replayed = [];
    await new Promise((resolve, reject) => {
      ws2.addEventListener('message', (ev) => {
        const msg = JSON.parse(ev.data.toString());
        replayed.push(msg);
        if (msg.type === 'event' && msg.data.method === 'item/completed') resolve();
      });
      ws2.addEventListener('error', reject);
    });
    const deltas = replayed
      .filter((m) => m.type === 'event' && m.data.method === 'item/agentMessage/delta')
      .map((m) => m.data.params.delta)
      .join('');
    assert.equal(deltas, '测试成功');

    // 5. Same deviceId reconnect evicts old zombie socket, and stale epoch triggers sync_reset frame
    let ws2Closed = false;
    ws2.addEventListener('close', () => { ws2Closed = true; });
    const ws3 = new WebSocket(`ws://127.0.0.1:${started.port}/ws/mobile?token=${pairToken}&deviceId=dev-B&since=0`);
    await new Promise((resolve) => ws3.addEventListener('open', resolve));
    let ws3Evicted = false;
    ws3.addEventListener('close', () => { ws3Evicted = true; });

    const ws4 = new WebSocket(`ws://127.0.0.1:${started.port}/ws/mobile?token=${pairToken}&deviceId=dev-B&epoch=stale-epoch&since=1`);
    const ws4Types = [];
    await new Promise((resolve, reject) => {
      ws4.addEventListener('message', (ev) => {
        const msg = JSON.parse(ev.data.toString());
        ws4Types.push(msg.type);
        if (msg.type === 'sync_reset') resolve();
      });
      ws4.addEventListener('error', reject);
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(ws3Evicted, true);
    assert.ok(ws4Types.includes('sync_reset'));

    ws2.close();
    ws4.close();
  } finally {
    await bridge.stop();
    await hub.stop();
    await mock.stop();
  }
});

test('Phase 3.4: Persistent GatewayStore keeps pairToken across restarts and TrafficTracker computes free-tier warnings', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-store-test-'));
  try {
    const store1 = new GatewayStore(tmpDir);
    const cfg1 = store1.loadConfig();
    assert.equal(cfg1.pairToken.length, 48);

    // Second startup reuses identical pairToken (no repeat QR scan needed)
    const store2 = new GatewayStore(tmpDir);
    const cfg2 = store2.loadConfig();
    assert.equal(cfg2.pairToken, cfg1.pairToken);

    // Explicit rotation creates a new token
    const cfg3 = store2.loadConfig({ rotateToken: true });
    assert.notEqual(cfg3.pairToken, cfg1.pairToken);

    // Saving ngrok domain normalizes URL and keeps authtoken in separate secret file
    store2.saveNgrokCredentials({ domain: 'https://demo-dev.ngrok-free.app/', authtoken: 'test-token-value' });
    const cfg4 = store2.loadConfig();
    assert.equal(cfg4.ngrokDomain, 'demo-dev.ngrok-free.app');
    assert.equal(cfg4.tunnelMode, 'ngrok');
    assert.equal('ngrokAuthtoken' in cfg4, false);
    assert.equal(store2.getNgrokAuthtoken(), 'test-token-value');

    // TrafficTracker accumulates bytes & HTTP requests, triggers warn at >=80% and persists across reload
    const tracker = new TrafficTracker(tmpDir, { monthlyByteLimit: 1000, monthlyRequestLimit: 100, flushIntervalMs: 0 });
    tracker.recordHttpRequest(50, 300);
    tracker.recordWsOut(550);
    tracker.recordWsIn(20);
    const s1 = tracker.getSummary();
    assert.equal(s1.bytesOut, 850);
    assert.equal(s1.httpRequests, 1);
    assert.equal(s1.warningLevel, 'warn');
    tracker.flush();

    const tracker2 = new TrafficTracker(tmpDir, { monthlyByteLimit: 1000, monthlyRequestLimit: 100, flushIntervalMs: 0 });
    assert.equal(tracker2.getSummary().bytesOut, 850);
    tracker.stop();
    tracker2.stop();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
