// Phase 3: Mobile Bridge (Authenticated REST + WebSocket + Heartbeat + Incremental Replay + Optional E2EE)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { EventEmitter } from 'node:events';
import { upgradeToWebSocket } from '../gateway/ws-server.mjs';
import { E2EESession } from './e2ee.mjs';
import { renderQrSvg } from './qr.mjs';
import { discoverAccessUrls } from './keepalive.mjs';

function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(a || '', 'utf8');
  const bb = Buffer.from(b || '', 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

export class MobileBridge extends EventEmitter {
  constructor({
    hub,
    pairToken = crypto.randomBytes(24).toString('hex'),
    webRoot,
    getGatewayStatus = () => ({}),
    getPublicUrl = () => null,
    trafficTracker = null,
    heartbeatIntervalMs = 15000,
  }) {
    super();
    this.hub = hub;
    this.pairToken = pairToken;
    this.webRoot = webRoot;
    this.getGatewayStatus = getGatewayStatus;
    this.getPublicUrl = getPublicUrl;
    this.trafficTracker = trafficTracker;
    this.heartbeatIntervalMs = heartbeatIntervalMs;

    this.server = null;
    this.port = null;
    this.clients = new Set(); // WsConnection
    this.clientsByDevice = new Map(); // deviceId -> WsConnection (kick old zombie socket on reconnect)
    this.e2eeSessions = new Map(); // sessionId -> E2EESession
    this._hbTimer = null;

    this._onHubEvent = (envelope) => this._broadcastEvent(envelope);
    this.hub.on('event', this._onHubEvent);
  }

  async start({ host = '0.0.0.0', port = 0 } = {}) {
    this.server = http.createServer((req, res) => this._handleHttp(req, res));
    this.server.on('upgrade', (req, socket) => this._handleUpgrade(req, socket));

    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, host, () => {
        this.port = this.server.address().port;
        resolve();
      });
    });

    this._hbTimer = setInterval(() => this._sendHeartbeats(), this.heartbeatIntervalMs);
    return {
      port: this.port,
      pairToken: this.pairToken,
      access: discoverAccessUrls(this.port, this.pairToken),
    };
  }

  async stop() {
    this.hub.off('event', this._onHubEvent);
    if (this._hbTimer) {
      clearInterval(this._hbTimer);
      this._hbTimer = null;
    }
    for (const c of this.clients) {
      try { c.close(1001, 'bridge_stopping'); } catch {}
    }
    this.clients.clear();
    if (this.server) {
      await new Promise((resolve) => this.server.close(() => resolve()));
      this.server = null;
      this.port = null;
    }
  }

  get onlineClients() {
    return this.clients.size;
  }

  _extractToken(req, parsedUrl) {
    const auth = req.headers.authorization || '';
    if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
    const qToken = parsedUrl.searchParams.get('token');
    if (qToken) return qToken;
    const cookie = req.headers.cookie || '';
    const match = cookie.match(/(?:^|;\s*)cg_token=([^;]+)/);
    return match ? decodeURIComponent(match[1]) : '';
  }

  _isAuthorized(req, parsedUrl) {
    return timingSafeEqualStr(this._extractToken(req, parsedUrl), this.pairToken);
  }

  _sendJson(res, status, obj, req = null) {
    const raw = Buffer.from(JSON.stringify(obj), 'utf8');
    const acceptEnc = String(req?.headers?.['accept-encoding'] || '');
    const useGzip = acceptEnc.includes('gzip') && raw.length >= 512;
    const payload = useGzip ? zlib.gzipSync(raw, { level: 6 }) : raw;
    if (this.trafficTracker) {
      this.trafficTracker.recordHttpRequest(0, payload.length);
    }
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': String(payload.length),
    };
    if (useGzip) {
      headers['Content-Encoding'] = 'gzip';
      headers['Vary'] = 'Accept-Encoding';
    }
    res.writeHead(status, headers);
    res.end(payload);
  }

  async _readJsonBody(req, maxBytes = 1024 * 1024) {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
      total += chunk.length;
      if (total > maxBytes) throw new Error('BODY_TOO_LARGE');
      chunks.push(chunk);
    }
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    return raw ? JSON.parse(raw) : {};
  }

  async _handleHttp(req, res) {
    const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = parsedUrl.pathname;

    // Static mobile Web MVP assets (public shell; all /api/* and /ws/* strictly require pairToken)
    if (!pathname.startsWith('/api/') && !pathname.startsWith('/ws/')) {
      return this._serveStatic(req, res, pathname, parsedUrl);
    }

    // Pairing QR page is only accessible from localhost (for PC user to scan with phone)
    if (pathname === '/api/pair/qr' && req.method === 'GET') {
      const remoteIp = req.socket.remoteAddress || '';
      const isLocal = remoteIp === '127.0.0.1' || remoteIp === '::1' || remoteIp === '::ffff:127.0.0.1';
      if (!isLocal && !this._isAuthorized(req, parsedUrl)) {
        return this._sendJson(res, 403, { error: 'PAIR_QR_LOCALHOST_ONLY' });
      }
      const access = discoverAccessUrls(this.port, this.pairToken);
      const pubBase = this.getPublicUrl();
      const pubPairUrl = pubBase ? `${pubBase}/?token=${this.pairToken}` : null;
      const targetUrl = pubPairUrl
        || (parsedUrl.searchParams.get('mode') === 'overlay' && access.overlay[0]
          ? access.overlay[0].pairUrl
          : access.preferred.pairUrl);
      return this._sendJson(res, 200, {
        pairUrl: targetUrl,
        publicPairUrl: pubPairUrl,
        svg: renderQrSvg(targetUrl),
        access,
      });
    }

    // All other /api/* endpoints strictly require valid pairToken
    if (!this._isAuthorized(req, parsedUrl)) {
      return this._sendJson(res, 401, { error: 'UNAUTHORIZED', message: '缺少或无效的配对令牌' });
    }

    try {
      if (pathname === '/api/status' && req.method === 'GET') {
        const access = discoverAccessUrls(this.port, this.pairToken);
        const pubBase = this.getPublicUrl();
        return this._sendJson(res, 200, {
          ok: true,
          version: '0.2.3',
          uptimeSec: Math.floor(process.uptime()),
          hubConnected: this.hub.connected,
          hubInitialized: this.hub.initialized,
          onlineMobileClients: this.clients.size,
          latestSeq: this.hub.eventBuffer.seq,
          pendingApprovals: this.hub.approvals.listPending().length,
          traffic: this.trafficTracker ? this.trafficTracker.getSummary() : null,
          accessSummary: {
            publicUrl: pubBase || null,
            preferredBase: access?.preferred?.baseUrl || null,
            overlayCount: Array.isArray(access?.overlay) ? access.overlay.length : 0,
            lanCount: Array.isArray(access?.lan) ? access.lan.length : 0,
          },
          gateway: this.getGatewayStatus(),
        });
      }

      if (pathname === '/api/meta' && req.method === 'GET') {
        return this._sendJson(res, 200, await this.hub.getMeta(), req);
      }

      if (pathname === '/api/threads' && req.method === 'GET') {
        const limit = Math.min(Math.max(Number(parsedUrl.searchParams.get('limit') || 30), 1), 100);
        const cursor = parsedUrl.searchParams.get('cursor') || null;
        return this._sendJson(res, 200, await this.hub.listThreads({ limit, cursor }), req);
      }

      if (pathname === '/api/threads' && req.method === 'POST') {
        const body = await this._readJsonBody(req);
        return this._sendJson(res, 200, await this.hub.createThread(body), req);
      }

      const histMatch = pathname.match(/^\/api\/threads\/([^/]+)\/history$/);
      if (histMatch && req.method === 'GET') {
        const tid = decodeURIComponent(histMatch[1]);
        const turnsLimit = Math.min(Math.max(Number(parsedUrl.searchParams.get('turnsLimit') || 8), 1), 50);
        const cursor = parsedUrl.searchParams.get('cursor') || null;
        return this._sendJson(res, 200, await this.hub.getThreadHistory(tid, { turnsLimit, cursor }), req);
      }

      const msgMatch = pathname.match(/^\/api\/threads\/([^/]+)\/messages$/);
      if (msgMatch && req.method === 'POST') {
        const tid = decodeURIComponent(msgMatch[1]);
        const body = await this._readJsonBody(req);
        return this._sendJson(res, 200, await this.hub.sendMessage(tid, body));
      }

      const intMatch = pathname.match(/^\/api\/threads\/([^/]+)\/interrupt$/);
      if (intMatch && req.method === 'POST') {
        const tid = decodeURIComponent(intMatch[1]);
        const body = await this._readJsonBody(req);
        return this._sendJson(res, 200, await this.hub.interruptTurn(tid, body.turnId || null));
      }

      if (pathname === '/api/approvals' && req.method === 'GET') {
        return this._sendJson(res, 200, { pending: this.hub.approvals.listPending() });
      }

      const appMatch = pathname.match(/^\/api\/approvals\/([^/]+)\/decision$/);
      if (appMatch && req.method === 'POST') {
        const reqIdRaw = decodeURIComponent(appMatch[1]);
        const reqId = /^\d+$/.test(reqIdRaw) ? Number(reqIdRaw) : reqIdRaw;
        const body = await this._readJsonBody(req);
        const verdict = this.hub.submitApproval(reqId, body.decision, 'mobile');
        return this._sendJson(res, verdict.httpStatus, verdict);
      }

      if (pathname === '/api/events' && req.method === 'GET') {
        const since = Number(parsedUrl.searchParams.get('since') || 0);
        const epoch = parsedUrl.searchParams.get('epoch') || null;
        return this._sendJson(res, 200, this.hub.eventBuffer.since(Number.isFinite(since) ? since : 0, epoch));
      }

      if (pathname === '/api/e2ee/handshake' && req.method === 'POST') {
        const body = await this._readJsonBody(req);
        if (!body.clientPublicKey) return this._sendJson(res, 400, { error: 'MISSING_CLIENT_PUBLIC_KEY' });
        const { session, handshakeResponse } = E2EESession.createServerHandshake(body.clientPublicKey, this.pairToken);
        this.e2eeSessions.set(session.sessionId, session);
        return this._sendJson(res, 200, handshakeResponse);
      }

      return this._sendJson(res, 404, { error: 'NOT_FOUND' });
    } catch (err) {
      return this._sendJson(res, 500, { error: 'INTERNAL_ERROR', message: err.message });
    }
  }

  _serveStatic(req, res, pathname, parsedUrl) {
    if (!this.webRoot) {
      res.writeHead(404);
      res.end('Web UI not configured');
      return;
    }

    // If paired via QR URL (?token=...), set HttpOnly=false same-site cookie for smoother reloads
    const qToken = parsedUrl.searchParams.get('token');
    const extraHeaders = {};
    if (qToken && timingSafeEqualStr(qToken, this.pairToken)) {
      extraHeaders['Set-Cookie'] = `cg_token=${encodeURIComponent(this.pairToken)}; Path=/; SameSite=Strict`;
    }

    const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const safePath = path.resolve(this.webRoot, rel);
    if (!safePath.startsWith(path.resolve(this.webRoot))) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }

    if (!fs.existsSync(safePath) || fs.statSync(safePath).isDirectory()) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }

    const ext = path.extname(safePath);
    const raw = fs.readFileSync(safePath);
    const compressible = ext === '.html' || ext === '.js' || ext === '.css' || ext === '.json' || ext === '.svg';
    const acceptEnc = String(req.headers['accept-encoding'] || '');
    const useGzip = compressible && acceptEnc.includes('gzip') && raw.length >= 512;
    const payload = useGzip ? zlib.gzipSync(raw, { level: 6 }) : raw;
    if (this.trafficTracker) {
      this.trafficTracker.recordHttpRequest(0, payload.length);
    }
    const headers = {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'Content-Length': String(payload.length),
      ...extraHeaders,
    };
    if (useGzip) {
      headers['Content-Encoding'] = 'gzip';
      headers['Vary'] = 'Accept-Encoding';
    }
    res.writeHead(200, headers);
    res.end(payload);
  }

  _handleUpgrade(req, socket) {
    const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    if (parsedUrl.pathname !== '/ws/mobile') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }
    if (!this._isAuthorized(req, parsedUrl)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    const ws = upgradeToWebSocket(req, socket);
    if (!ws) return;

    const e2eeSid = parsedUrl.searchParams.get('e2ee');
    const deviceId = parsedUrl.searchParams.get('deviceId') || null;
    ws._e2ee = e2eeSid ? this.e2eeSessions.get(e2eeSid) || null : null;
    ws._deviceId = deviceId;
    ws._missedPongs = 0;
    ws._lastPong = Date.now();

    // Evict stale half-open socket for the same deviceId immediately on reconnect
    if (deviceId) {
      const oldWs = this.clientsByDevice.get(deviceId);
      if (oldWs && oldWs !== ws) {
        this.clients.delete(oldWs);
        oldWs.terminate('replaced_by_new_connection');
      }
      this.clientsByDevice.set(deviceId, ws);
    }

    this.clients.add(ws);
    this.emit('mobile:connected', { count: this.clients.size, deviceId });

    const sendPayload = (obj) => {
      const wire = ws._e2ee ? JSON.stringify(ws._e2ee.encrypt(obj, 's2c')) : JSON.stringify(obj);
      if (this.trafficTracker) {
        this.trafficTracker.recordWsOut(Buffer.byteLength(wire, 'utf8'));
      }
      ws.send(wire);
    };
    ws._sendPayload = sendPayload;

    // Send initial hello + incremental replay (since=seq, epoch=epochId) or SYNC_RESET + pending approvals
    const since = Number(parsedUrl.searchParams.get('since') || 0);
    const clientEpoch = parsedUrl.searchParams.get('epoch') || null;
    const replay = this.hub.eventBuffer.since(Number.isFinite(since) ? since : 0, clientEpoch);
    sendPayload({
      type: 'hello',
      epochId: replay.epochId,
      latestSeq: replay.latestSeq,
      headSeq: replay.headSeq,
      truncated: replay.truncated,
      syncReset: replay.syncReset,
      resetReason: replay.resetReason || null,
      pendingApprovals: this.hub.approvals.listPending(),
      e2eeActive: Boolean(ws._e2ee),
    });
    if (replay.syncReset) {
      sendPayload({
        type: 'sync_reset',
        epochId: replay.epochId,
        headSeq: replay.headSeq,
        reason: replay.resetReason,
      });
    } else {
      for (const ev of replay.events) {
        sendPayload({ type: 'event', data: ev });
      }
    }

    ws.on('pong', () => {
      ws._lastPong = Date.now();
      ws._missedPongs = 0;
    });
    ws.on('message', (raw) => {
      if (this.trafficTracker) {
        this.trafficTracker.recordWsIn(Buffer.byteLength(String(raw || ''), 'utf8'));
      }
      let msg;
      try {
        const parsed = JSON.parse(raw);
        msg = ws._e2ee && parsed.e2ee === 1 ? ws._e2ee.decrypt(parsed, 'c2s') : parsed;
      } catch (err) {
        if (ws._e2ee) {
          this.emit('security', { event: 'e2ee_decrypt_error', reason: err.message });
          ws.terminate('e2ee_security_violation');
        }
        return;
      }
      ws._lastPong = Date.now();
      ws._missedPongs = 0;
      if (msg.type === 'ping') {
        sendPayload({ type: 'pong', ts: Date.now() });
      }
    });

    ws.on('close', () => {
      this.clients.delete(ws);
      if (deviceId && this.clientsByDevice.get(deviceId) === ws) {
        this.clientsByDevice.delete(deviceId);
      }
      this.emit('mobile:disconnected', { count: this.clients.size, deviceId });
    });
  }

  _broadcastEvent(envelope) {
    for (const ws of this.clients) {
      try { ws._sendPayload({ type: 'event', data: envelope }); } catch {}
    }
  }

  _sendHeartbeats() {
    for (const ws of this.clients) {
      if (ws._missedPongs >= 2) {
        // Force-destroy half-open TCP socket immediately instead of hanging on close handshake
        ws.terminate('heartbeat_timeout');
        continue;
      }
      ws._missedPongs++;
      ws.ping('hb');
    }
  }
}
