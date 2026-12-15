// Phase 1: Hardened Local Security Proxy for Native Codex Desktop
// Enforces: 48-char high-entropy path token (timingSafeEqual) + ChatGPT.exe PID check + single-client cap + memory-only config guard
import http from 'node:http';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { upgradeToWebSocket } from './ws-server.mjs';

function timingSafeStrEqual(a, b) {
  const ba = Buffer.from(a || '', 'utf8');
  const bb = Buffer.from(b || '', 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export function isSafeMemoryConfigKey(keyPath) {
  if (typeof keyPath !== 'string' || !keyPath) return false;
  // Never persist anything to disk config.toml through this proxy;
  // only allow non-sensitive desktop UI state and in-session approval toggle in memory.
  if (keyPath.startsWith('desktop.')) {
    const forbidden = ['auth', 'mcp', 'plugin', 'shell', 'exec', 'token', 'key', 'secret'];
    const lower = keyPath.toLowerCase();
    return !forbidden.some((w) => lower.includes(w));
  }
  return keyPath === 'approval_policy' || keyPath === 'approvals_reviewer';
}

export function applyMemoryConfigOverrides(configObj, overrides) {
  if (!configObj || typeof configObj !== 'object') return configObj;
  const clone = JSON.parse(JSON.stringify(configObj));
  for (const [keyPath, val] of Object.entries(overrides)) {
    const parts = keyPath.split('.');
    let cur = clone;
    for (let i = 0; i < parts.length - 1; i++) {
      if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
      cur = cur[parts[i]];
    }
    cur[parts[parts.length - 1]] = val;
  }
  return clone;
}

export function defaultVerifyDesktopProcess(remotePort, localPort) {
  if (process.platform !== 'win32') return { ok: false, reason: 'unsupported_os' };
  try {
    const out = execFileSync('netstat.exe', ['-ano', '-p', 'TCP'], { encoding: 'utf8', timeout: 3000 });
    let pid = null;
    for (const line of out.split(/\r?\n/)) {
      if (line.includes(`127.0.0.1:${remotePort}`) && line.includes(`127.0.0.1:${localPort}`) && line.includes('ESTABLISHED')) {
        const parts = line.trim().split(/\s+/);
        if (parts[1] === `127.0.0.1:${remotePort}` && parts[2] === `127.0.0.1:${localPort}`) {
          pid = Number(parts[4]);
          break;
        }
      }
    }
    if (!pid) return { ok: false, reason: 'pid_not_found' };
    const procName = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-Command', `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).ProcessName`],
      { encoding: 'utf8', timeout: 3000 }
    ).trim();
    return { ok: procName === 'ChatGPT' || procName === 'Codex', pid, procName };
  } catch (err) {
    return { ok: false, reason: err.message };
  }
}

export class LocalDesktopProxy extends EventEmitter {
  constructor({
    upstreamUrl,
    upstreamToken,
    pathToken = crypto.randomBytes(24).toString('hex'),
    verifyProcess = defaultVerifyDesktopProcess,
    maxClients = 1,
  }) {
    super();
    this.upstreamUrl = upstreamUrl;
    this.upstreamToken = upstreamToken;
    this.pathToken = pathToken;
    this.verifyProcess = verifyProcess;
    this.maxClients = maxClients;
    this.memOverrides = {};
    this.activeClients = 0;
    this.desktopConnected = false;
    this.desktopPid = null;
    this.server = null;
    this.port = null;
    this._activeSockets = new Set();
  }

  get wsUrl() {
    if (!this.port) return null;
    return `ws://127.0.0.1:${this.port}/ws/${this.pathToken}`;
  }

  updateUpstream(upstreamUrl, upstreamToken) {
    this.upstreamUrl = upstreamUrl;
    this.upstreamToken = upstreamToken;
  }

  async start(listenPort = 0) {
    this.server = http.createServer((req, res) => {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Forbidden');
    });

    this.server.on('upgrade', (req, socket) => this._handleUpgrade(req, socket));

    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(listenPort, '127.0.0.1', () => {
        this.port = this.server.address().port;
        resolve();
      });
    });

    return { port: this.port, wsUrl: this.wsUrl };
  }

  async stop() {
    for (const conn of this._activeSockets) {
      try { conn.close(1001, 'gateway_stopping'); } catch {}
    }
    this._activeSockets.clear();
    if (this.server) {
      await new Promise((resolve) => this.server.close(() => resolve()));
      this.server = null;
      this.port = null;
    }
    this.desktopConnected = false;
    this.desktopPid = null;
  }

  _handleUpgrade(req, socket) {
    const urlPath = (req.url || '').split('?')[0];
    if (!timingSafeStrEqual(urlPath, `/ws/${this.pathToken}`)) {
      this.emit('security', { event: 'reject_bad_token' });
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    if (this.activeClients >= this.maxClients) {
      this.emit('security', { event: 'reject_max_clients' });
      socket.write('HTTP/1.1 429 Too Many Requests\r\n\r\n');
      socket.destroy();
      return;
    }

    const procCheck = this.verifyProcess(socket.remotePort, this.port);
    if (!procCheck.ok) {
      this.emit('security', { event: 'reject_bad_process', detail: procCheck });
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    const clientWs = upgradeToWebSocket(req, socket);
    if (!clientWs) return;

    this.activeClients++;
    this.desktopConnected = true;
    this.desktopPid = procCheck.pid || null;
    this._activeSockets.add(clientWs);
    this.emit('desktop:connected', { pid: procCheck.pid, procName: procCheck.procName });

    const upstream = new WebSocket(this.upstreamUrl, {
      headers: { Authorization: `Bearer ${this.upstreamToken}` },
    });
    const pendingToUpstream = [];
    const pendingConfigReadIds = new Set();

    upstream.addEventListener('open', () => {
      while (pendingToUpstream.length > 0) {
        upstream.send(pendingToUpstream.shift());
      }
    });

    upstream.addEventListener('message', (ev) => {
      const raw = typeof ev.data === 'string' ? ev.data : ev.data.toString();
      let msg;
      try { msg = JSON.parse(raw); } catch {
        clientWs.send(raw);
        return;
      }

      if (msg.id !== undefined && pendingConfigReadIds.has(msg.id) && msg.result && msg.result.config) {
        pendingConfigReadIds.delete(msg.id);
        msg.result.config = applyMemoryConfigOverrides(msg.result.config, this.memOverrides);
        clientWs.send(JSON.stringify(msg));
        return;
      }

      clientWs.send(raw);
    });

    upstream.addEventListener('close', () => clientWs.close(1001, 'upstream_closed'));
    upstream.addEventListener('error', () => clientWs.close(1011, 'upstream_error'));

    clientWs.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }

      if (msg.method === 'config/batchWrite' || msg.method === 'config/value/write') {
        const edits = msg.method === 'config/batchWrite'
          ? (msg.params?.edits || [])
          : [{ keyPath: msg.params?.keyPath, value: msg.params?.value }];
        const allSafe = edits.length > 0 && edits.every((e) => isSafeMemoryConfigKey(e.keyPath));
        if (allSafe) {
          for (const e of edits) this.memOverrides[e.keyPath] = e.value;
          this.emit('config:memWrite', { keys: edits.map((e) => e.keyPath) });
          if (msg.id !== undefined) {
            clientWs.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { version: 'codexgravity-mem' } }));
          }
          return;
        }
        this.emit('security', { event: 'blocked_config_write', keys: edits.map((e) => e.keyPath) });
        if (msg.id !== undefined) {
          clientWs.send(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32001, message: 'Blocked by CodexGravity config guard (disk config.toml is read-only)' },
          }));
        }
        return;
      }

      if (msg.method === 'config/read' && msg.id !== undefined) {
        pendingConfigReadIds.add(msg.id);
      }

      // Bypass sync: notify approval arbitrator with zero latency when desktop submits a decision
      if (msg.id !== undefined && !msg.method && msg.result && typeof msg.result.decision === 'string') {
        this.emit('desktop:approvalSubmitted', {
          requestId: msg.id,
          decision: msg.result.decision,
        });
      }

      if (upstream.readyState === WebSocket.OPEN) {
        upstream.send(raw);
      } else {
        pendingToUpstream.push(raw);
      }
    });

    clientWs.on('close', () => {
      this._activeSockets.delete(clientWs);
      this.activeClients = Math.max(0, this.activeClients - 1);
      if (this.activeClients === 0) {
        this.desktopConnected = false;
        this.desktopPid = null;
      }
      try { upstream.close(); } catch {}
      this.emit('desktop:disconnected');
    });
  }
}
